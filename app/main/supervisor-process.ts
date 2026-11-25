import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "../../src/supervisor/ipc.ts";
import { logHome } from "../../src/shared/home.ts";

/** 探测 socket 上是否真的有 supervisor 在监听（连上就算，不发请求） */
function canConnect(sockPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(sockPath);
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => { done(true); });
    sock.once("error", () => { done(false); });
    sock.setTimeout(timeoutMs, () => { done(false); });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * 请一个「不是本界面拉起的」supervisor 自己优雅退出。
 * 响应可能随进程退出被截断，所以只要求请求送达；是否真的退出由 waitUntilDown 判断。
 */
async function requestShutdown(sockPath: string): Promise<boolean> {
  const cli = new RpcClient(sockPath);
  try {
    await cli.connect();
    await cli.request("server.shutdown").catch(() => undefined);
    return true;
  } catch {
    return false;
  } finally {
    await cli.close().catch(() => {});
  }
}

/** 等到 socket 不再可连：supervisor 的 listen 一关，它就在退出路上了 */
async function waitUntilDown(sockPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await canConnect(sockPath))) return true;
    await sleep(100);
  }
  return false;
}

export interface SupervisorProcessOptions {
  /** supervisor 的 unix socket；用它判断「是否已经在跑」 */
  sockPath: string;
  /** supervisor.js 的路径；默认取与本文件同目录的 supervisor.js（构建/打包后都成立） */
  entryPath?: string;
  /** 子进程 stdout/stderr 落到这里；默认 <logHome>/supervisor.log */
  logPath?: string;
  /** 启动后等待 socket 就绪的上限 */
  startTimeoutMs?: number;
}

/**
 * 由 GUI 拉起 / 停止 supervisor。
 *
 * 三条约束：
 * 1. **GUI 退出不能带走 supervisor**：detached + unref，子进程自成一个进程组，
 *    关窗退出 GUI 后常驻任务照跑（这是整个工具的意义所在）；
 * 2. **不抢别人的**：socket 已经有人监听时只连不启；只有自己 spawn 的进程才会被 stop，
 *    launchd 或用户手动起的 supervisor 一个信号都不发；
 * 3. **重启靠各自的上层**：supervisor 崩了由 GUI 提示、由用户决定要不要再拉起，
 *    不在这里做自动重启（launchd 那套保活已经覆盖常驻场景）。
 */
export class SupervisorProcess {
  private readonly sockPath: string;
  private readonly entryPath: string;
  private readonly startTimeoutMs: number;
  private readonly procLogPath: string;

  private child: ChildProcess | null = null;
  private lastError: string | null = null;
  private exitCode: number | null = null;
  private starting = false;

  constructor(opts: SupervisorProcessOptions) {
    this.sockPath = opts.sockPath;
    this.startTimeoutMs = opts.startTimeoutMs ?? 8000;
    const here = dirname(fileURLToPath(import.meta.url));
    this.entryPath = opts.entryPath ?? join(here, "supervisor.js");
    this.procLogPath = opts.logPath ?? join(logHome(), "supervisor.log");
  }

  get logFile(): string {
    return this.procLogPath;
  }

  /** 本次 GUI 拉起的 pid；不是自己拉的就是 null */
  get managedPid(): number | null {
    const child = this.child;
    if (child === null || child.pid === undefined) return null;
    if (child.exitCode !== null) return null;
    return child.pid;
  }

  get error(): string | null {
    return this.lastError;
  }

  get lastExitCode(): number | null {
    return this.exitCode;
  }

  get isStarting(): boolean {
    return this.starting;
  }

