import { buildArgv } from "../shared/template.ts";
import type { CommandDef, InstanceId, InstanceState, InstanceStateRecord, ProfileDef } from "../shared/types.ts";
import { checkHealth, resolveHealthTarget } from "./health.ts";
import type { HealthResult } from "./health.ts";
import { groupAlive, matchesIdentity, processIdentity } from "./identity.ts";
import { launch, stopGroup } from "./launcher.ts";
import type { Launched } from "./launcher.ts";
import type { InstanceLogger } from "./logger.ts";

export interface StateSnapshot {
  state: InstanceState;
  desiredState: "running" | "stopped";
  pid: number | null;
  exitCode: number | null;
}

export type StateListener = (s: StateSnapshot) => void;

export interface InstanceConfig {
  id: InstanceId;
  def: CommandDef;
  profile: ProfileDef;
  logger: InstanceLogger;
  env: Record<string, string>; // 已合并好的完整 env
  logPath: string;
  // 与 def.io 同值，单独传是为了让 launch 的分支不经由 def 也能测
  io: "pty" | "pipe";
  prior?: InstanceStateRecord; // 上一次运行留下的记录：残留进程组守卫的唯一来源
}

export interface InstanceDeps {
  launch: typeof launch;
  stopGroup: typeof stopGroup;
  matchesIdentity: typeof matchesIdentity;
  // 判活注入点：ps 抛错 / 读不到身份这两个分支要靠它才测得了
  processIdentity: typeof processIdentity;
  // 健康检查注入点：没有它，unhealthy / 恢复 / 定时器三条路径都测不了
  checkHealth: typeof checkHealth;
  groupAlive: (pgid: number) => boolean;
  now: () => number;
}

// spec §8.2：daemon 的判活 = 存活 1.5 秒
const START_ALIVE_MS = 1500;
// spec §8.1：SIGTERM 后等 5 秒再 SIGKILL
const STOP_GRACE_MS = 5000;
// 接管后的存活探测窗口（spec §8.2 的 1.5 s 判活用的是同一套「先看住再报」的思路）
const ADOPT_PROBE_MS = 1000;
const ADOPT_PROBE_POLL_MS = 50;

