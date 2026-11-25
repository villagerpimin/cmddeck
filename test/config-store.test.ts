import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError, parseConfig } from "../src/shared/schema.ts";
import { ConfigStore, ConflictError } from "../src/supervisor/config-store.ts";
import type { ConfigStoreOptions } from "../src/supervisor/config-store.ts";
import type { Config } from "../src/shared/types.ts";
import { mkTmpDir, sleep, waitFor } from "./helpers.ts";

/** 带注释的两条命令、同一分组：保注释与 reorder 都要用 */
const BASE = `# 顶部注释：手改友好
version: 1

groups:
  - id: tunnel
    name: 内网穿透

commands:
  - id: a
    cmd: echo a
    cwd: /tmp
    group: tunnel
  - id: b
    cmd: echo b
    cwd: /tmp
    group: tunnel
`;

/** 在末尾追加一条命令的文本（YAML 片段，保持 commands 数组的缩进） */
function withExtra(id: string): string {
  return `${BASE}  - id: ${id}\n    cmd: echo ${id}\n    cwd: /tmp\n`;
}

/** 建临时 home + 写入 BASE + 建好 store 并完成初次加载 */
async function setup(
  over: Partial<ConfigStoreOptions> = {},
): Promise<{ dir: string; path: string; store: ConfigStore }> {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, BASE, "utf8");
  const store = new ConfigStore({ configPath: path, watch: false, ...over });
  await store.load();
  return { dir, path, store };
}

test("初次加载：配置可用、mtime 与磁盘一致", async () => {
  const { dir, path, store } = await setup();
  const config = store.current();
  assert.equal(config.version, 1);
  assert.equal(config.baseDir, dir);
  assert.deepEqual(
    config.commands.map((c) => c.id),
    ["a", "b"],
  );
  assert.equal(store.mtime(), (await stat(path)).mtimeMs);
  store.close();
});

test("upsert 之后 current() 含新命令，磁盘上文件仍保注释", async () => {
  const { path, store } = await setup();
  const config = await store.upsert({ id: "c", cmd: "echo c", cwd: "/tmp" });
  assert.deepEqual(
    config.commands.map((c) => c.id),
    ["a", "b", "c"],
  );
  assert.equal(store.current().commands.length, 3);
  assert.match(await readFile(path, "utf8"), /# 顶部注释：手改友好/);
  store.close();
});

test("写坏配置（缺 cwd）回滚：抛 ConfigError 且磁盘内容与写前完全一致", async () => {
  const { path, store } = await setup();
  await assert.rejects(
    () => store.upsert({ id: "bad", cmd: "echo bad" }),
    (err: unknown) => err instanceof ConfigError && /cwd/.test((err as Error).message),
  );
  assert.equal(await readFile(path, "utf8"), BASE);
  // 内存里的配置也没被坏数据污染
  assert.equal(store.current().commands.length, 2);
  store.close();
});

test("外部改动触发 onReload", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, BASE, "utf8");
  const reloaded: Config[] = [];
  const store = new ConfigStore({
    configPath: path,
    watch: true,
    debounceMs: 20,
    onReload: (c) => reloaded.push(c),
  });
  await store.load();
  // fs.watch 的注册要一两个 tick 才生效：测试里等一下，别把「注册前的写」当成外部改动
  await sleep(50);
  await writeFile(path, withExtra("ext"), "utf8");
  await waitFor(() => reloaded.length > 0, 3000, "外部改动触发 onReload");
  assert.equal(store.current().commands.length, 3);
  assert.equal(reloaded.at(-1)?.commands.length, 3);
  store.close();
});

test("语法错误时保留旧配置、onError 收到、磁盘不被覆盖", async () => {
  const errors: Error[] = [];
  const { path, store } = await setup({ onError: (e) => errors.push(e) });
  const broken = "version: 1\ncommands: [oops\n";
  await writeFile(path, broken, "utf8");
  const kept = await store.reload();
  assert.equal(kept.commands.length, 2, "旧配置必须保留");
  assert.equal(errors.length, 1);
  assert.ok(errors[0] instanceof ConfigError);
  // 坏文件是用户手改出来的，绝不替他覆盖
  assert.equal(await readFile(path, "utf8"), broken);
  store.close();
});

