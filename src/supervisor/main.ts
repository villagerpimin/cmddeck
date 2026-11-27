import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveFrom } from "../shared/paths.ts";
import { dataHome, instanceLogPath, logHome } from "../shared/home.ts";
import { loadConfig, parseConfig } from "../shared/schema.ts";
import { buildArgv } from "../shared/template.ts";
import type { CommandDef, Config, InstanceId, InstanceState, ProfileDef } from "../shared/types.ts";
import { ConflictError, loadDoc, readDocFile } from "../shared/yaml-doc.ts";
import { ConfigStore } from "./config-store.ts";
import { groupAlive, matchesIdentity, processIdentity } from "./identity.ts";
import { Instance } from "./instance.ts";
import type { InstanceDeps } from "./instance.ts";
import { checkHealth } from "./health.ts";
import type { HealthResult } from "./health.ts";
import { RpcServer } from "./ipc.ts";
import type { RpcHandlers } from "./ipc.ts";
import { killGroup, launch, stopGroup } from "./launcher.ts";
import { AlreadyRunningError, acquireLock } from "./lock.ts";
import type { Lock } from "./lock.ts";
import { InstanceLogger } from "./logger.ts";
import { sampleProcesses, sumGroupMemory } from "./metrics.ts";
import { startGroup as startGroupFlow, stopGroup as stopGroupFlow } from "./orchestrator.ts";
import type { OrchestratorDeps } from "./orchestrator.ts";
import { logFdMatches, reconcile } from "./reconcile.ts";
import { StateStore } from "./state.ts";

/** 配置 tab 的条目：来自 profile.files（只读）或命令级 configFiles（可编辑备注与移除） */
export interface ConfigFileEntry {
  path: string;
  note: string | null;
  from: "profile" | "command";
}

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
  // 最近一次健康检查结果；还没查过是 null
  health: HealthResult | null;
  // 进程组 RSS 合计（字节）：没有进程 / 还没采到时是 null，不是 0
  memBytes: number | null;
}

/** 首次启动写出来的最小配置：留一句说明，免得用户以为这文件是自动生成的垃圾 */
const MINIMAL_CONFIG = `# CmdDeck 命令配置。界面里的「新建命令」会往这里追加，直接手改也可以。
# 字段说明见仓库 README。
version: 1

commands: []
`;

/** logs.tail 默认回看的字节数 */
const TAIL_BYTES = 65536;
/** 停机看门狗：超过这个时间无论清理到哪一步都退出，避免被 launchd 当成挂死 */
const SHUTDOWN_WATCHDOG_MS = 10_000;
/** mtime 差值容忍度，与 yaml-doc / config-store 保持一致 */
const MTIME_TOLERANCE_MS = 1;
/** 内存采样周期：常驻任务的占用变化是分钟级的，5 秒一轮足够，也不至于把 ps 打成高频调用 */
const METRICS_INTERVAL_MS = 5000;
/** 状态变化触发的补采延迟：把 starting → running 两次事件合并成一次 ps */
const METRICS_SETTLE_MS = 50;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** reconcile 的等待注入点：进程组回收要按 50ms 粒度轮询 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/**
 * 状态由 Instance 现算：state/desiredState/pid 取 state()，其余取 record()。
 * memBytes 由调用方从采样表里取——采样是 supervisor 的周期动作，不属于单个实例的状态机。
 */
export function buildStatus(inst: Instance, memBytes: number | null = null): InstanceStatus {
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
    health: inst.lastHealth(),
    memBytes,
  };
}

/** 实例是不是「有进程在管」：这些状态下不许热替换命令定义 */
function isActive(inst: Instance): boolean {
  const snap = inst.state();
  if (snap.pid !== null) return true;
  return snap.state === "running" || snap.state === "starting" || snap.state === "stopping" || snap.state === "unhealthy";
}

/** 判断是不是普通映射：IPC 参数一律按运行时校验，不能信类型 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 允许写入的绝对路径白名单（spec §15）：
 * 每个 command 的每个 profile 的 `files[]`（相对该命令的 cwd 解析），
 * 加上每个 command 的 `notesFile`（相对 CMDECK_HOME）。
 * 越界路径允许读，但写一律拒绝。
 */
