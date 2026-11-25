import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { groupAlive } from "../src/supervisor/identity.ts";
import { killGroup } from "../src/supervisor/launcher.ts";
import { nextBackoff } from "../src/supervisor/instance.ts";
import { mk, mkTmpDir, pgrepGroup, sleep, waitFor } from "./helpers.ts";

test("start 后 resolve 即 running", async () => {
  const inst = mk({ cmd: "sleep 30" });
  const s = await inst.start();
  assert.equal(s.state, "running");
  assert.ok(s.pid);
  assert.equal(s.desiredState, "running");
  await inst.stop();
});
test("并发 start 只 spawn 一次", async () => {
  const inst = mk({ cmd: "sleep 30" });
  const [a, b] = await Promise.all([inst.start(), inst.start()]);
  assert.equal(a.pid, b.pid);
  assert.equal(pgrepGroup(a.pid!).length, 1);
  await inst.stop();
});
test("task：exit 0 后落 stopped，desiredState 归 stopped，不重启", async () => {
  const inst = mk({ cmd: "echo done", kind: "task", restart: { policy: "never" } as any });
  await inst.start();
  await waitFor(() => inst.state().state === "stopped");
  assert.equal(inst.record().lastExit?.code, 0);
  assert.equal(inst.state().desiredState, "stopped");
  await sleep(200);
  assert.equal(inst.restarts(), 0);
});
test("on-failure：非零退出后按退避重启", async () => {
  const mark = join(await mkTmpDir(), "mark");
  const inst = mk({
    cmd: "./test/fixtures/crash-once.sh",
    env: { CMDECK_TEST_CRASH_ONCE: mark },
    restart: { policy: "on-failure", maxRestarts: 3, backoff: { initialMs: 10, maxMs: 50 }, resetAfterMs: 1000 } as any,
  });
  await inst.start();
  await waitFor(() => inst.restarts() >= 1, 3000);
  await inst.stop();
});
test("用户 stop 不被 always 复活，且先停进程再写 desiredState", async () => {
  const inst = mk({ cmd: "sleep 30", restart: { policy: "always" } as any });
  await inst.start();
  const pgid = inst.record().pgid!;
  await inst.stop();
  await sleep(200);
  assert.equal(inst.state().state, "stopped");
  assert.equal(inst.state().desiredState, "stopped");
  assert.equal(groupAlive(pgid), false);
});
test("stop 失败时 desiredState 保持 running 并记录 lastError", async () => {
  const inst = mk({ cmd: "sleep 30" }, { stopGroup: async () => { throw new Error("身份不匹配"); } });
  await inst.start();
  await assert.rejects(() => inst.stop());
  assert.equal(inst.state().desiredState, "running");
  assert.match(inst.record().lastError ?? "", /身份不匹配/);
  killGroup(inst.record().pgid!, "SIGKILL");
  // 进程被杀后会走重启策略，取消定时器避免遗留进程
  await waitFor(() => inst.state().state === "crashed", 3000);
  await inst.killForShutdown();
});
test("killForShutdown 停进程但不改 desiredState", async () => {
  const inst = mk({ cmd: "sleep 30", restart: { policy: "always" } as any });
  await inst.start();
  const pgid = inst.record().pgid!;
  await inst.killForShutdown();
  assert.equal(inst.state().state, "stopped");
  assert.equal(inst.state().desiredState, "running"); // 意图保留，供 M1b 恢复
  assert.equal(groupAlive(pgid), false);
});
test("maxRestarts 用尽进入 failed", async () => {
  // 用 `exit 1` 而不是 crash-once：这个测试需要每次启动都失败，才可能耗尽上限
  const inst = mk({
    cmd: "exit 1",
    restart: { policy: "always", maxRestarts: 2, backoff: { initialMs: 5, maxMs: 10 }, resetAfterMs: 1000 } as any,
  });
  await inst.start();
  await waitFor(() => inst.state().state === "failed", 5000);
  assert.equal(inst.restarts(), 2);
  assert.equal(inst.record().lastExit?.code, 1);
});
test("start 前发现残留进程组时拒绝启动（走 prior 公开入口）", async () => {
  const inst = mk({ cmd: "sleep 30" });
  await inst.start();
  const prior = inst.record();
  const fresh = mk({ cmd: "sleep 30" }, {}, {
    pid: prior.pid,
    pgid: prior.pgid,
    procStartTime: prior.procStartTime,
    desiredState: "running",
    state: "crashed",
  });
  await assert.rejects(() => fresh.start(), /残留进程组/);
  await inst.stop();
});
test("未启动的实例 stop / killForShutdown 不抛", async () => {
  const inst = mk({ cmd: "sleep 30" });
  await assert.doesNotReject(() => inst.stop());
  await assert.doesNotReject(() => inst.killForShutdown());
  assert.equal(inst.state().state, "stopped");
  assert.equal(inst.record().pid, null);
});
test("继承来的残留记录：killForShutdown 不杀那组进程", async () => {
  const inst = mk({ cmd: "sleep 30" });
  await inst.start();
  const prior = inst.record();
  const inherited = mk({ cmd: "sleep 30" }, {}, {
    pid: prior.pid,
    pgid: prior.pgid,
    procStartTime: prior.procStartTime,
    desiredState: "running",
    state: "crashed",
  });
  await inherited.killForShutdown(); // owned === false → 必须 no-op
  assert.equal(groupAlive(prior.pgid!), true); // 那组进程还在，没被误杀
  assert.equal(inherited.state().desiredState, "running");
  await inst.stop();
});
test("crashed 实例可以 stop 成功（进程已死时不需要身份校验）", async () => {
  const inst = mk({ cmd: "sleep 30", restart: { policy: "never" } as any });
  await inst.start();
  const pgid = inst.record().pgid!;
  killGroup(pgid, "SIGKILL"); // 进程被杀，进入 crashed
  await waitFor(() => inst.state().state === "crashed", 3000);
  await assert.doesNotReject(() => inst.stop()); // 不能因为进程死了就停不下来
  assert.equal(inst.state().state, "stopped");
  assert.equal(inst.state().desiredState, "stopped");
  assert.equal(inst.record().pid, null);
});
test("backoff 中 stop：定时器被取消，不再被拉回来", async () => {
  const inst = mk({
    cmd: "exit 1",
    restart: { policy: "always", maxRestarts: 100, backoff: { initialMs: 300, maxMs: 300 }, resetAfterMs: 10_000 } as any,
  });
  await inst.start(); // 首跑 crash，进入 backoff
  await waitFor(() => inst.state().state === "crashed", 3000);
  await inst.stop(); // 在定时器到点之前取消
  const before = inst.restarts();
  await sleep(600); // 越过 backoff 窗口
  assert.equal(inst.state().state, "stopped");
  assert.equal(inst.state().desiredState, "stopped");
  assert.equal(inst.restarts(), before); // 没有被定时器重新拉起
});
test("clearResidual 只清追踪，不碰进程", async () => {
  const inst = mk({ cmd: "sleep 30" });
  await inst.start();
  const pgid = inst.record().pgid!;
  inst.clearResidual();
  assert.equal(inst.record().pid, null);
  assert.equal(inst.record().pgid, null);
  assert.equal(inst.state().state, "stopped");
  assert.equal(groupAlive(pgid), true); // 进程还在，只是不再被追踪
  killGroup(pgid, "SIGKILL");
  // 进程被杀后会走重启策略，取消定时器避免遗留进程
  await waitFor(() => inst.state().state === "crashed", 3000);
  await inst.killForShutdown();
});
test("owned=false 的活组：stop 不发一个信号，只清追踪", async () => {
  const inst = mk({ cmd: "sleep 30" });
  await inst.start();
  const prior = inst.record();
  const inherited = mk({ cmd: "sleep 30" }, {}, {
    pid: prior.pid,
    pgid: prior.pgid,
    procStartTime: prior.procStartTime,
    desiredState: "running",
    state: "crashed",
  });
  await inherited.stop(); // 不归自己管 → 绝不能杀
  assert.equal(groupAlive(prior.pgid!), true); // 那组进程还活着
  assert.equal(inherited.record().pid, null); // 只清了追踪
  assert.match(inherited.record().lastError ?? "", /无法确认.*归属/);
  await inst.stop();
});
test("stop 之后再 start，崩溃仍走重启策略（stopping 必须复位）", async () => {
  const inst = mk({
    cmd: "sleep 30",
    restart: { policy: "always", maxRestarts: 2, backoff: { initialMs: 10, maxMs: 20 }, resetAfterMs: 1000 } as any,
  });
  await inst.start();
  await inst.stop(); // 置 stopping = true
  await inst.start(); // 不退位的话，下面这次崩溃会被吞成 stopped
  const pgid = inst.record().pgid!;
  killGroup(pgid, "SIGKILL"); // 外部杀掉进程，模拟崩溃
  await waitFor(() => inst.restarts() >= 1, 3000);
  await inst.stop();
});
test("nextBackoff 指数增长并封顶", () => {
  assert.equal(nextBackoff(0, 100, 1000), 100);
  assert.equal(nextBackoff(3, 100, 1000), 800);
  assert.equal(nextBackoff(9, 100, 1000), 1000);
});

