import { constants } from "node:os";
import * as pty from "node-pty";
import { groupAlive, matchesIdentity } from "./identity.ts";

export interface LaunchSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  logPath: string;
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

/**
 * 用 PTY 起一个进程。
 * 不设 detached：pty.fork 出来的子进程本身就是进程组组长（已实测 pgid === pid），
 * 所以整组信号可以直接用 -pid。
 */
export function launch(spec: LaunchSpec): Launched {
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
