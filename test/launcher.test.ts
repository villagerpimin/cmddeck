import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupAlive, matchesIdentity, processIdentity } from "../src/supervisor/identity.ts";
import { launch, killGroup, stopGroup } from "../src/supervisor/launcher.ts";
import type { Launched, LaunchSpec } from "../src/supervisor/launcher.ts";
import { collect, mkTmpDir, spec, waitFor } from "./helpers.ts";

test("pty 输出可达，isatty 为真", async () => {
  const p = launch(spec("test -t 1 && echo tty || echo notty"));
  const out = await collect(p);
  assert.match(out, /tty/);
  assert.doesNotMatch(out, /notty/); // 只跑一次、只断言一次，避免重复 spawn 掩盖问题
});
test("pgid 等于 pid（进程组长）", async () => {
  const p = launch(spec("sleep 60"));
  await waitFor(() => groupAlive(p.pid));
  assert.equal(p.pgid, p.pid);
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime });
});
test("cwd 与 env 生效", async () => {
  const dir = await mkTmpDir();
  const p = launch({ ...spec('pwd; echo "V=$MARK"'), cwd: dir, env: { MARK: "hello" } });
  const out = await collect(p);
  assert.match(out, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(out, /V=hello/);
});
test("killGroup 拒绝非法 pgid（0/1/负数/非整数）", () => {
  for (const bad of [0, 1, -1, -42, 1.5, NaN]) {
    assert.throws(() => killGroup(bad as number, "SIGTERM"), /pgid/);
  }
});
test("stopGroup 身份不符时拒绝发信号", async () => {
  const p = launch(spec("./test/fixtures/trap-loop.sh"));
  await waitFor(() => groupAlive(p.pid));
  await assert.rejects(
    () => stopGroup({ pid: p.pid, pgid: p.pgid, startTime: "Mon Jan  1 00:00:00 2001" }),
    /身份不匹配/,
  );
  assert.equal(groupAlive(p.pgid), true);
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime });
});
test("forker 整组清理，无孤儿", async () => {
  const p = launch(spec("./test/fixtures/forker.sh"));
  await waitFor(() => groupAlive(p.pid));
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime }, 3000);
  assert.equal(groupAlive(p.pgid), false);
});
test("忽略 TERM 的进程被 SIGKILL 收掉", async () => {
  const p = launch(spec("trap '' TERM; while :; do sleep 0.1; done"));
  await waitFor(() => groupAlive(p.pid));
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime }, 300);
  assert.equal(groupAlive(p.pgid), false);
});
test("exit 事件带退出码", async () => {
  const p = launch(spec("exit 3"));
  const e = await new Promise<{ code: number | null }>((r) => p.onExit(r));
  assert.equal(e.code, 3);
});
