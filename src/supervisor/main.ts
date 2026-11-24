import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { dataHome, instanceLogPath, logHome } from "../shared/home.ts";
import { loadConfig } from "../shared/schema.ts";
import { buildArgv } from "../shared/template.ts";
import type { Config, InstanceId, InstanceState, InstanceStateRecord } from "../shared/types.ts";
import { groupAlive, matchesIdentity, processIdentity } from "./identity.ts";
import { Instance } from "./instance.ts";
import { RpcServer } from "./ipc.ts";
import type { RpcHandlers } from "./ipc.ts";
import { launch, stopGroup } from "./launcher.ts";
import { AlreadyRunningError, acquireLock } from "./lock.ts";
import type { Lock } from "./lock.ts";
import { InstanceLogger } from "./logger.ts";
import { StateStore } from "./state.ts";

/** 对外的实例状态：全部从 Instance 现取，不另建一份（两份状态必然漂移） */
export interface InstanceStatus {
  state: InstanceState;
  desiredState: "running" | "stopped";
  pid: number | null;
  pgid: number | null;
  exitCode: number | null;
  startedAt: string | null;
  restarts: number;
  lastError: string | null;
}

/** logs.tail 默认回看的字节数 */
const TAIL_BYTES = 65536;
/** 停机看门狗：超过这个时间无论清理到哪一步都退出，避免被 launchd 当成挂死 */
const SHUTDOWN_WATCHDOG_MS = 10_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** 状态由 Instance 现算：state/desiredState/pid 取 state()，其余取 record() */
export function buildStatus(inst: Instance): InstanceStatus {
  const snap = inst.state();
  const record = inst.record();
  return {
    state: snap.state,
    desiredState: snap.desiredState,
    pid: snap.pid,
    pgid: record.pgid,
    exitCode: record.lastExit?.code ?? null,
    startedAt: record.startedAt,
    restarts: record.restarts,
    lastError: record.lastError,
  };
}

/**
 * 启动期改写：判活 → 按 desiredState 定终态。
 *
 * 判据是 desiredState 而不是 state：优雅 SIGTERM 停机后 state 已是 stopped 而
 * desiredState 仍是 running，用 state 判会让这条记录永远不被标成 crashed。
 * 判活只看「组是否还在」：命令带 & / nohup / setsid 时组长可能早退而组里子进程还活着，
 * 要求 matchesIdentity 为真会让残留守卫失效、同一 profile 起第二份。
 */
function rewriteRecord(record: InstanceStateRecord): InstanceStateRecord {
  const next = structuredClone(record);
  const pgid = record.pgid;
  const groupStillAlive = pgid !== null && Number.isInteger(pgid) && pgid > 1 && groupAlive(pgid);
  if (groupStillAlive) {
    // 保留 pid/pgid/procStartTime：残留守卫要靠它拦住同 profile 的第二次启动。M1a 不杀它。
    next.state = "crashed";
    let detail = `检测到残留进程组 pgid=${pgid}，M1a 不接管`;
    const identityUnknown =
      record.pid === null ||
      record.procStartTime === null ||
      !matchesIdentity(record.pid, { startTime: record.procStartTime });
    if (identityUnknown) detail += "（组长已退出，无法确认归属）";
    next.lastError = detail;
    return next;
  }
  next.pid = null;
  next.pgid = null;
  if (record.desiredState === "running") {
    next.state = "crashed";
    next.lastError = next.lastError ?? "上次 supervisor 退出时该实例仍在运行（desiredState=running），M1a 不自动恢复";
  } else {
    next.state = "stopped";
  }
  return next;
}

/**
 * supervisor 主程序。
 *
 * 启动顺序不可调整：
 * loadConfig → 抢锁 → 判活改写 state → 组装 → 接线 → listen → 信号。
 * 锁必须在读 state、spawn 之前拿到；否则两个 supervisor 会读到同一份 state 并各起一份进程。
 */
