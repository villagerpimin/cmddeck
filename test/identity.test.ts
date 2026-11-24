import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { groupAlive, matchesIdentity, processIdentity } from "../src/supervisor/identity.ts";
import { waitFor } from "./helpers.ts";

test("自身进程身份完整", () => {
  const id = processIdentity(process.pid)!;
  assert.equal(id.pid, process.pid);
  assert.ok(id.startTime.length > 0);
});
test("不存在的 pid 返回 null", () => {
  assert.equal(processIdentity(999999), null);
});
test("启动时间一致才算同一进程", () => {
  const id = processIdentity(process.pid)!;
  assert.equal(matchesIdentity(process.pid, { startTime: id.startTime }), true);
  assert.equal(matchesIdentity(process.pid, { startTime: "Mon Jan  1 00:00:00 2001" }), false);
});
test("groupAlive 拒绝非法 pgid", () => {
  assert.equal(groupAlive(0), false);
  assert.equal(groupAlive(1), false);
  assert.equal(groupAlive(-5), false);
  assert.equal(groupAlive(NaN), false);
});
test("groupAlive 对真实进程组为真、解散后为假", async () => {
  // 用 detached 起一个确定的进程组长，不要在测试进程自己身上赌 pgid===pid
  const child = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
  try {
    await waitFor(() => groupAlive(child.pid!));
    assert.equal(groupAlive(child.pid!), true);
  } finally {
    try { process.kill(-child.pid!, "SIGKILL"); } catch { /* 已退出 */ }
  }
  await waitFor(() => groupAlive(child.pid!) === false);
  assert.equal(groupAlive(child.pid!), false);
});
