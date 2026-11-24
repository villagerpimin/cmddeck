import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InstanceLogger } from "../src/supervisor/logger.ts";
import { mkTmpDir, waitFor } from "./helpers.ts";

test("父目录自动创建，落盘剥离 ANSI，快照保留原始字节", async () => {
  const p = join(await mkTmpDir(), "nested/deep/x.log");
  const lg = new InstanceLogger({ filePath: p, ringLines: 10 });
  lg.append("\x1b[31mred\x1b[0m\n");
  await lg.close();
  assert.equal(await readFile(p, "utf8"), "red\n");
  assert.equal(lg.snapshot(), "\x1b[31mred\x1b[0m\n");
  assert.equal(lg.degraded(), false);
});
test("offset 递增；重开文件不截断历史", async () => {
  const p = join(await mkTmpDir(), "x.log");
  const a = new InstanceLogger({ filePath: p });
  a.append("abc\n");
  await a.close();
  const b = new InstanceLogger({ filePath: p });
  b.append("de\n");
  await b.close();
  assert.equal(await readFile(p, "utf8"), "abc\nde\n");
  assert.equal(b.offset(), 7);
});
test("copytruncate 轮转，不 rename 活文件", async () => {
  const p = join(await mkTmpDir(), "x.log");
  const lg = new InstanceLogger({ filePath: p, maxBytes: 20, maxFiles: 2 });
  lg.append("a".repeat(30) + "\n");
  await lg.flush();
  assert.equal(await lg.rotateIfNeeded(), true);
  lg.append("b\n");
  await lg.flush();
  assert.equal(await readFile(p, "utf8"), "b\n");
  assert.equal(existsSync(p), true);
  assert.equal((await readFile(p + ".1", "utf8")).length, 31);
});
test("未达阈值不轮转", async () => {
  const p = join(await mkTmpDir(), "x.log");
  const lg = new InstanceLogger({ filePath: p, maxBytes: 1000 });
  lg.append("short\n");
  await lg.flush();
  assert.equal(await lg.rotateIfNeeded(), false);
  await lg.close();
});
test("目录不可写时降级为内存缓冲，不抛", async () => {
  const dir = await mkTmpDir();
  chmodSync(dir, 0o500);
  const lg = new InstanceLogger({ filePath: join(dir, "x.log") });
  assert.doesNotThrow(() => lg.append("still here\n"));
  await lg.flush();
  assert.equal(lg.degraded(), true);
  assert.match(lg.snapshot(), /still here/);
  chmodSync(dir, 0o700);
  await lg.close();
});
test("append 累计超 maxBytes 后自动轮转，无需手动调用", async () => {
  const p = join(await mkTmpDir(), "x.log");
  const lg = new InstanceLogger({ filePath: p, maxBytes: 50, maxFiles: 2 });
  for (let i = 0; i < 10; i++) lg.append("x".repeat(10) + "\n");
  await waitFor(() => existsSync(p + ".1"), 3000); // 只靠 append 自己触发
  assert.equal(existsSync(p + ".1"), true);
  await lg.close();
});
test("环形缓冲只保留最近 ringLines 行", async () => {
  const lg = new InstanceLogger({ filePath: join(await mkTmpDir(), "x.log"), ringLines: 3 });
  lg.append("1\n2\n3\n4\n");
  assert.equal(lg.snapshot(), "2\n3\n4\n");
  await lg.close();
});

test("tailer 模式只读，不写文件", async () => {
  const p = join(await mkTmpDir(), "x.log");
  await writeFile(p, "one\n");
  const lg = new InstanceLogger({ filePath: p, mode: "tailer" });
  assert.equal(lg.append("ignored\n"), null);
  assert.equal(await readFile(p, "utf8"), "one\n");
  assert.equal(lg.offset(), 4);
});
test("tailer 模式 offset 跟随文件增长", async () => {
  const p = join(await mkTmpDir(), "x.log");
  await writeFile(p, "abc");
  const lg = new InstanceLogger({ filePath: p, mode: "tailer" });
  assert.equal(lg.offset(), 3);
  await writeFile(p, "abcdef");
  assert.equal(lg.offset(), 6);
});
test("tailer 模式文件不存在时 offset 为 0", async () => {
  const lg = new InstanceLogger({ filePath: join(await mkTmpDir(), "nope.log"), mode: "tailer" });
  assert.equal(lg.offset(), 0);
});
test("tailer 模式不轮转", async () => {
  const p = join(await mkTmpDir(), "x.log");
  await writeFile(p, "x".repeat(100));
  const lg = new InstanceLogger({ filePath: p, mode: "tailer", maxBytes: 10 });
  assert.equal(await lg.rotateIfNeeded(), false);
  assert.equal(existsSync(p + ".1"), false);
});

test("clear()：截断文件并清空环形缓冲，之后还能继续写", async () => {
  const p = join(await mkTmpDir(), "c.log");
  const lg = new InstanceLogger({ filePath: p, ringLines: 10 });
  lg.append("first\n");
  await lg.flush();
  assert.equal(await readFile(p, "utf8"), "first\n");
  assert.match(lg.snapshot(), /first/);

  lg.clear();
  assert.equal(await readFile(p, "utf8"), "");
  // 环形缓冲必须一起清：否则 logs.tail 还能读到「已经删掉」的内容
  assert.equal(lg.snapshot(), "");

  // append 模式下截断后接着写，落在文件头而不是留空洞
  lg.append("second\n");
  await lg.flush();
  assert.equal(await readFile(p, "utf8"), "second\n");
  await lg.close();
});

test("clear() 对不存在的文件不抛（等同于已经是空的）", () => {
  const p = join("/tmp", `cmddeck-none-${Date.now()}.log`);
  const lg = new InstanceLogger({ filePath: p });
  assert.doesNotThrow(() => { lg.clear(); });
  lg.close().catch(() => {});
});
