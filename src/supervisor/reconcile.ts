import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import type { InstanceId, InstanceStateRecord } from "../shared/types.ts";
import type { matchesIdentity } from "./identity.ts";
import type { Instance } from "./instance.ts";
import type { stopGroup } from "./launcher.ts";

export interface ReconcileDeps {
  matchesIdentity: typeof matchesIdentity;
  logFdMatches: (pid: number, logPath: string) => boolean;
  stopGroup: typeof stopGroup;
  killGroup: (pgid: number, signal: NodeJS.Signals) => void;
  groupAlive: (pgid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
}

export interface ReconcileResult {
  adopted: InstanceId[];
  restarted: InstanceId[];
  cleared: InstanceId[];
  removed: InstanceId[];
  orphaned: InstanceId[];
  errors: Array<{ id: InstanceId; message: string }>;
}

// 回收旧进程组：SIGTERM → 等 3 s → SIGKILL → 再等 3 s（spec §13）
const KILL_WAIT_MS = 3000;
const POLL_MS = 50;
// stopped 记录的优雅回收宽限
const STOP_GRACE_MS = 3000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** pgid 是否可用作信号目标（挡住 0/1/负数，同 launcher 的守卫） */
function usablePgid(pgid: number | null): pgid is number {
  return pgid !== null && Number.isInteger(pgid) && pgid > 1;
}

function samePath(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * 子进程是否仍持有该日志文件的 fd（pipe 接管四项校验里的第四项）。
 * pipe 模式下日志由子进程 fd 直连写入，fd 不在它手上就说明这个 pid 已经不是我们那个进程了。
 */
export function logFdMatches(pid: number, logPath: string): boolean {
  let out: string;
  try {
    out = execFileSync("lsof", ["-p", String(pid), "-a", "-d", "1,2", "-Fn"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    // lsof 失败（进程已死 / 权限不足 / 命令不存在）一律按「不匹配」处理：宁可不接管
    return false;
  }
  for (const line of out.split("\n")) {
    if (line.startsWith("n") && samePath(line.slice(1), logPath)) return true;
  }
  return false;
}

/**
 * 启动期恢复（spec §8.1.1 / §13）。
 *
 * 决策表：
 * - 配置里已没有该实例：身份匹配就 stopGroup 回收（removed），否则只标孤儿、一个信号都不发；
 * - desiredState=stopped：组还活着就回收，然后清追踪（cleared）；
 * - desiredState=running + io=pipe：matchesIdentity **且** logFdMatches 才接管（adopted），
 *   任一不成立视为已死 → 先确认旧组消失再重启（不 kill 无法确认归属的组）；
 * - desiredState=running + io=pty：旧 master 已随 supervisor 一起失效 → 先回收旧组（SIGTERM → 3 s → SIGKILL），
 *   **确认消失后**才 start；不消失记 errors 且不启动，否则同一 profile 会变成两份；
 * - 其余（进程已死）：置 crashed → start。
 *
 * 每条记录独立 try/catch：一条失败不能拦住后面的实例。
 */
export async function reconcile(
  records: Record<InstanceId, InstanceStateRecord>,
  instances: Map<InstanceId, Instance>,
  deps: ReconcileDeps,
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    adopted: [],
    restarted: [],
    cleared: [],
    removed: [],
    orphaned: [],
    errors: [],
  };

  for (const [rawId, rec] of Object.entries(records)) {
    const id = rawId as InstanceId;
    try {
      const inst = instances.get(id);
      const alive = usablePgid(rec.pgid) && deps.groupAlive(rec.pgid);

      // 1. 配置里已经没有这个实例了：能确认归属才回收
      if (inst === undefined) {
        if (alive) {
          if (!confirmIdentity(rec, deps)) {
            result.orphaned.push(id);
            result.errors.push({
              id,
              message: `配置里已没有 ${id}，但进程组 pgid=${rec.pgid} 仍存活且无法确认归属，已跳过（请手动确认后再处理）`,
            });
            continue;
          }
          await deps.stopGroup(groupTarget(rec), STOP_GRACE_MS);
        }
        result.removed.push(id);
        continue;
      }

      // 2. 用户要的是停止：把残留组收掉，然后清追踪
      if (rec.desiredState === "stopped") {
        if (alive) {
          if (!confirmIdentity(rec, deps)) {
            result.errors.push({
              id,
              message: `进程组 pgid=${rec.pgid} 仍存活但无法确认归属，未回收（请手动确认）`,
            });
            continue;
          }
          await deps.stopGroup(groupTarget(rec), STOP_GRACE_MS);
        }
        inst.clearResidual();
        result.cleared.push(id);
        continue;
      }

      // 3. pipe：四项校验全过才算接管，任一不成立走重启（绝不 kill 无法确认归属的组）
      if (rec.io === "pipe") {
        if (alive && confirmIdentity(rec, deps) && confirmLogFd(rec, deps)) {
          inst.adopt(rec);
          result.adopted.push(id);
          continue;
        }
        await restart(inst, rec, deps, false);
        result.restarted.push(id);
        continue;
      }

      // 4. pty：旧 master 已随 supervisor 失效，但**只有确认身份才允许杀旧组**。
      //    组长已退出（nohup/setsid 起的）时 matchesIdentity 不成立，此时 pgid 可能已被系统
      //    复用给无关进程组——无条件 killGroup 就是误杀。宁可报错不启动。
      await restart(inst, rec, deps, confirmIdentity(rec, deps));
      result.restarted.push(id);
    } catch (err) {
      result.errors.push({ id, message: errorMessage(err) });
    }
  }

  return result;
}

/** 身份判据：pid + 启动时间都对得上，才算「这是我们那个进程」 */
function confirmIdentity(rec: InstanceStateRecord, deps: ReconcileDeps): boolean {
  if (rec.pid === null || rec.procStartTime === null) return false;
  return deps.matchesIdentity(rec.pid, { startTime: rec.procStartTime });
}

/** 日志 fd 判据：拿不到日志路径就当不匹配 */
function confirmLogFd(rec: InstanceStateRecord, deps: ReconcileDeps): boolean {
  if (rec.pid === null || rec.logPath === null) return false;
  try {
    return deps.logFdMatches(rec.pid, rec.logPath);
  } catch {
    return false;
  }
}

function groupTarget(rec: InstanceStateRecord): { pid: number; pgid: number; startTime: string } {
  // 调用方已用 confirmIdentity 保证这三个字段都不是 null
  return { pid: rec.pid as number, pgid: rec.pgid as number, startTime: rec.procStartTime as string };
}

/** 发信号并容忍 macOS 在组解体期返回的 EPERM（与 launcher.killGroupForcing 同理） */
function signalGroup(deps: ReconcileDeps, pgid: number, signal: NodeJS.Signals): void {
  try {
    deps.killGroup(pgid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }
}

/**
 * 轮询到进程组消失。
 * 用「次数 × 间隔」而不是读时钟：单测注入的 sleep 是瞬时的，读时钟会白等满整个窗口。
 */
async function waitGone(pgid: number, deps: ReconcileDeps, timeoutMs: number): Promise<boolean> {
  const maxTries = Math.max(1, Math.ceil(timeoutMs / POLL_MS));
  for (let i = 0; i < maxTries; i++) {
    if (!deps.groupAlive(pgid)) return true;
    await deps.sleep(POLL_MS);
  }
  return !deps.groupAlive(pgid);
}

/**
 * 重启一个记录：先确认旧组消失，再 start。
 * allowKill=false 时（pipe 接管校验未通过）绝不给旧组发信号：宁可报错不启动，也不误杀无关进程组。
 */
async function restart(
  inst: Instance,
  rec: InstanceStateRecord,
  deps: ReconcileDeps,
  allowKill: boolean,
): Promise<void> {
  const pgid = rec.pgid;
  if (usablePgid(pgid) && deps.groupAlive(pgid)) {
    if (!allowKill) {
      throw new Error(
        `旧进程组 pgid=${pgid} 仍存活，但身份或日志 fd 校验未通过，拒绝启动（避免同一 profile 出现两份；` +
          `请用 ps -o pid,ppid,command -g ${pgid} 确认）`,
      );
    }
    signalGroup(deps, pgid, "SIGTERM");
    let gone = await waitGone(pgid, deps, KILL_WAIT_MS);
    if (!gone) {
      signalGroup(deps, pgid, "SIGKILL");
      gone = await waitGone(pgid, deps, KILL_WAIT_MS);
    }
    if (!gone) {
      throw new Error(`旧进程组 pgid=${pgid} 在 SIGKILL 后仍存活，拒绝启动（避免同一 profile 出现两份）`);
    }
  }
  // 组已消失：adopt 让 state 从 crashed 起步（保留 restarts / 展示信息），再按正常路径启动
  inst.adopt(rec);
  await inst.start();
}