test("mtime 冲突：抛 ConflictError 且不改盘", async () => {
  const { path, store } = await setup();
  const before = store.mtime();
  await assert.rejects(
    () => store.remove("a", before - 60_000),
    (err: unknown) => err instanceof ConflictError,
  );
  assert.equal(store.current().commands.length, 2);
  assert.equal(await readFile(path, "utf8"), BASE);
  store.close();
});

test("reorder 之后 current() 与磁盘的顺序都变了", async () => {
  const { path, store } = await setup();
  const config = await store.reorder("tunnel", ["b", "a"]);
  assert.deepEqual(
    config.commands.map((c) => c.id),
    ["b", "a"],
  );
  assert.match(await readFile(path, "utf8"), /- id: b[\s\S]*- id: a/);
  store.close();
});

test("close 之后外部改动不再触发 onReload", async () => {
  let count = 0;
  const { path, store } = await setup({ watch: true, debounceMs: 20, onReload: () => (count += 1) });
  await sleep(50);
  await writeFile(path, withExtra("first"), "utf8");
  await waitFor(() => count > 0, 3000, "外部改动触发一次 onReload");
  store.close();
  const seen = count;
  await writeFile(path, withExtra("second"), "utf8");
  await sleep(150);
  assert.equal(count, seen);
});

// ===== 首次加载失败时的兜底（GUI 场景：配置坏了也别让进程退出，否则界面没地方修）=====

/** 造一个合法的空配置当兜底 */
function emptyConfig(baseDir: string): Config {
  return parseConfig({ version: 1 }, baseDir);
}

test("首次 load 遇到坏 YAML：有 initialConfig 就回退到它并回报错误，不抛", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, "version: 1\ncommands:\n  - id: x\n    cmd: [unclosed\n", "utf8");

  const errors: string[] = [];
  const store = new ConfigStore({
    configPath: path,
    watch: false,
    initialConfig: emptyConfig(dir),
    onError: (err) => errors.push(err.message),
  });

  const config = await store.load();
  assert.deepEqual(config.commands, []);
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? "", /YAML 解析失败/);
  store.close();
});

test("首次 load 遇到坏 YAML：没有 initialConfig 时照旧抛（启动期硬失败的老行为不变）", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, "version: 1\ncommands:\n  - id: x\n    cmd: [unclosed\n", "utf8");

  const store = new ConfigStore({ configPath: path, watch: false });
  await assert.rejects(() => store.load(), (err: unknown) => err instanceof ConfigError);
  store.close();
});

test("坏配置：修好文件后 reload() 能恢复（watcher 走的也是这条路径）", async () => {
  const dir = await mkTmpDir();
  const path = join(dir, "commands.yaml");
  await writeFile(path, "version: 1\ncommands:\n  - id: x\n    cmd: [unclosed\n", "utf8");

  const store = new ConfigStore({
    configPath: path,
    watch: false,
    initialConfig: emptyConfig(dir),
  });
  // close 放 finally：万一断言失败也别把资源留着
  try {
    const first = await store.load();
    assert.deepEqual(first.commands, []);

    await writeFile(path, BASE, "utf8");
    // watcher 只是在文件的 mtime 变化时调 reload()；这里直接调它，验证的是恢复逻辑本身
    const next = await store.reload();
    assert.deepEqual(next.commands.map((c) => c.id), ["a", "b"]);
  } finally {
    store.close();
  }
});

test("upsertGroup 只给 name：id 由程序生成，重新加载后仍在", async () => {
  const { path, store } = await setup();
  const config = await store.upsertGroup({ name: "生产环境" });
  const added = config.groups.find((g) => g.name === "生产环境");
  assert.notEqual(added, undefined);
  assert.match(added!.id, /^group-\d+$/);

  // 另起一个 store 读同一份文件：id 必须已经落盘，且能通过 schema 校验
  const reloaded = new ConfigStore({ configPath: path, watch: false });
  try {
    const again = await reloaded.load();
    assert.ok(again.groups.some((g) => g.id === added!.id && g.name === "生产环境"));
  } finally {
    reloaded.close();
    store.close();
  }
});
