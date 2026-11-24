import { join } from "node:path";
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
`;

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
  if (!["list", "start", "stop", "restart", "logs", "install", "uninstall"].includes(command)) {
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

  if (command !== "list" && instanceId === undefined) {
    stderr(`缺少 instanceId\n`);
    stdout(USAGE);
    return 2;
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
