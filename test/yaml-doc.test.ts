import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Document } from "yaml";
import { loadConfig } from "../src/shared/schema.ts";
import {
  ConflictError,
  loadDoc,
  readDocFile,
  removeCommand,
  removeGroup,
  reorderCommands,
  upsertCommand,
  upsertGroup,
  writeDocFile,
} from "../src/shared/yaml-doc.ts";
import { mkTmpDir } from "./helpers.ts";

/** 带注释、未知字段与两个分组的样本配置：A1 的十条断言都基于它 */
const SAMPLE = `# 内网穿透与本地服务的定义
version: 1

defaults:
  shell: ["/bin/zsh", "-lc"]

groups:
  # 分组注释也要留住
  - id: tunnel
    name: 内网穿透

commands:
  - id: frpc
    name: frpc
    # cmd 只改这一行，注释不能丢
    cmd: ./frpc -c a.toml
    cwd: /tmp
    group: tunnel
    # 未来版本的字段：旧 GUI 不认识但必须原样保留
    futureField:
      nested: true
  - id: nginx
    cmd: nginx -g 'daemon off;'
    cwd: /tmp
    group: tunnel
  - id: redis
    cmd: redis-server
    cwd: /tmp
  - id: worker
    cmd: worker --loop
    cwd: /tmp
`;

/** 把 Document 序列化后再解析回来：断言都基于「真正写出去的东西」 */
function dump(doc: Document.Parsed): any {
  return parseYaml(doc.toString());
}

/** 用样本配置建一个 Document */
function sampleDoc(): Document.Parsed {
  return loadDoc(SAMPLE);
}