  /**
   * 启动 supervisor。已经在跑（socket 有监听）时什么都不做，直接返回。
   * 返回 true 表示「本次真的拉起了新进程」。
   */
  async start(): Promise<boolean> {
    if (await canConnect(this.sockPath)) return false;
    if (this.starting) return false;

    this.starting = true;
    this.lastError = null;
    this.exitCode = null;
    try {
      mkdirSync(dirname(this.procLogPath), { recursive: true });
      // 共享追加 fd：stdout 与 stderr 写同一个文件，父子各自关闭自己那份
      const fd = openSync(this.procLogPath, "a");
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [this.entryPath], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          detached: true,
          stdio: ["ignore", fd, fd],
        });
      } finally {
        closeSync(fd);
      }

      child.on("exit", (code) => {
        this.exitCode = code;
        if (this.child === child) this.child = null;
      });
      child.on("error", (err) => {
        this.lastError = err.message;
        if (this.child === child) this.child = null;
      });
      // 让子进程脱离 GUI 的生命周期：GUI 退出不触发它的 SIGHUP
      child.unref();
      this.child = child;

      // 等 socket 起来；起不来就把子进程的错误当成结果报出去
      const deadline = Date.now() + this.startTimeoutMs;
      while (Date.now() < deadline) {
        if (await canConnect(this.sockPath)) return true;
        if (this.child === null) {
          this.lastError ??= `supervisor 启动后立刻退出（exit ${String(this.exitCode)}），详见 ${this.procLogPath}`;
          return false;
        }
        await sleep(150);
      }
      this.lastError = `等待 supervisor 就绪超时（${this.startTimeoutMs}ms），详见 ${this.procLogPath}`;
      return false;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    } finally {
      this.starting = false;
    }
  }

  /**
   * 停止由本次 GUI 拉起的 supervisor：SIGTERM 走它的优雅退出（先停实例、flush、释放锁）。
   * 不是自己拉起的返回 false，调用方据此提示「这个不是界面起的，去 launchd/终端里停」。
   */
  async stop(timeoutMs = 12_000): Promise<boolean> {
    const child = this.child;
    const pid = this.managedPid;
    if (child === null || pid === null) return false;

    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      // ESRCH 说明已经没了，不算失败
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
        this.lastError = err instanceof Error ? err.message : String(err);
        return false;
      }
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.child === null) return true;
      await sleep(100);
    }
    // 超时兜底：它的 watchdog 是 10s，正常不会走到这里
    try { process.kill(pid, "SIGKILL"); } catch { /* 已经退出 */ }
    this.lastError = `supervisor 未在 ${timeoutMs}ms 内退出，已强制结束`;
    return true;
  }

  /**
   * 重启 supervisor：不管它是本次界面拉起的、launchd 托管的，还是终端里手动起的。
   *
   * - 自己拉起的：SIGTERM 走优雅退出；
   * - 别人的：发一次 server.shutdown 让它自己退（socket 是 0600，边界等同本机用户权限）。
   *
   * 等 socket 静默后再按常规 start：若这期间已被 launchd 重新拉起，start 返回 false，
   * 但那同样是新的 supervisor，依然算重启成功。
   */
  async restart(timeoutMs = 15_000): Promise<boolean> {
    this.lastError = null;

    const stopped = await this.stop(timeoutMs);
    if (!stopped) {
      const requested = await requestShutdown(this.sockPath);
      if (!requested) {
        this.lastError = "无法通知 supervisor 退出（它可能已经不在，或 socket 不可写）";
        return false;
      }
      if (!(await waitUntilDown(this.sockPath, timeoutMs))) {
        this.lastError = `supervisor 已收到退出请求，但 ${timeoutMs}ms 后仍在监听（可能由 launchd 自动重启，可稍后看状态）`;
        return false;
      }
    }

    if (await this.start()) return true;
    // start 没拉起不代表失败：socket 可连说明已经有新的 supervisor 在跑
    if (await canConnect(this.sockPath)) return true;
    return this.lastError === null;
  }

  /** GUI 退出时调用：只解绑引用，绝不杀进程（常驻任务要继续跑） */
  dispose(): void {
    this.child = null;
  }
}