test("processIdentity 抛错时 procStartTime 退化为 null，不阻塞 spawn", async () => {
  const inst = mk({ cmd: "sleep 30" }, {
    processIdentity: () => { throw new Error("ps 不可用"); },
  });
  const s = await inst.start();
  assert.equal(s.state, "running");
  assert.equal(inst.record().procStartTime, null); // 读不到就是 null，不是崩
  await inst.stop();
});
test("processIdentity 可注入（拿到的是注入值）", async () => {
  const inst = mk({ cmd: "sleep 30" }, {
    processIdentity: (pid) => ({ pid, startTime: "INJECTED" }),
  });
  await inst.start();
  assert.equal(inst.record().procStartTime, "INJECTED");
  await inst.stop();
});

test("健康检查连续失败进入 unhealthy，恢复后回 running", async () => {
  let healthy = false;
  const inst = mk(
    { cmd: "sleep 30", health: { type: "process", intervalMs: 20, timeoutMs: 50, failures: 2 } as any },
    { checkHealth: async () => (healthy ? { healthy: true } : { healthy: false, detail: "进程没了" }) },
  );
  await inst.start();
  await waitFor(() => inst.state().state === "unhealthy", 5000, "连续失败要进 unhealthy");
  assert.match(inst.record().lastError ?? "", /进程没了/);
  healthy = true;
  await waitFor(() => inst.state().state === "running", 5000, "恢复后要回 running");
  await inst.stop();
});