test("upsert 后原有注释仍在（顶部、分组、字段前方）", () => {
  const doc = sampleDoc();
  upsertCommand(doc, { id: "frpc", cmd: "./frpc -c b.toml" });
  const text = doc.toString();
  assert.match(text, /# 内网穿透与本地服务的定义/);
  assert.match(text, /# 分组注释也要留住/);
  assert.match(text, /# cmd 只改这一行，注释不能丢/);
  // 值确实变了，不是只把注释留下了
  assert.equal(dump(doc).commands[0].cmd, "./frpc -c b.toml");
});

test("未知字段（含嵌套）原样保留", () => {
  const doc = sampleDoc();
  upsertCommand(doc, { id: "frpc", cmd: "./frpc -c b.toml", name: "frpc2" });
  const frpc = dump(doc).commands[0];
  assert.deepEqual(frpc.futureField, { nested: true });
  assert.equal(frpc.name, "frpc2");
});

test("只写 input 里出现过的键：不写任何默认值", () => {
  const doc = loadDoc("version: 1\n");
  upsertCommand(doc, { id: "fresh", cmd: "echo hi", cwd: "/tmp" });
  const text = doc.toString();
  const fresh = dump(doc).commands[0];
  assert.deepEqual(Object.keys(fresh).sort(), ["cmd", "cwd", "id"]);
  for (const key of ["io", "restart", "health", "maxStartWaitMs", "dependsOn", "env", "profiles"]) {
    assert.equal(text.includes(`${key}:`), false, `不该写默认值 ${key}`);
  }
});

test("新增命令追加到末尾", () => {
  const doc = sampleDoc();
  upsertCommand(doc, { id: "added", cmd: "echo added", cwd: "/tmp" });
  const ids = dump(doc).commands.map((c: any) => c.id);
  assert.deepEqual(ids, ["frpc", "nginx", "redis", "worker", "added"]);
});

test("删除不存在的命令返回 false，删除存在的返回 true 且其余不动", () => {
  const doc = sampleDoc();
  assert.equal(removeCommand(doc, "nope"), false);
  assert.equal(removeCommand(doc, "redis"), true);
  const parsed = dump(doc);
  assert.deepEqual(
    parsed.commands.map((c: any) => c.id),
    ["frpc", "nginx", "worker"],
  );
  // 删完仍然保住注释
  assert.match(doc.toString(), /# 内网穿透与本地服务的定义/);
});

test("reorder 按 ids 重排组内命令，不动别的 group", () => {
  const doc = sampleDoc();
  reorderCommands(doc, "tunnel", ["nginx", "frpc"]);
  const ids = dump(doc).commands.map((c: any) => c.id);
  assert.deepEqual(ids, ["nginx", "frpc", "redis", "worker"]);

  // group = null：只重排没有分组的命令
  reorderCommands(doc, null, ["worker", "redis"]);
  assert.deepEqual(
    dump(doc).commands.map((c: any) => c.id),
    ["nginx", "frpc", "worker", "redis"],
  );
});

test("group 的 upsert 与 delete", () => {
  const doc = sampleDoc();
  upsertGroup(doc, { id: "local", name: "本地服务", order: "parallel" });
  const groups = dump(doc).groups;
  assert.deepEqual(groups[1], { id: "local", name: "本地服务", order: "parallel" });

  // 已有的分组按 key 改写，不追加第二份
  upsertGroup(doc, { id: "tunnel", name: "隧道" });
  assert.equal(dump(doc).groups.length, 2);
  assert.equal(dump(doc).groups[0].name, "隧道");

  assert.equal(removeGroup(doc, "local"), true);
  assert.equal(removeGroup(doc, "nope"), false);
  assert.deepEqual(
    dump(doc).groups.map((g: any) => g.id),
    ["tunnel"],
  );
  assert.match(doc.toString(), /# 分组注释也要留住/);
});

test("新建分组只给 name：id 由程序生成并避开已占用的", () => {
  const doc = sampleDoc();

  // 中文名拿不到 ASCII 片段 → group-N
  upsertGroup(doc, { name: "生产环境" });
  const added = dump(doc).groups.at(-1);
  assert.equal(added.name, "生产环境");
  assert.match(added.id, /^group-\d+$/);

  // ASCII 名称取 slug 当 id
  upsertGroup(doc, { name: "Media Stack" });
  assert.equal(dump(doc).groups.at(-1).id, "media-stack");

  // 同名再建：递增序号，不覆盖上一条
  upsertGroup(doc, { name: "Media Stack" });
  assert.equal(dump(doc).groups.at(-1).id, "media-stack-2");
  assert.equal(dump(doc).groups.filter((g: any) => g.id === "media-stack").length, 1);

  // 命令里引用的 group 也算占用，新分组不能撞上
  assert.ok(dump(doc).commands.some((c: any) => c.group === "tunnel"));
  upsertGroup(doc, { name: "tunnel" });
  assert.equal(dump(doc).groups.at(-1).id, "tunnel-2");
});

test("新建分组没有 name 时直接报错", () => {
  const doc = sampleDoc();
  assert.throws(() => upsertGroup(doc, {}), /name/);
  assert.throws(() => upsertGroup(doc, { name: "   " }), /name/);
});

test("writeDocFile 的 mtime 冲突抛 ConflictError 且不覆盖磁盘", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, SAMPLE, "utf8");
  const snapshot = await readDocFile(path);

  const doc = loadDoc(snapshot.text);
  upsertCommand(doc, { id: "frpc", cmd: "./frpc -c c.toml" });
  await assert.rejects(
    () => writeDocFile(path, doc, snapshot.mtimeMs - 5000),
    (err: unknown) => err instanceof ConflictError && (err as Error).name === "ConflictError",
  );
  // 磁盘上还是老内容
  const after = await readDocFile(path);
  assert.equal(after.text, SAMPLE);
});

test("写盘后文件可被 parseConfig 读回，且返回新的 mtime", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, SAMPLE, "utf8");
  const snapshot = await readDocFile(path);

  const doc = loadDoc(snapshot.text);
  upsertCommand(doc, { id: "full", cmd: "echo full", cwd: "/tmp", io: "pipe" });
  const mtime = await writeDocFile(path, doc, snapshot.mtimeMs);
  assert.equal(mtime, (await readDocFile(path)).mtimeMs);

  const cfg = await loadConfig(path);
  const added = cfg.commands.find((c) => c.id === "full");
  assert.equal(added?.cmd, "echo full");
  assert.equal(added?.io, "pipe");
  // 相对 cwd 按 commands.yaml 所在目录解析
  assert.equal(added?.cwd, "/tmp");
  // 没写的字段继续用默认值
  assert.equal(added?.maxStartWaitMs, 30000);
});

test("原子写：写完不留 .tmp，且顶层 version 缺失时自动补 1", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, "commands:\n  - id: a\n    cmd: echo a\n    cwd: /tmp\n", "utf8");

  const doc = loadDoc((await readDocFile(path)).text);
  await writeDocFile(path, doc);
  assert.equal(existsSync(`${path}.tmp`), false);
  const text = await readDocFile(path);
  assert.match(text.text, /^version: 1/m);
  assert.equal((await loadConfig(path)).commands[0].id, "a");
});
