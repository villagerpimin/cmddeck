import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/shared/schema.ts";
import { buildArgv } from "../src/shared/template.ts";
import type { CommandDef, InstanceId, InstanceStateRecord, ProfileDef } from "../src/shared/types.ts";
import { groupAlive, matchesIdentity, processIdentity } from "../src/supervisor/identity.ts";
import { checkHealth } from "../src/supervisor/health.ts";
import { Instance } from "../src/supervisor/instance.ts";
import type { InstanceConfig, InstanceDeps } from "../src/supervisor/instance.ts";
import { launch, stopGroup } from "../src/supervisor/launcher.ts";
import type { Launched, LaunchSpec } from "../src/supervisor/launcher.ts";
import { InstanceLogger } from "../src/supervisor/logger.ts";
import { RpcClient, RpcServer } from "../src/supervisor/ipc.ts";
import type { RpcHandlers } from "../src/supervisor/ipc.ts";

/** 等待 ms 毫秒 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** 每 20ms 轮询 cond 直到为真；超时抛错并带上 label 便于定位是哪一步卡住 */
export async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await sleep(20);
  }
  throw new Error(`超时等待 ${label}`);
}

/** 建一个临时目录，测试一律不写真实 ~/Library */
export async function mkTmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "cmddeck-"));
}

/** 建临时数据目录并写入 <dir>/commands.yaml（自动补 version: 1），返回该目录 */
export async function mkTmpHome(cfg: Record<string, unknown> = {}): Promise<string> {
  const dir = await mkTmpDir();
  // JSON 是 YAML 1.2 的子集，yaml.parse 可直接解析，免去手写 YAML 字符串转义
  await writeFile(join(dir, "commands.yaml"), JSON.stringify({ version: 1, ...cfg }), "utf8");
  return dir;
}

/** 造一个字段齐全的 CommandDef：走 parseConfig，避免手写 30 个字段 */
export function def(over: Partial<CommandDef> = {}): CommandDef {
  return parseConfig({
    version: 1,
    commands: [{ id: "x", name: "x", cmd: "echo", cwd: "/tmp", ...over }],
  }).commands[0];
}

/** 造一个 ProfileDef：默认 default profile，vars 为空 */
export function profile(over: Partial<ProfileDef> = {}): ProfileDef {
  return { id: "default", name: "default", vars: {}, files: [], ...over };
}

/** 把 ProcessEnv 收成纯 string 的 Record：PTY 的 env 不接受 undefined 值 */
function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * 造一个 LaunchSpec：默认用 /bin/sh -c 跑 cmd、cwd 取当前目录。
 * logPath 落在系统临时目录（mkTmpDir 是异步的，没法当同步默认值），需要时用 over.logPath 覆盖。
 */
export function spec(cmd: string, over: Partial<LaunchSpec> = {}): LaunchSpec {
  return {
    argv: ["/bin/sh", "-c", cmd],
    cwd: process.cwd(),
    env: stringEnv(process.env),
    logPath: join(tmpdir(), `cmddeck-spec-${randomUUID()}.log`),
    io: "pty",
    ...over,
  };
}
/** 订阅输出与退出，返回累积的输出；exit 后留一点时间把尾巴数据收完 */
export function collect(p: Launched): Promise<string> {
  let out = "";
  p.onData((chunk) => {
    out += chunk;
  });
  return new Promise((resolveCollect) => {
    p.onExit(() => {
      setTimeout(() => resolveCollect(out), 50);
    });
  });
}

/**
 * 列进程组成员。必须用 pgrep -g：ps -o pid= -g 只保证列出组长，
 * 「组长已退出但组还活着」的用例全靠这里按 pgid 匹配全部成员。
 */
export function pgrepGroup(pgid: number): string[] {
  if (!Number.isInteger(pgid) || pgid <= 1) return [];
  try {
    const out = execFileSync("pgrep", ["-g", String(pgid)], { encoding: "utf8" });
    return out.split("\n").filter((line) => line.trim() !== "");
  } catch {
    // pgrep 退出码 1 = 没有匹配
    return [];
  }
}

/** 造一份终态字段齐全的 InstanceStateRecord */
export function rec(over: Partial<InstanceStateRecord> = {}): InstanceStateRecord {
  return {
    pid: null,
    pgid: null,
    io: "pty",
    desiredState: "stopped",
    state: "stopped",
    startedAt: null,
    procStartTime: null,
    command: null,
    logPath: null,
    restarts: 0,
    lastExit: null,
    lastError: null,
    ...over,
  };
}

/**
 * 造一个接好真实依赖的 Instance。
 * cwd 默认取仓库根：测试里的 fixture 都是相对路径（def() 默认 cwd 是 /tmp）。
 * prior 只在 recOver 给了才传——它是残留进程组守卫的唯一来源。
 */
export function mk(
  defOver: Partial<CommandDef> = {},
  depsOver: Partial<InstanceDeps> = {},
  recOver?: Partial<InstanceStateRecord>,
): Instance {
  const d = def({ cwd: process.cwd(), ...defOver });
  const prof = d.profiles[0] ?? profile();
  const env = buildArgv(d, prof, {}).env;
  const logPath = join(tmpdir(), `cmddeck-mk-${randomUUID()}.log`);
  const logger = new InstanceLogger({ filePath: logPath });
  const deps: InstanceDeps = { launch, stopGroup, matchesIdentity, processIdentity, checkHealth, groupAlive, now: Date.now, ...depsOver };
  const cfg: InstanceConfig = {
    id: `${d.id}/${prof.id}` as InstanceId,
    def: d,
    profile: prof,
    logger,
    env,
    logPath,
    io: d.io,
    prior: recOver ? rec(recOver) : undefined,
  };
  return new Instance(cfg, deps);
}

