import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml, stringify } from "yaml";
import { parseAliases } from "../shared/importAliases.ts";
import { dataHome } from "../shared/home.ts";
import { RpcClient } from "../supervisor/ipc.ts";
import { install, plistPath, uninstall } from "../supervisor/launchd.ts";

/** list 表格里用到的实例字段：只读展示需要的部分，权威状态在 supervisor */
interface StatusLike {
  state?: string;
  pid?: number | null;
  pgid?: number | null;
  desiredState?: string;
}

const USAGE = `用法：cmddeckctl <子命令> [参数]

  list [--json]                  列出所有实例与状态
  start <instanceId>             启动实例（<commandId>/<profileId>）
  stop <instanceId> [--force]    停止实例；--force 跳过宽限期
  restart <instanceId>           重启实例
  logs <instanceId> [--follow]   打印日志尾部；--follow 持续输出新日志
  install [--dry-run]            注册到 launchd（登录后自动运行）；--dry-run 只打印 plist
  uninstall                      从 launchd 移除
  add <file.yaml|->              把命令片段（YAML/JSON）写入 commands.upsert；- 表示读 stdin
  group-start <groupId>          按分组顺序启动整组（dependsOn 会先等依赖进入 running）
  group-stop <groupId>           按依赖逆序停止整组
  import-aliases [--write]       从 ~/.zshrc 生成命令草稿；--write 直接写入
`;

/** 全部子命令：白名单集中在这里，新增子命令只改这一处 */
const WRITE_COMMANDS = [
  "list",
  "start",
  "stop",
  "restart",
  "logs",
  "install",
  "uninstall",
  "add",
  "group-start",
  "group-stop",
  "import-aliases",
];

function stdout(text: string): void {
  process.stdout.write(text);
}

function stderr(text: string): void {
  process.stderr.write(text);
}

/** 把实例表排成定宽表格：instanceId / state / pid / desired */
function formatTable(instances: Record<string, StatusLike>): string {
  const header = ["instanceId", "state", "pid", "desired"];
  const rows = Object.entries(instances).map(([id, st]) => [
    id,
    String(st.state ?? "-"),
    st.pid === null || st.pid === undefined ? "-" : String(st.pid),
    String(st.desiredState ?? "-"),
  ]);
  const widths = header.map((cell, i) => Math.max(cell.length, ...rows.map((row) => row[i].length)));
  const line = (cells: string[]): string => `${cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd()}\n`;
  return [line(header), ...rows.map(line)].join("");
}

