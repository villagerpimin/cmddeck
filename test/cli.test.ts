import test from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../src/cli/main.ts";
import { capture, fakeClient } from "./helpers.ts";

test("list 输出实例与状态", async () => {
  const out = await capture(() => runCli(["list"], () => Promise.resolve(fakeClient())));
  assert.match(out, /sleeper\/default\s+running/);
});
test("start 调用 instances.start", async () => {
  const fc = fakeClient();
  await runCli(["start", "sleeper/default"], () => Promise.resolve(fc));
  assert.deepEqual(fc.calls, [["instances.start", { instanceId: "sleeper/default" }]]);
});
test("stop 带 --force 时传 force: true", async () => {
  const fc = fakeClient();
  await runCli(["stop", "sleeper/default", "--force"], () => Promise.resolve(fc));
  assert.deepEqual(fc.calls, [["instances.stop", { instanceId: "sleeper/default", force: true }]]);
});
test("未知子命令返回 2", async () => {
  assert.equal(await runCli(["wat"]), 2);
});
test("list --json 的形状与 acceptance.sh 的取值一致", async () => {
  const out = await capture(() => runCli(["list", "--json"], () => Promise.resolve(fakeClient())));
  const j = JSON.parse(out);
  assert.equal(j.instances["sleeper/default"].state, "running");
  assert.equal(typeof j.instances["sleeper/default"].pgid, "number");
});
test("restart 调用 instances.restart", async () => {
  const fc = fakeClient();
  await runCli(["restart", "sleeper/default"], () => Promise.resolve(fc));
  assert.deepEqual(fc.calls, [["instances.restart", { instanceId: "sleeper/default" }]]);
});
test("logs 先拉尾部；不带 --follow 时不订阅", async () => {
  const fc = fakeClient();
  await runCli(["logs", "sleeper/default"], () => Promise.resolve(fc));
  assert.deepEqual(fc.calls[0], ["logs.tail", { instanceId: "sleeper/default", offsetBytes: undefined }]);
  assert.equal(fc.subscribeCount(), 0);
});
test("连接失败返回 1", async () => {
  const code = await runCli(["list"], () => Promise.reject(new Error("ENOENT")));
  assert.equal(code, 1);
});