/** 指数退避：initialMs * 2^attempt，封顶 maxMs */
export function nextBackoff(attempt: number, initialMs: number, maxMs: number): number {
  return Math.min(initialMs * 2 ** attempt, maxMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 单个实例的状态机。
 *
 * 三条不变量在最前面写死：
 * 1. `stop()`（用户意图）与 `killForShutdown()`（停机）是两个方法——后者绝不改 desiredState，
 *    否则 supervisor 重启后一条命令都不会恢复；
 * 2. 不是自己 spawn 的进程组一个信号都不发（`owned === false` 只清追踪）；
 * 3. 退避定时器必须在空守卫之前取消，否则 backoff 中的实例被定时器重新拉起。
 */
export class Instance {
  private readonly cfg: InstanceConfig;
  private readonly deps: InstanceDeps;
  private rec: InstanceStateRecord;

  // 停止窗口：防止 stop 的轮询期间插进来的 start 起第二个进程组
  private stopping = false;
  // 单飞：并发 start 只 spawn 一次
  private starting: Promise<StateSnapshot> | null = null;
  // 每次 spawn 自增；onExit 靠它丢弃旧 run 的迟到事件
  private runId = 0;
  private listeners: StateListener[] = [];
  private dataListeners: Array<(chunk: string) => void> = [];
  // 只认本次 launch 出来的进程组；从 prior / adopt 继承来的记录一律 false
  private owned = false;
  /** 接管来的进程组：身份与日志 fd 都校验过，属于我们，但不是本次 spawn 的 */
  private adopted = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private startedAtMs: number | null = null;
  // 接管后的 1 s 存活探测定时器：stop/killForShutdown 必须清掉
  private probeTimer: NodeJS.Timeout | null = null;
  // 周期健康检查：与 restartTimer / probeTimer 同理，stop 必须无条件清掉
  private healthTimer: NodeJS.Timeout | null = null;
  private healthActive = false;
  private healthBusy = false;
  private healthFailures = 0;
  private healthLast: HealthResult | null = null;
  private healthListeners: Array<(r: HealthResult) => void> = [];

  constructor(cfg: InstanceConfig, deps: InstanceDeps) {
    this.cfg = cfg;
    this.deps = deps;
    this.rec = cfg.prior
      ? structuredClone(cfg.prior)
      : {
          pid: null,
          pgid: null,
          io: cfg.io,
          desiredState: "stopped",
          state: "stopped",
          startedAt: null,
          procStartTime: null,
          command: null,
          logPath: cfg.logPath,
          restarts: 0,
          lastExit: null,
          lastError: null,
        };
  }

  /**
   * 启动实例（单飞）。
   * 首行三条守卫的顺序不能动：停止互斥 → 进程还在幂等 → 单飞。
   * 幂等要覆盖 unhealthy：进程还在跑，健康检查没过也只是标注，不能再 spawn 一个。
   */
  async start(): Promise<StateSnapshot> {
    if (this.stopping) {
      throw new Error(`实例 ${this.cfg.id} 正在停止中，拒绝并发启动`);
    }
    if (this.owned && (this.rec.state === "running" || this.rec.state === "unhealthy")) {
      return this.state();
    }
    if (this.starting !== null) {
      return this.starting;
    }
    const pending = this.spawn();
    this.starting = pending;
    try {
      return await pending;
    } finally {
      this.starting = null;
    }
  }

  /** 用户显式停止：成功停下后把 desiredState 写成 stopped */
  async stop(force = false): Promise<void> {
    await this.halt(force, true);
  }

  /** 停机：停进程但保留 desiredState，供下次启动恢复 */
  async killForShutdown(): Promise<void> {
    // 定时器必须排在空守卫之前：接管中/退避中的实例没有 owned，早退就会漏掉定时器
    this.clearProbe();
    this.stopHealth();
    // 继承/接管的进程组不归本 supervisor 管：整段 no-op，只把状态标成 stopped
    if (!this.owned) {
      this.rec.state = "stopped";
      this.notify();
      return;
    }
    await this.halt(false, false);
  }

  /** 重启 = 真正停掉（含取消退避、等进程组消失）再启动 */
  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** 只清 pid/pgid/procStartTime 追踪，绝不碰进程 */
  clearResidual(): void {
    this.clearProbe();
    this.stopHealth();
    this.owned = false;
    this.adopted = false;
    this.rec.pid = null;
    this.rec.pgid = null;
    this.rec.procStartTime = null;
    this.rec.state = "stopped";
    this.notify();
  }

  /**
   * 接管一条不是本次 spawn 出来的记录（reconcile 用）。
   * `owned` 保持 false：不归本次启动管的进程组一个信号都不发（用户 stop 也只清追踪）。
   * 装进来之后做 1 s 存活探测：组转眼就没了就标 crashed，不能一直显示 running。
   */
  adopt(rec: InstanceStateRecord): void {
    this.clearProbe();
    this.stopHealth();
    this.rec = structuredClone(rec);
    this.owned = false;
    this.adopted = true;
    this.startedAtMs = null;
    const pgid = this.rec.pgid;
    if (pgid === null || !this.deps.groupAlive(pgid)) {
      this.rec.state = "crashed";
      this.notify();
      return;
    }
    this.rec.state = "running";
    this.notify();
    this.watchAdoptedAlive(pgid);
  }

  state(): StateSnapshot {
    return {
      state: this.rec.state,
      desiredState: this.rec.desiredState,
      pid: this.rec.pid,
      exitCode: this.rec.lastExit?.code ?? null,
    };
  }

  restarts(): number {
    return this.rec.restarts;
  }

  /** 最近一次健康检查结果（还没查过就是 null），供 instances.status / UI 展示 */
  lastHealth(): HealthResult | null {
    return this.healthLast;
  }

  onHealth(cb: (r: HealthResult) => void): void {
    this.healthListeners.push(cb);
  }

  onState(cb: StateListener): void {
    this.listeners.push(cb);
  }

  onData(cb: (chunk: string) => void): void {
    this.dataListeners.push(cb);
  }

  record(): InstanceStateRecord {
    return { ...structuredClone(this.rec), io: this.cfg.io };
  }

  /** spawn 前置检查 + 拉起进程 + 判活；退避重启也走这里（绕过 start 的单飞） */
  private async spawn(): Promise<StateSnapshot> {
    const def = this.cfg.def;

    // 残留守卫：只要求「组还活着」，不要求组长身份匹配——命令带 & / nohup / setsid 时组长早退了
    const priorPgid = this.rec.pgid;
    if (priorPgid !== null && Number.isInteger(priorPgid) && priorPgid > 1 && this.deps.groupAlive(priorPgid)) {
      const unconfirmed =
        this.rec.pid === null ||
        this.rec.procStartTime === null ||
        !this.deps.matchesIdentity(this.rec.pid, { startTime: this.rec.procStartTime });
      throw new Error(
        `实例 ${this.cfg.id} 已有残留进程组 pgid=${priorPgid}，M1a 不接管${unconfirmed ? "（无法确认该进程组的归属）" : ""}。` +
          `请先 \`ps -o pid,ppid,command -g ${priorPgid}\` 确认它是什么；` +
          `若确认与你无关（pgid 被复用），编辑 state.json 删掉该实例记录的 pgid 字段后重试`,
      );
    }

    // 复位停机标志：不复位的话，用户 stop 一次之后该实例的任何崩溃都会被吞成 stopped
    this.stopping = false;
    this.runId += 1;
    const runIdAtLaunch = this.runId;

    const built = buildArgv(def, this.cfg.profile, this.cfg.env);
    this.rec.state = "starting";
    this.rec.desiredState = "running";
    this.rec.logPath = this.cfg.logPath;
    this.rec.lastError = null;
    this.notify();

    let proc: Launched;
    try {
      proc = this.deps.launch({
        argv: built.argv,
        cwd: def.cwd,
        io: this.cfg.io,
        env: this.cfg.env,
        logPath: this.cfg.logPath,
      });
    } catch (err) {
      // 起不来（cwd 不存在、shell 缺失等）：标 failed 并把原因留下来。
      // 不这么处理的话状态会永远停在 starting，用户只看到「点了没反应」。
      const message = err instanceof Error ? err.message : String(err);
      this.rec.state = "failed";
      this.rec.lastError = message;
      this.cfg.logger.append(`\n启动失败：${message}\n`);
      this.notify();
      throw err;
    }
    this.owned = true;
    this.adopted = false;

    this.startedAtMs = this.deps.now();
    this.rec.pid = proc.pid;
    this.rec.pgid = proc.pgid;
    this.rec.startedAt = new Date(this.startedAtMs).toISOString();
    this.rec.command = built.commandLine;
    // 身份是停止前唯一的判据；拿不到就留 null（stop 会退化成「只清追踪」）
    this.rec.procStartTime = this.readStartTime(proc.pid);
    this.notify();

    // 分隔头：每次 start 追加时间 / pid / profile / 解析后的命令（spec §9）
    this.cfg.logger.append(
      `\n===== ${this.rec.startedAt} pid=${proc.pid} profile=${this.cfg.profile.id} =====\n$ ${built.argv[built.argv.length - 1]}\n`,
    );

    proc.onData((chunk) => {
      this.cfg.logger.append(chunk);
      for (const cb of this.dataListeners) {
        try {
          cb(chunk);
        } catch {
          // 订阅方的异常不能打断日志与状态机
        }
      }
    });
    proc.onExit((e) => {
      this.handleExit(e, runIdAtLaunch);
    });

    // task 不等判活：终态由 onExit 改写
    if (def.kind === "task") return this.state();

    await sleep(START_ALIVE_MS);
    // 期间被 stop 或被重启取代：本次 start 不再写终态
    if (this.runId !== runIdAtLaunch) return this.state();
    if (!this.deps.groupAlive(proc.pgid)) {
      // onExit 若已经写了 crashed/stopped，不要覆盖成 failed
      if (this.rec.state === "starting") {
        this.rec.state = "failed";
        this.rec.lastError = `实例 ${this.cfg.id} 在 ${START_ALIVE_MS}ms 判活窗口内退出`;
        this.notify();
      }
      return this.state();
    }
    this.rec.state = "running";
    this.notify();
    // 进入 running 才开健康检查（spec §8.2）；none 类型不开定时器，判活只靠上面的 1.5 s 窗口
    this.startHealth();
    return this.state();
  }

  /** 退出处理：先无条件记 lastExit，再做三路状态迁移 */
  private handleExit(e: { code: number | null; signal: string | null }, runIdAtLaunch: number): void {
    // 旧 run 的迟到事件直接忽略，也不能动 owned
    if (runIdAtLaunch !== this.runId) return;
    this.owned = false;
    this.adopted = false;
    // 进程都没了，健康检查再跑只会把 crashed 覆盖成 unhealthy
    this.stopHealth();
    this.clearProbe();
    // 无条件写：成功退出的 task 也要有 exitCode，否则 instances.status 读不到 code
    this.rec.lastExit = { code: e.code, signal: e.signal, at: new Date(this.deps.now()).toISOString() };
    this.notify();

    if (this.stopping) {
      // 用户停止或停机：重启策略不得推翻
      this.rec.state = "stopped";
      this.notify();
      return;
    }
    if (this.cfg.def.kind === "task" && e.code === 0) {
      this.rec.state = "stopped";
      this.rec.desiredState = "stopped";
      this.notify();
      return;
    }
    this.rec.state = "crashed";
    this.notify();
    this.scheduleRestart(e.code);
  }

  /** 按 restart 策略排程一次退避重启；定时器句柄存下来供 stop 取消 */
  private scheduleRestart(exitCode: number | null): void {
    const policy = this.cfg.def.restart;
    const shouldRestart = policy.policy === "always" || (policy.policy === "on-failure" && exitCode !== 0);
    if (!shouldRestart) return;

    // 稳定运行超过 resetAfterMs 后清零，避免长跑实例偶尔崩一次就撞上限
    if (this.startedAtMs !== null && this.deps.now() - this.startedAtMs >= policy.resetAfterMs) {
      this.rec.restarts = 0;
    }
    if (policy.maxRestarts > 0 && this.rec.restarts >= policy.maxRestarts) {
      this.rec.state = "failed";
      this.rec.lastError = `实例 ${this.cfg.id} 已达重启上限 ${policy.maxRestarts}，不再重试`;
      this.notify();
      return;
    }

    const delay = nextBackoff(this.rec.restarts, policy.backoff.initialMs, policy.backoff.maxMs);
    this.rec.restarts += 1;
    this.notify();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      void this.spawn().catch((err: unknown) => {
        this.rec.state = "failed";
        this.rec.lastError = errorMessage(err);
        this.notify();
      });
    }, delay);
  }

  /**
   * stop / killForShutdown 的共同实现。
   * writeIntent 为 true 才写 desiredState（用户停止），停机路径保留原意图。
   */
  private async halt(force: boolean, writeIntent: boolean): Promise<void> {
    this.stopping = true;
    const runIdAtStop = this.runId;
    try {
      // 必须排在空守卫之前：backoff 中的实例 pid 是 null，定时器到点会把它重新拉起来
      this.cancelRestart();
      this.clearProbe();
      this.stopHealth();
      if (this.rec.pid === null || this.rec.pgid === null) {
        this.rec.state = "stopped";
        this.notify();
        return;
      }
      const pid = this.rec.pid;
      const pgid = this.rec.pgid;
      const startTime = this.rec.procStartTime;

      if (!this.deps.groupAlive(pgid)) {
        // 进程已经死了（crashed 实例）：不需要也无法做身份校验，直接落 stopped
        this.markStopped(writeIntent);
        return;
      }
      // 归属判据：本次 spawn 的（owned）或已校验过身份的接管进程组（adopted）才算「我们的」。
      // killForShutdown 已在入口用 `!owned` 拦掉接管实例（supervisor 停机不该杀独立进程），
      // 所以走到这里的 adopted 只可能来自用户显式 stop。
      if (!(this.owned || this.adopted) || startTime === null || !this.deps.matchesIdentity(pid, { startTime })) {
        // 组还活着但不归本 supervisor，或身份对不上：一个信号都不发。
        // 这条分支绝不能退化成 killGroup——pgid 可能已被系统复用给无关进程组。
        this.rec.lastError = `无法确认 pgid=${pgid} 的归属，已仅清除追踪；确需回收请手动 kill -TERM -${pgid}`;
        this.notify();
        this.clearResidual();
        return;
      }
      try {
        await this.deps.stopGroup({ pid, pgid, startTime }, force ? 0 : STOP_GRACE_MS);
      } catch (err) {
        // stopGroup 抛错：意图不变，不写 desiredState
        this.rec.lastError = errorMessage(err);
        this.notify();
        throw err;
      }
      if (this.runId !== runIdAtStop) {
        // 这一轮已结束，别把新 run 的 pid/pgid 抹成 null
        this.rec.lastError = "停止期间实例已重新启动，本次收尾写入已丢弃";
        this.notify();
        return;
      }
      this.markStopped(writeIntent);
    } finally {
      this.stopping = false;
    }
  }

  /** 收尾：state 落 stopped，按需写 desiredState，清掉 pid/pgid 追踪 */
  private markStopped(writeIntent: boolean): void {
    if (writeIntent) this.rec.desiredState = "stopped";
    this.rec.state = "stopped";
    this.rec.pid = null;
    this.rec.pgid = null;
    this.notify();
  }

  private cancelRestart(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  /** 停掉接管后的存活探测（幂等） */
  private clearProbe(): void {
    if (this.probeTimer !== null) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  /** 接管的 1 s 存活探测：组一消失就标 crashed 并停表；1 s 后仍在就认为接管成功 */
  private watchAdoptedAlive(pgid: number): void {
    const deadline = this.deps.now() + ADOPT_PROBE_MS;
    const tick = (): void => {
      this.probeTimer = setTimeout(() => {
        this.probeTimer = null;
        if (!this.deps.groupAlive(pgid)) {
          this.rec.state = "crashed";
          this.notify();
          return;
        }
        if (this.deps.now() >= deadline) return;
        tick();
      }, ADOPT_PROBE_POLL_MS);
      this.probeTimer.unref?.();
    };
    tick();
  }

  /**
   * 开周期健康检查（spec §8.2 / §8.4）。
   * none 类型不开定时器：判活只靠 spawn 里的 1.5 s 存活窗口。
   */
  private startHealth(): void {
    this.stopHealth();
    const health = this.cfg.def.health;
    if (health.type === "none") return;
    this.healthFailures = 0;
    this.healthActive = true;
    this.healthTimer = setInterval(() => {
      void this.runHealthCheck();
    }, Math.max(1, health.intervalMs));
    this.healthTimer.unref?.();
  }

  /** 停掉健康检查（幂等）：stop / killForShutdown / 退出 / 接管 都要调用 */
  private stopHealth(): void {
    this.healthActive = false;
    this.healthBusy = false;
    if (this.healthTimer !== null) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  /** 跑一次探活；同一时刻只允许一次在途，避免慢探测堆叠 */
  private async runHealthCheck(): Promise<void> {
    if (!this.healthActive || this.healthBusy) return;
    const health = this.cfg.def.health;
    this.healthBusy = true;
    try {
      let target = health.target;
      if (target !== null) {
        try {
          target = resolveHealthTarget(target, this.cfg.profile.vars);
        } catch (err) {
          // 占位符解析失败直接判不健康（spec §8.4），不要拿错误的目标去探
          this.applyHealth({ healthy: false, detail: `target 解析失败：${errorMessage(err)}` });
          return;
        }
      }
      const result = await this.deps.checkHealth({ ...health, target }, this.rec.pid ?? undefined);
      this.applyHealth(result);
    } catch (err) {
      this.applyHealth({ healthy: false, detail: errorMessage(err) });
    } finally {
      this.healthBusy = false;
    }
  }

  /**
   * 落一次探活结果。
   * 连续失败达 failures 次才进 unhealthy，**只标注不重启**（spec §8.2）；
   * 任一次成功就回 running。restarts 在这里永远不动。
   */
  private applyHealth(result: HealthResult): void {
    if (!this.healthActive) return;
    this.healthLast = result;
    if (result.healthy) {
      this.healthFailures = 0;
      if (this.rec.state === "unhealthy") {
        this.rec.state = "running";
        this.rec.lastError = null;
        this.notify();
      }
    } else {
      this.healthFailures += 1;
      const threshold = Math.max(1, this.cfg.def.health.failures);
      if (this.healthFailures >= threshold && this.rec.state !== "unhealthy") {
        this.rec.lastError = `健康检查失败：${result.detail}`;
        if (this.rec.state === "running") this.rec.state = "unhealthy";
        this.notify();
      }
    }
    for (const cb of this.healthListeners) {
      try {
        cb(result);
      } catch {
        // 监听器异常不能打断状态机
      }
    }
  }

  /** 读进程启动时间；读不到就 null（调用方据此退化成「只清追踪」） */
  private readStartTime(pid: number): string | null {
    try {
      return this.deps.processIdentity(pid)?.startTime ?? null;
    } catch {
      return null;
    }
  }

  private notify(): void {
    const snap = this.state();
    for (const cb of this.listeners) {
      try {
        cb(snap);
      } catch {
        // 监听器异常不能打断状态机
      }
    }
  }
}
