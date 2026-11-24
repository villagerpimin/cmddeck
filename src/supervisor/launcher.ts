import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, statSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { constants } from "node:os";
import { dirname, join } from "node:path";
import * as pty from "node-pty";
import { groupAlive, matchesIdentity } from "./identity.ts";

export interface LaunchSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  logPath: string;
  // 必填：pty 与 pipe 的崩溃语义完全不同（spec §8.1.1），不允许隐式默认
  io: "pty" | "pipe";
  cols?: number;
  rows?: number;
}

export interface Launched {
  pid: number;
  pgid: number;
  onData(cb: (chunk: string) => void): void;
  onExit(cb: (e: { code: number | null; signal: string | null }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal: NodeJS.Signals): void;
}

const DEFAULT_COLS = 120;
const DEFAULT_ROWS = 30;
// 进程组解散的轮询间隔：50ms 足够快，又不至于把 CPU 打满
const POLL_MS = 50;
// SIGKILL 之后留 2s：机器负载高时摘掉整个组不是瞬时的
const SIGKILL_WAIT_MS = 2000;
// pipe 模式的 tail 轮询：spec §8.1.1 的「约 100 ms 延迟」
const TAIL_POLL_MS = 100;

// signal 号码 → 名字的反查表；node-pty 的 onExit 只给号码，记录里要可读的名字
const SIGNAL_NAMES: Record<number, string> = (() => {
  const table: Record<number, string> = {};
  for (const [name, num] of Object.entries(constants.signals)) {
    if (table[num] === undefined) table[num] = name;
  }
  return table;
})();

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** 文件存在且带任一执行位 */
function isExecutableFile(p: string): boolean {
  try {
    const st = statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/**
 * 裸命令名在 PATH 里找不到、但 cwd 下有同名可执行文件时，给出明确提示。
 *
 * 真实踩坑：frp 解压在 ~/Works/Frp/ 里，配置写 `frpc -c frpc.toml`——shell 只报
 * `command not found`，用户很难意识到要写 `./frpc`。
 * 只在「cwd 下确实有同名可执行文件」时才报错：alias / shell 函数这类 PATH 外的东西不会误伤。
 */
function assertCommandResolvable(spec: LaunchSpec): void {
  // argv 的最后一环是交给 shell 的整条命令串
  const commandString = spec.argv[spec.argv.length - 1];
  if (typeof commandString !== "string") return;
  const first = commandString.trim().split(/\s+/)[0] ?? "";
  // 只检查裸命令名：带路径、变量、重定向、管道的都交给 shell 自己报
  if (first === "" || first.includes("/") || /[|&;<>()$`*?[\]{}~'"]/.test(first)) return;

  const dirs = (spec.env.PATH ?? process.env.PATH ?? "").split(":").filter((d) => d !== "");
  if (dirs.some((dir) => isExecutableFile(join(dir, first)))) return;

  if (isExecutableFile(join(spec.cwd, first))) {
    throw new Error(
      `命令 ${first} 不在 PATH 里，但当前目录下有可执行的 ./${first}；把命令改成 ./${first} … 再试`,
    );
  }
}

/**
 * 启动前的环境校验。
 *
 * 动机很具体：pty 在 cwd 不存在时会**静默**返回 exitCode=1、零输出
 * （连 "no such file or directory" 都不打印），界面上只剩「已崩溃 / 退出码 1 / 日志空白」，
 * 完全没法定位。这里提前拦一道，把原因写成人能读懂的一句话。
 */
function assertLaunchable(spec: LaunchSpec): void {
  let st;
  try {
    st = statSync(spec.cwd);
  } catch {
    throw new Error(`工作目录不存在：${spec.cwd}`);
  }
  if (!st.isDirectory()) throw new Error(`工作目录不是目录：${spec.cwd}`);
  assertCommandResolvable(spec);
}

/** 起一个进程；io 决定用 PTY 还是 fd 直连（两者的 pid/pgid 都是「自己就是组长」） */
export function launch(spec: LaunchSpec): Launched {
  assertLaunchable(spec);
  return spec.io === "pipe" ? launchPipe(spec) : launchPty(spec);
}

/**
 * 用 PTY 起一个进程。
 * 不设 detached：pty.fork 出来的子进程本身就是进程组组长（已实测 pgid === pid），
 * 所以整组信号可以直接用 -pid。
 */
function launchPty(spec: LaunchSpec): Launched {
  const term = pty.spawn(spec.argv[0], spec.argv.slice(1), {
    name: "xterm-256color",
    cols: spec.cols ?? DEFAULT_COLS,
    rows: spec.rows ?? DEFAULT_ROWS,
    cwd: spec.cwd,
    env: spec.env,
  });
  const pid = term.pid;
  return {
    pid,
    pgid: pid,
    onData(cb) {
      term.onData(cb);
    },
    onExit(cb) {
      term.onExit((e) => {
        // signal 为 0 / undefined 表示正常退出，记录里记 null 而不是 "0"
        const sig = e.signal === undefined || e.signal === 0 ? null : (SIGNAL_NAMES[e.signal] ?? String(e.signal));
        cb({ code: e.exitCode, signal: sig });
      });
    },
    write(data) {
      term.write(data);
    },
    resize(cols, rows) {
      term.resize(cols, rows);
    },
    kill(signal) {
      term.kill(signal);
    },
  };
}

/**
 * pipe 模式：supervisor **不持有子进程的任何管道**（spec §8.1.1）。
 *
 *   openSync(logPath, "a") → spawn(..., detached: true,
 *     stdio: ["ignore", logFd, logFd]) → closeSync(logFd) → tailFile(logPath)
 *
 * 这样 supervisor 崩了，子进程照常写日志、照常活着，重启后能按 pid + startTime + logFd 接管。
 * 一旦改成 pipe: ["pipe","pipe"]，supervisor 一死子进程就收 SIGPIPE/SIGHUP 跟着死。
 */
function launchPipe(spec: LaunchSpec): Launched {
  // 目录要在这里建：pipe 模式下日志只有子进程在写，supervisor 侧的 logger 不建流也不建目录
  mkdirSync(dirname(spec.logPath), { recursive: true });
  const logFd = openSync(spec.logPath, "a");
  // 起始偏移取 spawn 之前的文件长度：接管/重启时只跟随新写入，不重放历史
  let baseline = 0;
  try {
    baseline = fstatSync(logFd).size;
  } catch {
    baseline = 0;
  }
  let child: ChildProcess;
  try {
    child = spawn(spec.argv[0], spec.argv.slice(1), {
      cwd: spec.cwd,
      env: spec.env,
      detached: true, // 自成会话 + 进程组，pgid === pid
      stdio: ["ignore", logFd, logFd],
    });
  } finally {
    // 父进程这一侧的副本必须关掉：留着它等于 supervisor 仍握着该文件的 fd
    closeSync(logFd);
  }
  const pid = child.pid;
  if (pid === undefined) {
    throw new Error(`pipe 模式启动失败（拿不到 pid）：${spec.argv.join(" ")}`);
  }

  const dataListeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(e: { code: number | null; signal: string | null }) => void> = [];
  let exited = false;
  // tail 在 spawn 之后才起，回调可能先于订阅者到达，所以先把 chunk 收进 listeners 为空时的丢弃逻辑；
  // Instance 在 launch 返回后同步注册 onData，实际不会丢
  const stopTail = tailFile(
    spec.logPath,
    (chunk) => {
      for (const cb of dataListeners) {
        try {
          cb(chunk);
        } catch {
          // 订阅方异常不能打断 tail
        }
      }
    },
    baseline,
  );
  /** 退出只处理一次：error 与 exit 都可能触发 */
  const finish = (code: number | null, signal: string | null): void => {
    if (exited) return;
    exited = true;
    stopTail(); // stop 内部会做最后一次增量读，把尾部字节先吐出来
    for (const cb of exitListeners) {
      try {
        cb({ code, signal });
      } catch {
        // 同上
      }
    }
  };
  child.on("exit", (code, signal) => finish(code, signal));
  child.on("error", (err: Error) => {
    console.warn(`[launcher] pipe 子进程出错（pid ${pid}）：${err.message}`);
    finish(null, null);
  });

  return {
    pid,
    pgid: pid,
    onData(cb) {
      dataListeners.push(cb);
    },
    onExit(cb) {
      if (exited) {
        cb({ code: null, signal: null });
        return;
      }
      exitListeners.push(cb);
    },
    write() {
      // pipe 模式没有 TTY，交互输入无效（spec §8.1.1）
    },
    resize() {
      // 同上
    },
    kill(signal) {
      killGroup(pid, signal);
    },
  };
}

/**
 * 跟随一个文件的增量写入：fs.watch 立即唤醒 + 每 pollMs 兜底轮询。
 * - 只跟随 startOffset 之后的新字节（不重放历史）；
 * - 文件变短（copytruncate 轮转）时把偏移归零，从头继续；
 * - 返回的 stop 函数会先做最后一次读，再停掉 watch/定时器。
 */
export function tailFile(
  path: string,
  onChunk: (s: string) => void,
  startOffset = 0,
  pollMs = TAIL_POLL_MS,
): () => void {
  let offset = startOffset;
  let stopped = false;

  /** 把 offset 之后的新字节一次性读出来交给 onChunk */
  const drain = (): void => {
    if (stopped) return;
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return; // 文件还没建出来：下次再试
    }
    if (size < offset) offset = 0; // 被 truncate：从头读
    if (size === offset) return;
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch {
      return;
    }
    const buf = Buffer.alloc(size - offset);
    let read = 0;
    try {
      read = readSync(fd, buf, 0, buf.length, offset);
    } catch {
      read = 0;
    } finally {
      closeSync(fd);
    }
    if (read <= 0) return;
    offset += read;
    try {
      onChunk(buf.toString("utf8", 0, read));
    } catch {
      // 订阅方异常不能打断 tail
    }
  };

  let watcher: FSWatcher | null = null;
  try {
    // persistent: false：tail 的存在不该让进程无法退出
    watcher = watch(path, { persistent: false }, () => drain());
  } catch {
    // 文件不存在或平台不支持：靠轮询兜底
    watcher = null;
  }
  const timer = setInterval(drain, pollMs);
  timer.unref();
  drain();

  return () => {
    drain(); // 收尾：退出前把最后一段落盘字节吐出来
    stopped = true;
    clearInterval(timer);
    watcher?.close();
  };
}

/**
 * 向整个进程组发信号。
 * 首行守卫不能少：kill(-1) 会波及整机、kill(0) 会打到 supervisor 自己所在的组。
 */
export function killGroup(pgid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    throw new Error(`拒绝向非法 pgid=${pgid} 发送信号`);
  }
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    // ESRCH = 组已经没了，这是期望结果
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

/** 轮询等待进程组解散；超时返回 false（不抛，由调用方决定下一步） */
async function waitGroupGone(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}

/**
 * 发 SIGKILL，容忍 macOS 的 EPERM。
 * macOS 实测：进程组正在解体（SIGTERM 刚送达、组还没散完）时 `kill(-pgid, SIGKILL)`
 * 返回 EPERM 而不是 ESRCH。身份校验已在调用方通过，所以这不是权限问题，而是「信号没送达、
 * 组正在消失」；最终结果交给 waitGroupGone 判定。不容忍的话，force 停止（graceMs=0）
 * 几乎必然在这一步抛错。
 */
function killGroupForcing(pgid: number): void {
  try {
    killGroup(pgid, "SIGKILL");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }
}

/**
 * 优雅停止一个进程组：SIGTERM → 宽限期内等组解散 → SIGKILL → 再等 2s。
 * 身份校验必须在发信号之前：pgid 会被系统复用给无关进程组，身份不符时一个信号都不能发。
 */
export async function stopGroup(
  t: { pid: number; pgid: number; startTime: string },
  graceMs = 5000,
): Promise<void> {
  if (!matchesIdentity(t.pid, { startTime: t.startTime })) {
    throw new Error(`进程身份不匹配（pid ${t.pid}），拒绝发送信号`);
  }
  killGroup(t.pgid, "SIGTERM");
  if (await waitGroupGone(t.pgid, graceMs)) return;
  killGroupForcing(t.pgid);
  if (await waitGroupGone(t.pgid, SIGKILL_WAIT_MS)) return;
  throw new Error(`进程组 pgid=${t.pgid} 在 SIGKILL 后仍存活`);
}