/** list：--json 直接输出 instances.list 的完整结果（不包外层键，验收脚本依赖这个形状） */
async function printList(cli: RpcClient, asJson: boolean): Promise<number> {
  const result = await cli.request<{ instances?: Record<string, StatusLike> }>("instances.list");
  if (asJson) {
    stdout(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  stdout(formatTable(result?.instances ?? {}));
  return 0;
}

/**
 * logs：先拉尾部并原样写到 stdout（不解码成 {offset,data} 结构）；
 * --follow 时再订阅 log 事件持续输出。
 */
async function printLogs(cli: RpcClient, instanceId: string, follow: boolean): Promise<number> {
  const tail = await cli.request<{ offset: number; data: string }>("logs.tail", {
    instanceId,
    offsetBytes: undefined,
  });
  stdout(Buffer.from(tail?.data ?? "", "base64").toString("utf8"));
  if (!follow) return 0;
  await cli.subscribe((_, event) => {
    if (event?.type === "log" && event.instanceId === instanceId) {
      stdout(Buffer.from(String(event.data ?? ""), "base64").toString("utf8"));
    }
  });
  // 一直跟到 Ctrl-C；不自己 exit，退出码交给入口守卫
  await new Promise<void>((resolveStop) => {
    process.once("SIGINT", () => resolveStop());
  });
  return 0;
}

/**
 * install：写 launchd plist。
 * --dry-run 只把将要写入的内容打出来（验收脚本靠它验渲染，不真注册）。
 */
async function printInstall(dryRun: boolean): Promise<number> {
  const r = await install({ dryRun });
  if (dryRun) {
    stdout(`# --dry-run：未写入 ${plistPath()}\n${r.plist}`);
    return 0;
  }
  stdout(`已注册（${plistPath()}）：登录后自动运行\n`);
  return 0;
}

/** uninstall：删掉 plist；不存在也当成功 */
async function printUninstall(): Promise<number> {
  const target = plistPath();
  await uninstall();
  stdout(`已移除（${target}）\n`);
  return 0;
}

/** 判断是不是普通映射：片段必须是映射，标量/数组一律算非法输入 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读命令片段：文件路径或 `-`（stdin），YAML/JSON 都收。
 * 允许两种形状：裸命令映射，或 `{ command: {...} }`（方便直接粘实验数据）。
 */
async function readCommandFragment(source: string): Promise<Record<string, unknown>> {
  const text = source === "-" ? readFileSync(0, "utf8") : await readFile(source, "utf8");
  const raw: unknown = parseYaml(text);
  const candidate = isRecord(raw) && isRecord(raw.command) ? raw.command : raw;
  if (!isRecord(candidate)) throw new Error("片段必须是一个命令映射");
  if (typeof candidate.id !== "string" || candidate.id === "") throw new Error("片段里缺少 id");
  return candidate;
}

/** add：片段已校验过，这里只负责转发与回报 */
async function printAdd(cli: RpcClient, fragment: Record<string, unknown>): Promise<number> {
  await cli.request("commands.upsert", { command: fragment });
  stdout(`已保存 ${String(fragment.id)}\n`);
  return 0;
}

/** group-start：有失败条目就以 1 退出，逐条打到 stderr（UI 之外也要能看见为什么失败） */
async function printGroupStart(cli: RpcClient, groupId: string): Promise<number> {
  const result = await cli.request<{
    started?: string[];
    failed?: Array<{ id: string; error: string }>;
  }>("groups.start", { groupId });
  for (const id of result?.started ?? []) stdout(`已启动 ${id}\n`);
  const failed = result?.failed ?? [];
  for (const item of failed) stderr(`启动失败 ${item.id}：${item.error}\n`);
  return failed.length > 0 ? 1 : 0;
}

/** group-stop：整组按依赖逆序停 */
async function printGroupStop(cli: RpcClient, groupId: string): Promise<number> {
  await cli.request("groups.stop", { groupId });
  stdout(`已停止分组 ${groupId}\n`);
  return 0;
}

/**
 * 从 ~/.zshrc 抓 alias 生成命令草稿。
 * 默认只打印 YAML 片段（dry run），`--write` 才逐条写进 commands.yaml。
 * 每条写入前重新取 mtime：自己写的会推进 mtime，用旧值会自己撞自己的冲突检测。
 */
async function printImportAliases(cli: RpcClient, write: boolean): Promise<number> {
  const rcPath = join(homedir(), ".zshrc");
  let text: string;
  try {
    text = await readFile(rcPath, "utf8");
  } catch {
    stderr(`读不到 ${rcPath}\n`);
    return 1;
  }

  const drafts = parseAliases(text);
  if (drafts.length === 0) {
    stdout(`没有可导入的 alias（${rcPath}）\n`);
    return 0;
  }

  // cwd 统一落到家目录：alias 多半是全局命令，写死某个项目目录反而会让它跑错地方
  const cwd = homedir();
  const fragments = drafts.map((d) => ({ id: d.id, name: d.name, cmd: d.cmd, cwd }));

  if (!write) {
    stdout(stringify({ commands: fragments }));
    stdout(`\n共 ${drafts.length} 条草稿。加 --write 写入 commands.yaml。\n`);
    return 0;
  }

  let saved = 0;
  for (const fragment of fragments) {
    const list = await cli.request<{ mtime: number }>("commands.list");
    await cli.request("commands.upsert", { command: fragment, expectedMtime: list.mtime });
    saved += 1;
  }
  stdout(`已导入 ${saved} 条命令（来源 ${rcPath}）\n`);
  return 0;
}

/**
 * cmddeckctl 入口。纯函数：只返回退出码，不调用 process.exit，方便测试直接调用。
 *
 * connectFn 可注入（测试用）；默认连 <dataHome>/supervisor.sock。
 */
export async function runCli(
  argv: string[],
  connectFn?: () => Promise<RpcClient>,
): Promise<number> {
  const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
  const args = argv.filter((arg) => !arg.startsWith("--"));
  const command = args[0];
  const instanceId = args[1];

  if (command === undefined) {
    stdout(USAGE);
    return 2;
  }
  if (!WRITE_COMMANDS.includes(command)) {
    stderr(`未知子命令：${command}\n`);
    stdout(USAGE);
    return 2;
  }

  // install / uninstall 只碰本地 plist，不连 supervisor（supervisor 没在跑时也要能注册）
  if (command === "install" || command === "uninstall") {
    try {
      if (command === "install") {
        return await printInstall(flags.has("--dry-run"));
      }
      return await printUninstall();
    } catch (err) {
      stderr(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  // 这几个子命令不需要实例参数
  if (!["list", "import-aliases"].includes(command) && instanceId === undefined) {
    stderr(`缺少参数（instanceId / groupId / 文件名）\n`);
    stdout(USAGE);
    return 2;
  }

  // add 的片段先读出来校验：片段本身不合法就不必去打扰 supervisor
  let fragment: Record<string, unknown> | undefined;
  if (command === "add") {
    try {
      fragment = await readCommandFragment(instanceId as string);
    } catch (err) {
      stderr(`片段无效：${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
  }

  const sockPath = join(dataHome(), "supervisor.sock");
  const connect =
    connectFn ??
    (async (): Promise<RpcClient> => {
      const client = new RpcClient(sockPath);
      await client.connect();
      return client;
    });

  let cli: RpcClient;
  try {
    cli = await connect();
  } catch {
    stderr(`supervisor 未运行（${sockPath}）\n`);
    return 1;
  }

  try {
    switch (command) {
      case "list":
        return await printList(cli, flags.has("--json"));
      case "start":
        await cli.request("instances.start", { instanceId });
        return 0;
      case "stop":
        await cli.request(
          "instances.stop",
          flags.has("--force") ? { instanceId, force: true } : { instanceId },
        );
        return 0;
      case "restart":
        await cli.request("instances.restart", { instanceId });
        return 0;
      case "logs":
        return await printLogs(cli, instanceId as string, flags.has("--follow"));
      case "add":
        return await printAdd(cli, fragment as Record<string, unknown>);
      case "group-start":
        return await printGroupStart(cli, instanceId as string);
      case "group-stop":
        return await printGroupStop(cli, instanceId as string);
      case "import-aliases":
        return await printImportAliases(cli, flags.has("--write"));
      default:
        // 上面的白名单已经挡过，这里不可达
        stderr(`未知子命令：${command}\n`);
        return 2;
    }
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  } finally {
    await cli.close().catch(() => {
      // 关闭失败不影响退出码
    });
  }
}

// 入口守卫：被 import 时（测试）绝不执行，否则 argv 为空会把 exitCode 写成 2 并污染 capture()
if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