function allowedWritePaths(config: Config, home: string): Set<string> {
  const allowed = new Set<string>();
  for (const command of config.commands) {
    for (const profile of command.profiles) {
      for (const file of profile.files) {
        allowed.add(resolveFrom(file, command.cwd));
      }
    }
    // 命令级手动登记的配置文件：用户显式加进来的路径，同样视为可写
    for (const entry of command.configFiles) {
      allowed.add(resolveFrom(entry.path, command.cwd));
    }
    if (command.notesFile !== null) {
      allowed.add(resolveFrom(command.notesFile, home));
    }
  }
  return allowed;
}

/** 备注文件路径：notesFile 优先，否则按约定落到 <CMDECK_HOME>/notes/<commandId>.md */
function notesPath(config: Config, home: string, commandId: string): string {
  const command = config.commands.find((c) => c.id === commandId);
  if (command === undefined) throw new Error(`未知命令 ${commandId}`);
  const declared = command.notesFile ?? join("notes", `${commandId}.md`);
  return resolveFrom(declared, home);
}

/** 原子写任意文本：tmp → rename；expectedMtime 不符就抛 ConflictError（不覆盖） */
async function writeTextAtomic(path: string, content: string, expectedMtime?: number): Promise<number> {
  if (expectedMtime !== undefined) {
    const info = await stat(path).catch(() => null);
    if (info === null) throw new ConflictError(`文件不存在或已被删除：${path}`);
    if (Math.abs(info.mtimeMs - expectedMtime) > MTIME_TOLERANCE_MS) {
      throw new ConflictError(
        `文件已被外部修改：${path}（期望 mtime ${expectedMtime}，磁盘上是 ${info.mtimeMs}），本次不覆盖`,
      );
    }
  }
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, path);
  } catch (err) {
    // 失败也要清掉临时文件：不给用户留半份文件
    await unlink(tmp).catch(() => {
      // 本来就没写出来
    });
    throw err;
  }
  return (await stat(path)).mtimeMs;
}

/**
 * supervisor 主程序。
 *
 * 启动顺序不可调整：
 * loadConfig → 抢锁 → 读 state → 组装 → 接线 → reconcile → listen → 信号。
 * 锁必须在读 state、spawn 之前拿到；否则两个 supervisor 会读到同一份 state 并各起一份进程。
 */