export async function main(): Promise<void> {
  const home = dataHome();
  const configPath = join(home, "commands.yaml");
  const sockPath = join(home, "supervisor.sock");

  // 1. 配置
  let config: Config;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    console.error(`加载配置失败（${configPath}）：${describe(err)}`);
    process.exit(1);
  }

  // 2. 单实例锁。AlreadyRunningError 不是错误，是「已有一个在跑」
  let lock: Lock;
  try {
    lock = await acquireLock(home);
  } catch (err) {
    if (err instanceof AlreadyRunningError) {
      console.error(`${err.message}，本进程退出`);
      process.exit(0);
    }
    console.error(`抢锁失败（${join(home, "supervisor.lock")}）：${describe(err)}`);
    process.exit(1);
  }

  // 3. 读 state → 逐条判活改写 → 立刻落盘；改写后的记录进 priorById 供组装使用
  const store = new StateStore(join(home, "state.json"));
  const loaded = await store.load();
  const priorById = new Map<InstanceId, InstanceStateRecord>();
  for (const [rawId, record] of Object.entries(loaded.instances)) {
    const id = rawId as InstanceId;
    const next = rewriteRecord(record);
    await store.set(id, next).catch((e: unknown) => {
      console.warn("状态落盘失败（降级，不中断进程管理）:", e);
    });
    priorById.set(id, next);
  }

  // 4. 组装命令 × profile。pipe 模式先拒，不留半成品
  for (const def of config.commands) {
    if (def.io === "pipe") {
      console.error(`M1a 未实现 pipe 模式，拒绝启动（命令 ${def.id} 的 io 为 pipe）`);
      process.exit(1);
    }
  }

  const instances = new Map<InstanceId, Instance>();
  const loggers = new Map<InstanceId, InstanceLogger>();
  const server = new RpcServer(buildHandlers());
  const logRoot = logHome();

  for (const def of config.commands) {
    for (const profile of def.profiles) {
      const id = `${def.id}/${profile.id}` as InstanceId;
      const logPath = instanceLogPath(logRoot, id);
      const logger = new InstanceLogger({ filePath: logPath });
      loggers.set(id, logger);
      // 第三个实参必须是 process.env，否则 {env:NAME} 永远解析成空串
      const built = buildArgv(def, profile, process.env);
      const inst = new Instance(
        {
          id,
          def,
          profile,
          logger,
          env: built.env,
          logPath,
          // 传改写后的记录：state/lastError 已修正，pid/pgid 在残留分支被保留
          prior: priorById.get(id),
        },
        { launch, stopGroup, matchesIdentity, processIdentity, groupAlive, now: Date.now },
      );
      instances.set(id, inst);

      // 5. 接线：状态落盘 + 事件广播，缺一条就有功能是死的
      inst.onState(() => {
        // 必须 catch：落盘失败变成 unhandledRejection 会触发顶层 exit(1)，
        // pty master fd 一关，所有受管进程一起收 SIGHUP（spec §13 明令禁止）
        store
          .set(id, inst.record())
          .catch((e: unknown) => console.warn("状态落盘失败（降级，不中断进程管理）:", e));
        server.broadcast({ type: "state", instanceId: id, ...buildStatus(inst) });
      });
      inst.onData((chunk: string) => {
        // Instance 转发前已 logger.append 过，所以 offset() 就是这条 chunk 的末尾偏移
        server.broadcast({
          type: "log",
          instanceId: id,
          stream: "stdout",
          offset: logger.offset(),
          data: Buffer.from(chunk).toString("base64"),
        });
      });
    }
  }

  // 6. handlers 已随 server 构造注册好，这里 listen
  await server.listen(sockPath);

  // 7. 信号：shuttingDown 防重入（连按两次 Ctrl-C 只跑一遍）
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    const watchdog = setTimeout(() => process.exit(1), SHUTDOWN_WATCHDOG_MS);
    watchdog.unref();
    void (async () => {
      try {
        // allSettled：任何一个实例抛错都不能中断后面三个清理动作
        const results = await Promise.allSettled([...instances.values()].map((i) => i.killForShutdown()));
        for (const r of results) {
          if (r.status === "rejected") console.error("停机失败:", r.reason);
        }
        await store.flush();
        // 不关日志会在 exit(0) 时丢掉未 flush 的尾部字节
        await Promise.allSettled([...loggers.values()].map((l) => l.close()));
        await server.close();
      } finally {
        await lock.release().catch((e: unknown) => console.error("释放锁失败:", e));
        clearTimeout(watchdog);
        // 即使有个别实例没停干净也 exit(0)：flush 与 release 已完成，
        // 留在原地只会被 launchd 判成崩溃并重拉
        process.exit(0);
      }
    })();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  /** handlers 全表；未知 instanceId 一律抛错，由 IPC 层转成 -32603 */
  function buildHandlers(): RpcHandlers {
    const find = (instanceId: unknown): Instance => {
      if (typeof instanceId !== "string") throw new Error("缺少 instanceId");
      const inst = instances.get(instanceId as InstanceId);
      if (inst === undefined) throw new Error(`未知实例 ${instanceId}`);
      return inst;
    };
    const snapshot = (): { instances: Record<string, InstanceStatus> } => {
      const out: Record<string, InstanceStatus> = {};
      for (const [id, inst] of instances) out[id] = buildStatus(inst);
      return { instances: out };
    };
    const tail = (params: any): { offset: number; data: string } => {
      const record = find(params.instanceId).record();
      if (record.logPath === null) return { offset: 0, data: "" };
      let size: number;
      try {
        size = statSync(record.logPath).size;
      } catch {
        return { offset: 0, data: "" };
      }
      const requested = params.offsetBytes;
      const start = typeof requested === "number" && requested >= 0 ? requested : Math.max(0, size - TAIL_BYTES);
      const end = size;
      let slice: Buffer;
      try {
        slice = readFileSync(record.logPath).subarray(start, end);
      } catch {
        return { offset: 0, data: "" };
      }
      // offset 是「读到哪儿」的下一个位置：客户端拿它继续 follow，不会重复消费同一段字节
      return { offset: end, data: slice.toString("base64") };
    };
    return {
      subscribe: async () => snapshot(),
      "commands.list": async () => ({
        commands: config.commands.map((def) => ({
          id: def.id,
          name: def.name,
          profiles: def.profiles.map((p) => p.id),
          group: def.group,
          io: def.io,
        })),
      }),
      "instances.list": async () => snapshot(),
      "instances.status": async (params: any) => buildStatus(find(params.instanceId)),
      "instances.start": async (params: any) => {
        await find(params.instanceId).start();
        return { ok: true };
      },
      "instances.stop": async (params: any) => {
        await find(params.instanceId).stop(params.force === true);
        return { ok: true };
      },
      "instances.restart": async (params: any) => {
        await find(params.instanceId).restart();
        return { ok: true };
      },
      "instances.clearResidual": async (params: any) => {
        find(params.instanceId).clearResidual();
        return { ok: true };
      },
      "logs.tail": async (params: any) => tail(params),
      "status.ping": async () => ({ ok: true, pid: process.pid }),
    };
  }
}

// 运行期唯一的异步失败源是状态/日志落盘：只告警、不退出。
// 因为落盘失败而自杀会连带把所有受管进程 SIGHUP 掉（spec §13）。
process.on("unhandledRejection", (reason) => {
  console.warn("未处理的 Promise 拒绝（忽略，不退出）:", errorMessage(reason));
});
// 真正的编程错误：硬撑着跑只会更糟
process.on("uncaughtException", (err) => {
  console.error("未捕获异常:", err);
  process.exit(1);
});

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