/**
 * 起一对真实的 RpcServer / RpcClient，socket 落在临时目录。
 * close() 先关客户端再关服务端：反过来会让客户端 pending 的请求永远等不到响应。
 */
export async function fixture(
  handlers: RpcHandlers,
): Promise<{ srv: RpcServer; sock: string; cli: RpcClient; close: () => Promise<void> }> {
  const sock = join(await mkTmpDir(), "s.sock");
  const srv = new RpcServer(handlers);
  await srv.listen(sock);
  const cli = new RpcClient(sock);
  await cli.connect();
  return {
    srv,
    sock,
    cli,
    close: async () => {
      await cli.close();
      await srv.close();
    },
  };
}

/** 仓库根：helpers.ts 在 test/ 下，supervisor/cli 都以它为 cwd 启动 */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * 起一个真实的 supervisor 子进程。
 * 默认注入 CMDECK_LOG_HOME=${home}/logs：不注入就会落到真实的 ~/Library/Logs/CmdDeck，
 * 而日志用 flags:"a" 追加、轮转走 truncate，跑测试等于往真日志里写。
 */
export function spawnMain(home: string, env: Record<string, string> = {}): ChildProcess {
  return spawn(process.execPath, ["src/supervisor/main.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, CMDECK_HOME: home, CMDECK_LOG_HOME: join(home, "logs"), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** 连到 ${home}/supervisor.sock；连不上直接抛，由调用方轮询 */
export async function connect(home: string): Promise<RpcClient> {
  const cli = new RpcClient(join(home, "supervisor.sock"));
  await cli.connect();
  return cli;
}

/**
 * 起 supervisor 并轮询到 socket 可用（最多 10s）。
 * stop() 先 SIGTERM 等 close，10s 后 SIGKILL 兜底——测试绝不能挂在一个不听话的子进程上。
 */
export async function startSupervisor(
  home: string,
  env: Record<string, string> = {},
): Promise<{ cli: RpcClient; proc: ChildProcess; stop: () => Promise<void> }> {
  const proc = spawnMain(home, env);
  let stderr = "";
  proc.stderr?.on("data", (chunk: string | Buffer) => {
    stderr += chunk.toString();
  });
  let closed = false;
  const exited = new Promise<void>((resolveExited) => {
    proc.on("close", () => {
      closed = true;
      resolveExited();
    });
  });

  const deadline = Date.now() + 10_000;
  let cli: RpcClient | undefined;
  for (;;) {
    try {
      cli = await connect(home);
      break;
    } catch (err) {
      if (closed) throw new Error(`supervisor 提前退出：${stderr || String(err)}`);
      if (Date.now() > deadline) throw new Error(`supervisor 未在 10s 内就绪：${stderr}`);
      await sleep(50);
    }
  }
  const connected = cli;

  const stop = async (): Promise<void> => {
    if (!closed) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // 已经退出
      }
      const timer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // 已经退出
        }
      }, 10_000);
      await exited;
      clearTimeout(timer);
    }
    await connected.close();
  };
  return { cli: connected, proc, stop };
}

/** 前台跑 supervisor，收集 stdout/stderr 并等它退出 */
export async function runSupervisor(
  home: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = spawnMain(home);
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk: string | Buffer) => {
    stdout += chunk.toString();
  });
  proc.stderr?.on("data", (chunk: string | Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number | null>((resolveClose) => {
    proc.on("close", (c) => resolveClose(c));
  });
  return { code, stdout, stderr };
}

/**
 * 假的 RpcClient：request 记录调用并返回固定快照，subscribe 只计数。
 * 用来测 cmddeckctl 的分支，不需要起真实 supervisor。
 */
export function fakeClient(): RpcClient & { calls: Array<[string, unknown]>; subscribeCount(): number } {
  const calls: Array<[string, unknown]> = [];
  let subscribeCalls = 0;
  const snapshot = {
    instances: {
      "sleeper/default": { state: "running", pid: 1, pgid: 1, desiredState: "running" },
    },
  };
  const client = {
    calls,
    subscribeCount: () => subscribeCalls,
    async connect() {
      // 已经连着
    },
    async request(method: string, params?: unknown) {
      calls.push([method, params]);
      return snapshot;
    },
    async subscribe(cb: (seq: number, event: any) => void, sinceSeq?: number) {
      subscribeCalls += 1;
      void cb;
      void sinceSeq;
      return { snapshot, seq: 1 };
    },
    gap: () => 0,
    async close() {
      // 无需清理
    },
  };
  return client as unknown as RpcClient & {
    calls: Array<[string, unknown]>;
    subscribeCount(): number;
  };
}

/**
 * 抓取 fn 执行期间 process.stdout.write 的全部输出。
 * runCli 只往 stdout 写，不自己 exit，所以换掉 write 就够，不需要起子进程。
 */
export async function capture(fn: () => Promise<unknown>): Promise<string> {
  const original = process.stdout.write;
  let out = "";
  const fake = ((chunk: unknown): boolean => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    return true;
  }) as unknown as typeof process.stdout.write;
  process.stdout.write = fake;
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return out;
}
