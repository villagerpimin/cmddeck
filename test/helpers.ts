import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/shared/schema.ts";
import type { CommandDef, ProfileDef } from "../src/shared/types.ts";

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