export async function main(): Promise<void> {
  const home = dataHome();
  const configPath = join(home, "commands.yaml");
  const sockPath = join(home, "supervisor.sock");

  // 1. 配置。首次启动自动生成一份最小配置：装完挂着就能用，不该先让用户去终端 mkdir。
  //    配置坏了也不退出——GUI 还要靠这个进程把错误显示出来、并让用户在配置 tab 里修。
  let config: Config;
  let startupConfigError: string | null = null;
  try {
    config = await loadConfig(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await mkdir(home, { recursive: true });
        await writeFile(configPath, MINIMAL_CONFIG, "utf8");
        config = await loadConfig(configPath);
        console.warn(`首次启动：已生成 ${configPath}`);
      } catch (writeErr) {
        console.error(`生成初始配置失败（${configPath}）：${describe(writeErr)}`);
        process.exit(1);
      }
    } else {
      // 保留原文件不动，先用空配置把进程撑起来：界面连得上，才有地方显示并修这个错
      startupConfigError = err instanceof Error ? err.message : String(err);
      console.error(`加载配置失败（${configPath}）：${describe(err)}；先用空配置启动，等你修好`);
      config = parseConfig({ version: 1 }, home);
    }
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

  // 3. 读 state。reconcile 放到实例组装好之后再跑：它要直接 adopt/start 实例
  const stateStore = new StateStore(join(home, "state.json"));
  const loaded = await stateStore.load();

  // 4. 组装命令 × profile
  const instances = new Map<InstanceId, Instance>();
  const loggers = new Map<InstanceId, InstanceLogger>();
  // 内存读数：key 是实例 id，value 是进程组 RSS 合计（字节）。pid 没了就把 key 删掉，
  // 界面据此区分「没跑」与「占 0」——留着一个过期数字是最会骗人的状态
  const memBytesById = new Map<InstanceId, number | null>();
  // 状态变化触发的补采句柄：同一轮里多次 notify 只跑一次 ps
  let metricsTimer: NodeJS.Timeout | null = null;
  // 每条实例当前用的命令定义指纹：配置改了但实例还在跑时，等它停下来再换（见 swapIfStale）
  const defSignatures = new Map<InstanceId, string>();
  const staleDefs = new Map<InstanceId, { def: CommandDef; profile: ProfileDef; signature: string }>();
  // 启动期就坏掉的配置要一路带到 UI：否则进程活了但用户不知道为什么一条命令都没有
  let configError: string | null = startupConfigError;

  const instanceDeps: InstanceDeps = {
    launch,
    stopGroup,
    matchesIdentity,
    processIdentity,
    checkHealth,
    groupAlive,
    now: Date.now,
  };

  // 配置中心：写盘、重载、外部变更都在它里面；watcher 到下面的 load() 才真正启动
  const configStore = new ConfigStore({
    configPath,
    // 首次 load 若再失败（配置语法坏），回退到上面准备好的那份，让进程活下来
    initialConfig: config,
    onReload: (next) => {
      configError = null;
      applyConfig(next);
    },
    onError: (err) => {
      configError = err.message;
      console.warn(`配置错误（保留上一份可用配置，不写盘）：${err.message}`);
    },
  });

  const server = new RpcServer(buildHandlers());
  const logRoot = logHome();

  for (const def of config.commands) {
    for (const profile of def.profiles) createInstance(def, profile);
  }

  // 5. 交给配置中心：mtime 对齐到磁盘最新，此后外部改动才会触发重载
  applyConfig(await configStore.load());

  // 6. 恢复：按 state.json 的 desiredState 接管 / 回收 / 重启（决策表见 reconcile.ts）
  const reconciled = await reconcile(loaded.instances, instances, {
    matchesIdentity,
    logFdMatches,
    stopGroup,
    killGroup,
    groupAlive,
    sleep,
  });
  // 回收完的记录直接删掉：留着只会让下次启动再判一遍「已死」
  for (const id of [...reconciled.removed, ...reconciled.cleared]) {
    await stateStore.delete(id).catch((e: unknown) => {
      console.warn("状态落盘失败（降级，不中断进程管理）:", e);
    });
  }
  console.log(
    `恢复：接管 ${reconciled.adopted.length} / 重启 ${reconciled.restarted.length} / ` +
      `回收 ${reconciled.cleared.length + reconciled.removed.length} / 孤儿 ${reconciled.orphaned.length}`,
  );
  for (const failure of reconciled.errors) {
    console.warn(`恢复失败（${failure.id}）：${failure.message}`);
  }

  // 7. handlers 已随 server 构造注册好，这里 listen
  await server.listen(sockPath);

  // 7.5 内存读数：先采一轮（接管来的实例也要有数），之后按周期刷新
  sampleMetrics();
  const metricsTicker = setInterval(sampleMetrics, METRICS_INTERVAL_MS);
  metricsTicker.unref();

  // 8. 信号：shuttingDown 防重入（连按两次 Ctrl-C 只跑一遍）
  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    const watchdog = setTimeout(() => process.exit(1), SHUTDOWN_WATCHDOG_MS);
    watchdog.unref();
    void (async () => {
      try {
        // allSettled：任何一个实例抛错都不能中断后面几个清理动作
        const results = await Promise.allSettled([...instances.values()].map((i) => i.killForShutdown()));
        for (const r of results) {
          if (r.status === "rejected") console.error("停机失败:", r.reason);
        }
        await stateStore.flush();
        // 不关日志会在 exit(0) 时丢掉未 flush 的尾部字节
        await Promise.allSettled([...loggers.values()].map((l) => l.close()));
        // 内存采样是 unref 的定时器：不挡退出，但停机时也没必要再跑一轮。
        // 补采定时器必须一起清：它 50ms 后可能正好落在 5s 停进程窗口里
        clearInterval(metricsTicker);
        if (metricsTimer !== null) {
          clearTimeout(metricsTimer);
          metricsTimer = null;
        }
        configStore.close();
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

  /** 命令定义的指纹：只用来判断「定义有没有变」 */
  function defSignature(def: CommandDef): string {
    return JSON.stringify(def);
  }

  /** 建一个实例并接进状态 / 事件流（初次组装与配置变更共用这一条路径） */
  function createInstance(def: CommandDef, profile: ProfileDef): Instance {
    const id = `${def.id}/${profile.id}` as InstanceId;
    // 实例重建（配置变更 / 停下来换定义）也意味着旧读数作废：
    // 不清掉的话界面会拿上一轮进程组的数字冒充新实例的占用
    memBytesById.delete(id);
    const logPath = instanceLogPath(logRoot, id);
    // pipe 模式下日志的唯一写者是子进程（fd 直连），logger 只读，所以用 tailer
    const logger = new InstanceLogger({ filePath: logPath, mode: def.io === "pipe" ? "tailer" : "writer" });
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
        io: def.io,
        // 不传 prior：启动期恢复全部交给 reconcile（它按记录决定 adopt / 回收 / 重启）
      },
      instanceDeps,
    );
    instances.set(id, inst);
    defSignatures.set(id, defSignature(def));
    wire(id, inst);
    return inst;
  }

  /** 接线：状态落盘 + 事件广播，缺一条就有功能是死的 */
  function wire(id: InstanceId, inst: Instance): void {
    inst.onState(() => {
      // 必须 catch：落盘失败变成 unhandledRejection 会触发顶层 exit(1)，
      // pty master fd 一关，所有受管进程一起收 SIGHUP（spec §13 明令禁止）
      stateStore
        .set(id, inst.record())
        .catch((e: unknown) => console.warn("状态落盘失败（降级，不中断进程管理）:", e));
      // 读数只在「进程确实在跑」时才有意义：crashed / failed / stopped 一律清掉。
      // 不能只看 pid 是否为 null——崩溃后 Instance 故意保留 pid/pgid 当残留现场，
      // 只按 pid 判会让界面一直挂着上一轮的数字。
      const snap = inst.state();
      const live = snap.state === "running" || snap.state === "unhealthy" || snap.state === "starting";
      if (!live || snap.pid === null) memBytesById.delete(id);
      else if (!memBytesById.has(id)) scheduleMetrics();
      server.broadcast({ type: "state", instanceId: id, ...buildStatus(inst, memBytesById.get(id) ?? null) });
      // 定义改过但当时还在跑：等它停下来再换上新定义
      swapIfStale(id, inst);
    });
    // 健康检查结果单独广播一条事件；status 里同时带最后一次结果
    inst.onHealth((r) => {
      server.broadcast({
        type: "health",
        instanceId: id,
        healthy: r.healthy,
        detail: r.healthy ? null : r.detail,
        at: new Date(Date.now()).toISOString(),
      });
    });
    inst.onData((chunk: string) => {
      // Instance 转发前已 logger.append 过，所以 offset() 就是这条 chunk 的末尾偏移
      server.broadcast({
        type: "log",
        instanceId: id,
        stream: "stdout",
        offset: loggers.get(id)?.offset() ?? 0,
        data: Buffer.from(chunk).toString("base64"),
      });
    });
  }

  /**
   * 采一轮常驻任务的内存占用：ps 扫一次全表，按 pgid 汇总整组 RSS。
   *
   * 汇总整组而不只看组长：`frpc -c frpc.toml` 这类命令真正吃内存的是 shell 下面那个子进程，
   * 组长往往只是一层壳。组已经不在时读数是 null 而不是 0——界面才分得清「没跑」和「占 0」。
   *
   * 归属校验一步都不能省：进程退出后 Instance 仍保留 pid/pgid（崩溃现场要留着给残留守卫看），
   * 而 pid 会被系统回收、pgid 会被复用给无关进程组。少了这一条，界面就会把别人的 RSS
   * 报成这条常驻任务的占用——和 stop 路径「身份对不上就一个信号都不发」是同一个原则。
   */
  function sampleMetrics(): void {
    const groups = new Map<number, InstanceId[]>();
    for (const [id, inst] of instances) {
      const rec = inst.record();
      const pgid = rec.pgid;
      if (pgid === null || !Number.isInteger(pgid) || pgid <= 1) {
        memBytesById.delete(id);
        continue;
      }
      if (
        !groupAlive(pgid) ||
        rec.pid === null ||
        rec.procStartTime === null ||
        !matchesIdentity(rec.pid, { startTime: rec.procStartTime })
      ) {
        memBytesById.delete(id);
        continue;
      }
      const ids = groups.get(pgid);
      if (ids === undefined) groups.set(pgid, [id]);
      else ids.push(id);
    }
    if (groups.size === 0) return;
    const samples = sampleProcesses();
    // ps 这一轮失败：保留上一次读数，不凭一次失败把界面清零
    if (samples === null) return;
    const sums = sumGroupMemory(samples, groups.keys());
    for (const [pgid, ids] of groups) {
      const bytes = sums.get(pgid) ?? null;
      for (const id of ids) {
        const prev = memBytesById.get(id) ?? null;
        if (bytes === null) memBytesById.delete(id);
        else memBytesById.set(id, bytes);
        // 只在读数变化时广播：稳定运行的实例不必每 5 秒吵一次订阅者
        if (prev !== bytes) server.broadcast({ type: "metrics", instanceId: id, memBytes: bytes });
      }
    }
  }

  /** 合并同一轮状态变化里的补采：starting → running 只跑一次 ps */
  function scheduleMetrics(): void {
    if (metricsTimer !== null) return;
    metricsTimer = setTimeout(() => {
      metricsTimer = null;
      sampleMetrics();
    }, METRICS_SETTLE_MS);
    metricsTimer.unref();
  }

  /** 配置变更后把实例集合调整成配置描述的样子 */
  function applyConfig(next: Config): void {
    config = next;
    const wanted = new Map<InstanceId, { def: CommandDef; profile: ProfileDef }>();
    for (const def of next.commands) {
      for (const profile of def.profiles) wanted.set(`${def.id}/${profile.id}`, { def, profile });
    }

    // 1. 配置里删掉的实例：先停（不留看不见的孤儿进程），再回收 logger 与状态记录
    for (const id of [...instances.keys()]) {
      if (wanted.has(id)) continue;
      const inst = instances.get(id);
      instances.delete(id);
      defSignatures.delete(id);
      staleDefs.delete(id);
      memBytesById.delete(id);
      if (inst !== undefined && isActive(inst)) {
        void inst
          .stop(true)
          .catch((e: unknown) => console.warn(`停止已从配置删除的实例 ${id} 失败：${errorMessage(e)}`));
      }
      void loggers.get(id)?.close().catch(() => {
        // 关不上不影响后续
      });
      loggers.delete(id);
      void stateStore.delete(id).catch(() => {
        // 记录删不掉最多下次启动多判一次「已死」
      });
    }

    // 2. 新增 / 定义变更的实例
    for (const [id, entry] of wanted) {
      const signature = defSignature(entry.def);
      const existing = instances.get(id);
      if (existing !== undefined && defSignatures.get(id) === signature) continue;
      if (existing !== undefined && isActive(existing)) {
        // 正在跑：进程已经按旧定义起来了，热替换会丢状态；记下来等它停下来再换
        staleDefs.set(id, { def: entry.def, profile: entry.profile, signature });
        continue;
      }
      if (existing !== undefined) {
        // 空闲实例直接按新定义重建（旧对象没有定时器在跑，可以丢弃）
        instances.delete(id);
        void loggers.get(id)?.close().catch(() => {
          // 同上
        });
        loggers.delete(id);
        void stateStore.delete(id).catch(() => {
          // 同上
        });
      }
      staleDefs.delete(id);
      createInstance(entry.def, entry.profile);
    }
  }

  /** 实例停下来之后，把「定义已变更」的旧对象换成按新定义建的（下一次启动就用新命令） */
  function swapIfStale(id: InstanceId, inst: Instance): void {
    const pending = staleDefs.get(id);
    if (pending === undefined) return;
    if (instances.get(id) !== inst) {
      staleDefs.delete(id);
      return;
    }
    if (isActive(inst)) return;
    staleDefs.delete(id);
    defSignatures.delete(id);
    instances.delete(id);
    void loggers.get(id)?.close().catch(() => {
      // 同上
    });
    loggers.delete(id);
    void stateStore.delete(id).catch(() => {
      // 同上
    });
    createInstance(pending.def, pending.profile);
  }

  /** 等实例真正进入 running：比 start() 返回更严格，编排的看门狗就靠它 */
  async function waitRunning(id: InstanceId, timeoutMs: number): Promise<void> {
    const inst = instances.get(id);
    if (inst === undefined) throw new Error(`未知实例 ${id}`);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snap = inst.state();
      if (snap.state === "running" || snap.state === "unhealthy") return;
      if (Date.now() >= deadline) {
        throw new Error(`实例 ${id} 在 ${timeoutMs}ms 内未进入 running（当前 ${snap.state}）`);
      }
      await sleep(50);
    }
  }

  /** 编排的依赖注入：实例表与命令表都是「当下这一份」，配置一变就跟着变 */
  function orchestratorDeps(): OrchestratorDeps {
    return { instances, groups: config.groups, commands: config.commands, waitRunning, sleep };
  }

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
      for (const [id, inst] of instances) out[id] = buildStatus(inst, memBytesById.get(id) ?? null);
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
    /** params.command 必须是一个映射（zod 的校验在 config-store 里） */
    const commandInput = (params: any): Record<string, unknown> => {
      const value = params?.command;
      if (!isRecord(value)) throw new Error("缺少 command");
      return value;
    };
    /** params.group 必须是一个映射 */
    const groupInput = (params: any): Record<string, unknown> => {
      const value = params?.group;
      if (!isRecord(value)) throw new Error("缺少 group");
      return value;
    };
    const expectedMtime = (params: any): number | undefined =>
      typeof params?.expectedMtime === "number" ? params.expectedMtime : undefined;
    const requireString = (value: unknown, name: string): string => {
      if (typeof value !== "string" || value === "") throw new Error(`缺少 ${name}`);
      return value;
    };
    /** 请求里的路径：相对路径按 commands.yaml 所在目录解析（与 cwd 的解析基准一致） */
    const resolvePath = (value: unknown): string => {
      const target = requireString(value, "path");
      return resolveFrom(target, config.baseDir);
    };
    /** 只校验待保存的那一条：其余命令沿用当前生效的配置 */
    const validateCommand = (candidate: Record<string, unknown>): { ok: boolean; errors: string[] } => {
      const others = config.commands.filter((c) => c.id !== candidate.id);
      try {
        parseConfig(
          { version: 1, defaults: config.defaults, groups: config.groups, commands: [...others, candidate] },
          config.baseDir,
        );
        return { ok: true, errors: [] };
      } catch (err) {
        return { ok: false, errors: [errorMessage(err)] };
      }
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
          // 左侧列表悬停提示用；模板原文（{var} 不展开），与详情页显示一致
          cmd: def.cmd,
          cwd: def.cwd,
        })),
        // 侧栏分组树要用名字，光有 command.group 拼不出来
        groups: config.groups.map((g) => ({ id: g.id, name: g.name })),
        // UI 保存时要带这个 expectedMtime；语法错时 configError 非空，用来做顶部常驻告警
        mtime: configStore.mtime(),
        configError,
      }),
      // 表单预填用：返回该命令在 YAML 里的原始字段（含 UI 不暴露的 restart/health 等），
      // 保存时把这些原样带回去，才能做到「只改用户动过的键」
      "commands.get": async (params: any) => {
        const commandId = requireString(params?.commandId, "commandId");
        const snapshot = await readDocFile(configPath);
        const raw = loadDoc(snapshot.text).toJS() as { commands?: Array<Record<string, unknown>> } | null;
        const command = (raw?.commands ?? []).find((c) => c !== null && c !== undefined && c.id === commandId) ?? null;
        // 前端要按绝对路径做 files.read/write（写白名单也是按绝对路径判的），一次算好给出去。
        // 两个来源：profile.files（只读展示）与命令级 configFiles（用户手动登记，带备注、可编辑）
        const def = config.commands.find((c) => c.id === commandId);
        const entries: ConfigFileEntry[] = [];
        if (def !== undefined) {
          for (const profile of def.profiles) {
            for (const file of profile.files) {
              entries.push({ path: resolveFrom(file, def.cwd), note: null, from: "profile" });
            }
          }
          for (const entry of def.configFiles) {
            entries.push({ path: resolveFrom(entry.path, def.cwd), note: entry.note, from: "command" });
          }
        }
        // 同一路径两处都登记时保留命令级那条：它带备注，也更符合用户预期
        const byPath = new Map<string, ConfigFileEntry>();
        for (const entry of entries) {
          if (byPath.get(entry.path)?.from === "command") continue;
          byPath.set(entry.path, entry);
        }
        return { command, files: [...byPath.values()], mtime: snapshot.mtimeMs };
      },
      "commands.upsert": async (params: any) => ({
        config: await configStore.upsert(commandInput(params), expectedMtime(params)),
      }),
      "commands.delete": async (params: any) => {
        const commandId = requireString(params?.commandId, "commandId");
        if (!config.commands.some((c) => c.id === commandId)) throw new Error(`未知命令 ${commandId}`);
        const targets = [...instances.entries()].filter(([id]) => id.startsWith(`${commandId}/`));
        const active = targets.filter(([, inst]) => isActive(inst));
        if (active.length > 0 && params?.force !== true) {
          throw new Error(
            `命令 ${commandId} 正在运行（${active.map(([id]) => id).join(", ")}），先停止再删，或带 force`,
          );
        }
        // force：先把进程停干净，再删配置（配置一删，实例就从实例表里消失）
        for (const [, inst] of active) await inst.stop(true);
        return { config: await configStore.remove(commandId, expectedMtime(params)) };
      },
      "commands.reorder": async (params: any) => ({
        config: await configStore.reorder(
          params?.group === undefined || params?.group === null ? null : String(params.group),
          Array.isArray(params?.ids) ? params.ids.map(String) : [],
          expectedMtime(params),
        ),
      }),
      "groups.upsert": async (params: any) => ({
        config: await configStore.upsertGroup(groupInput(params), expectedMtime(params)),
      }),
      "groups.delete": async (params: any) => ({
        config: await configStore.removeGroup(requireString(params?.groupId, "groupId"), expectedMtime(params)),
      }),
      "groups.start": async (params: any) =>
        startGroupFlow(orchestratorDeps(), requireString(params?.groupId, "groupId")),
      "groups.stop": async (params: any) => {
        await stopGroupFlow(orchestratorDeps(), requireString(params?.groupId, "groupId"));
        return { ok: true };
      },
      validate: async (params: any) => validateCommand(commandInput(params)),
      "config.reload": async () => ({ config: await configStore.reload() }),
      "files.read": async (params: any) => {
        const target = resolvePath(params?.path);
        // 越界路径允许读（spec §15）：本工具的安全边界等于本机用户权限
        const file = await readDocFile(target);
        return { path: target, content: file.text, mtimeMs: file.mtimeMs };
      },
      "files.write": async (params: any) => {
        const target = resolvePath(params?.path);
        // 写只允许白名单内的路径：profile.files[] 与 notesFile
        if (!allowedWritePaths(config, home).has(target)) {
          throw new Error(`不在允许写入的白名单内：${target}`);
        }
        const mtimeMs = await writeTextAtomic(target, String(params?.content ?? ""), expectedMtime(params));
        return { path: target, mtimeMs };
      },
      "files.stat": async (params: any) => {
        const target = resolvePath(params?.path);
        try {
          const info = await stat(target);
          return { path: target, exists: true, mtimeMs: info.mtimeMs, size: info.size };
        } catch {
          // 不存在不是错误：UI 用它判断「要不要新建」
          return { path: target, exists: false, mtimeMs: null, size: 0 };
        }
      },
      "notes.read": async (params: any) => {
        const commandId = requireString(params?.commandId, "commandId");
        const target = notesPath(config, home, commandId);
        try {
          const file = await readDocFile(target);
          return { commandId, path: target, content: file.text, mtimeMs: file.mtimeMs };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            return { commandId, path: target, content: "", mtimeMs: 0 };
          }
          throw err;
        }
      },
      "notes.write": async (params: any) => {
        const commandId = requireString(params?.commandId, "commandId");
        const target = notesPath(config, home, commandId);
        const mtimeMs = await writeTextAtomic(target, String(params?.content ?? ""), expectedMtime(params));
        return { commandId, path: target, mtimeMs };
      },
      "instances.list": async () => snapshot(),
      "instances.status": async (params: any) => {
        const inst = find(params.instanceId);
        return buildStatus(inst, memBytesById.get(params.instanceId as InstanceId) ?? null);
      },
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
      "logs.clear": async (params: any) => {
        const instanceId = requireString(params?.instanceId, "instanceId") as InstanceId;
        const logger = loggers.get(instanceId);
        if (logger !== undefined) {
          logger.clear();
          return { ok: true };
        }
        // 没有对应 logger（命令已从配置里删掉）：直接截断磁盘文件，ENOENT 等同于已经是空的
        const path = instanceLogPath(logHome(), instanceId);
        try {
          await writeFile(path, "", "utf8");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        return { ok: true };
      },
      "logs.tail": async (params: any) => tail(params),
      /**
       * 请求 supervisor 自己退出。GUI 的「重启 supervisor」用它换掉不是自己拉起的那种
       * （launchd 托管、终端里手动起的）。socket 是 0600，边界等同于本机用户权限。
       */
      "server.shutdown": async () => {
        // 先让响应发出去，再走正常停机：回收实例 → flush → 释放锁 → exit
        setTimeout(() => { shutdown(); }, 50);
        return { ok: true };
      },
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
