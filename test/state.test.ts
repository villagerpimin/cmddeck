import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { StateStore } from "../src/supervisor/state.ts";
import { mkTmpDir, rec } from "./helpers.ts";

test("set 后 load 读回，形状为 {version, instances}", async () => {
  const p = join(await mkTmpDir(), "state.json");
  const s = new StateStore(p);
  await s.set("a/default", rec({ pid: 1, pgid: 1, desiredState: "running", state: "running",
    procStartTime: "Mon Jan  1 00:00:00 2001", command: "/bin/zsh -lc sleep 5", logPath: "/tmp/x.log" }));
  const file = await new StateStore(p).load();
  assert.equal(file.version, 1);
  assert.equal(file.instances["a/default"].state, "running");
  assert.equal(file.instances["a/default"].logPath, "/tmp/x.log");
});
test("delete 后不再出现", async () => {
  const p = join(await mkTmpDir(), "state.json");
  const s = new StateStore(p);
  await s.set("a/default", rec()); await s.delete("a/default");
  assert.deepEqual((await new StateStore(p).load()).instances, {});
});
test("文件不存在返回空结构", async () => {
  assert.deepEqual(await new StateStore(join(await mkTmpDir(), "nope.json")).load(),
    { version: 1, instances: {} });
});
test("损坏 JSON 备份为 .corrupt 并返回空结构", async () => {
  const p = join(await mkTmpDir(), "state.json");
  await writeFile(p, "{not json");
  assert.deepEqual(await new StateStore(p).load(), { version: 1, instances: {} });
  assert.equal(existsSync(p + ".corrupt"), true);
});
test("连续写的每个值都能被独立进程读到（无半截文件）", async () => {
  const p = join(await mkTmpDir(), "state.json");
  const s = new StateStore(p);
  for (let i = 0; i < 30; i++) {
    await s.set("x/default", rec({ pid: i }));
    assert.equal((await new StateStore(p).load()).instances["x/default"].pid, i);
  }
});
test("父目录不存在时自动创建", async () => {
  const p = join(await mkTmpDir(), "deep/nested/state.json");
  const s = new StateStore(p);
  await s.set("a/default", rec());
  assert.equal((await new StateStore(p).load()).instances["a/default"].state, "stopped");
});