test("unhealthy 只标注，不触发重启（restarts 不增长）", async () => {
  const inst = mk(
    {
      cmd: "sleep 30",
      restart: { policy: "always", maxRestarts: 5, backoff: { initialMs: 10, maxMs: 20 }, resetAfterMs: 60_000 } as any,
      health: { type: "process", intervalMs: 10, timeoutMs: 50, failures: 1 } as any,
    },
    { checkHealth: async () => ({ healthy: false, detail: "端口不通" }) },
  );
  await inst.start();
  await waitFor(() => inst.state().state === "unhealthy", 5000);
  const pgid = inst.record().pgid;
  await sleep(300);
  assert.equal(inst.restarts(), 0);            // 一次都不许重启
  assert.equal(inst.state().state, "unhealthy");
  assert.equal(inst.record().pgid, pgid);      // 进程没换
  await inst.stop();
});

test("unhealthy 时再 start 不会起第二个进程", async () => {
  const inst = mk(
    { cmd: "sleep 30", health: { type: "process", intervalMs: 10, timeoutMs: 50, failures: 1 } as any },
    { checkHealth: async () => ({ healthy: false, detail: "端口不通" }) },
  );
  const first = await inst.start();
  await waitFor(() => inst.state().state === "unhealthy", 5000);

  // 进程还活着，start 必须走幂等分支，而不是再 spawn 一个
  const again = await inst.start();
  assert.equal(again.state, "unhealthy");
  assert.equal(again.pid, first.pid);
  assert.equal(pgrepGroup(first.pid!).length, 1);
  await inst.stop();
});

test("stop 之后健康检查定时器停止（不再调用 checkHealth）", async () => {
  let calls = 0;
  const inst = mk(
    { cmd: "sleep 30", health: { type: "process", intervalMs: 10, timeoutMs: 50, failures: 1 } as any },
    { checkHealth: async () => { calls += 1; return { healthy: true }; } },
  );
  await inst.start();
  await waitFor(() => calls > 0, 5000, "定时器要真的跑起来");
  await inst.stop();
  const after = calls;
  await sleep(200);                            // 越过好几个检查周期
  assert.equal(calls, after);
});
