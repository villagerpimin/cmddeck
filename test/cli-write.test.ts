import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../src/cli/main.ts";
import { capture, fakeClient, mkTmpDir } from "./helpers.ts";

test("add <file> 读 YAML 片段并转发 commands.upsert", async () => {
  const path = join(await mkTmpDir(), "cmd.yaml");
  await writeFile(path, "id: fresh\ncmd: echo fresh\ncwd: /tmp\n", "utf8");
  const fc = fakeClient();
  const out = await capture(() => runCli(["add", path], () => Promise.resolve(fc)));
  assert.deepEqual(fc.calls, [
    ["commands.upsert", { command: { id: "fresh", cmd: "echo fresh", cwd: "/tmp" } }],
  ]);
  assert.match(out, /已保存 fresh/);
});

test("group-start / group-stop 转发到 groups.start / groups.stop", async () => {
  const start = fakeClient();
  await runCli(["group-start", "tunnel"], () => Promise.resolve(start));
  assert.deepEqual(start.calls, [["groups.start", { groupId: "tunnel" }]]);

  const stop = fakeClient();
  await runCli(["group-stop", "tunnel"], () => Promise.resolve(stop));
  assert.deepEqual(stop.calls, [["groups.stop", { groupId: "tunnel" }]]);
});

test("非法输入返回 2：不是映射、缺 id、缺参数", async () => {
  const dir = await mkTmpDir();
  const notMap = join(dir, "scalar.yaml");
  await writeFile(notMap, "just a string\n", "utf8");
  const noId = join(dir, "noid.yaml");
  await writeFile(noId, "cmd: echo hi\ncwd: /tmp\n", "utf8");
  const fc = fakeClient();

  assert.equal(await runCli(["add", notMap], () => Promise.resolve(fc)), 2);
  assert.equal(await runCli(["add", noId], () => Promise.resolve(fc)), 2);
  assert.equal(await runCli(["add"], () => Promise.resolve(fc)), 2);
  assert.equal(await runCli(["group-start"], () => Promise.resolve(fc)), 2);
  // 一次都没有转发出去
  assert.deepEqual(fc.calls, []);
});
