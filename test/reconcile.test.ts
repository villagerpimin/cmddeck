import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { buildArgv } from "../src/shared/template.ts";
import type { CommandDef, InstanceId } from "../src/shared/types.ts";
import { groupAlive, matchesIdentity } from "../src/supervisor/identity.ts";
import { Instance } from "../src/supervisor/instance.ts";
import type { InstanceConfig, InstanceDeps } from "../src/supervisor/instance.ts";
import { killGroup, launch, stopGroup } from "../src/supervisor/launcher.ts";
import type { Launched, LaunchSpec } from "../src/supervisor/launcher.ts";
import { InstanceLogger } from "../src/supervisor/logger.ts";
import { logFdMatches, reconcile } from "../src/supervisor/reconcile.ts";
import type { ReconcileDeps } from "../src/supervisor/reconcile.ts";
import { def, mk, mkTmpDir, profile, rec, waitFor } from "./helpers.ts";

const X = "x/default" as InstanceId;

/** 一次调用记录：单测靠它断言「先 kill、组消失、再 start」的顺序 */
type Event = string;

/** 只造 pid 与 pgid 的假 Launched：绝不碰真实进程 */
function fakeLaunched(pid: number): Launched {
  return {
    pid,
    pgid: pid,
    onData() {
      // 无输出
    },
    onExit() {
      // 永不退出：状态机停在 starting，测试不需要终态
    },
    write() {
      // 无输入
    },
    resize() {
      // 无窗口
    },
    kill() {
      // 由 deps.killGroup 负责
    },
  };
}

/**
 * 造一个真实 Instance，但 launch 全部换成假实现。
 * kind=task 让 start() 不等 1.5 s 判活，单测才跑得快。
 */
function fakeInstance(
  events: Event[],
  defOver: Partial<CommandDef> = {},
  depsOver: Partial<InstanceDeps> = {},
): Instance {
  let nextPid = 900_000;
  const d = def({ cwd: process.cwd(), kind: "task", ...defOver });
  const prof = d.profiles[0] ?? profile();
  const logPath = `/tmp/cmddeck-reconcile-${nextPid}.log`;
  const cfg: InstanceConfig = {
    id: `${d.id}/${prof.id}` as InstanceId,
    def: d,
    profile: prof,
    logger: new InstanceLogger({ filePath: logPath }),
    env: buildArgv(d, prof, {}).env,
    logPath,
    io: d.io,
  };
  const deps: InstanceDeps = {
    launch: (spec: LaunchSpec) => {
      events.push("start");
      nextPid += 1;
      return fakeLaunched(nextPid);
    },
    stopGroup,
    matchesIdentity: () => true,
    processIdentity: () => null,
    checkHealth: async () => ({ healthy: true }),
    groupAlive: () => false,
    now: Date.now,
    ...depsOver,
  };
  return new Instance(cfg, deps);
}

/** 假 deps：所有信号与判活都在 events 里留痕；groupAlive 由调用方给出 */
function fakeDeps(
  events: Event[],
  over: Partial<ReconcileDeps> = {},
  aliveOf: (pgid: number) => boolean = () => false,
): ReconcileDeps {
  return {
    matchesIdentity: () => true,
    logFdMatches: () => true,
    stopGroup: async (t, graceMs) => {
      events.push(`stopGroup:${t.pgid}:${graceMs ?? 0}`);
    },
    killGroup: (pgid, signal) => {
      events.push(`kill:${pgid}:${signal}`);
    },
    groupAlive: (pgid) => {
      events.push(`alive:${pgid}`);
      return aliveOf(pgid);
    },
    sleep: async () => {
      // 瞬时返回：waitGone 用次数而不是时钟，所以不会白等
    },
    ...over,
  };
}

test("配置已删 + 身份匹配：回收进程组并标记 removed", async () => {
  const events: Event[] = [];
  const records = { [X]: rec({ pid: 1200, pgid: 1200, procStartTime: "T", desiredState: "running", state: "running" }) };
  const r = await reconcile(records, new Map(), fakeDeps(events, {}, () => true));
  assert.deepEqual(r.removed, [X]);
  assert.equal(r.errors.length, 0);
  assert.ok(events.some((e) => e.startsWith("stopGroup:1200")));
});

test("配置已删 + 身份不符：只标孤儿、报错、一个信号都不发", async () => {
  const events: Event[] = [];
  const records = { [X]: rec({ pid: 1300, pgid: 1300, procStartTime: "T", desiredState: "running", state: "running" }) };
  const deps = fakeDeps(events, { matchesIdentity: () => false }, () => true);
  const r = await reconcile(records, new Map(), deps);
  assert.deepEqual(r.orphaned, [X]);
  assert.deepEqual(r.removed, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /无法确认归属/);
  assert.equal(events.some((e) => e.startsWith("kill:")), false);
  assert.equal(events.some((e) => e.startsWith("stopGroup:")), false);
});

test("desiredState=stopped 但组还活着：回收后清追踪", async () => {
  const events: Event[] = [];
  const inst = fakeInstance(events);
  const records = { [X]: rec({ pid: 1400, pgid: 1400, procStartTime: "T", desiredState: "stopped", state: "running" }) };
  const r = await reconcile(records, new Map([[X, inst]]), fakeDeps(events, {}, () => true));
  assert.deepEqual(r.cleared, [X]);
  assert.ok(events.some((e) => e.startsWith("stopGroup:1400")));
  assert.equal(inst.record().pid, null);
  assert.equal(inst.state().state, "stopped");
});

test("pty 记录：先 kill、等组消失、再 start（顺序断言）", async () => {
  const events: Event[] = [];
  const inst = fakeInstance(events);
  const records = { [X]: rec({ pid: 1500, pgid: 1500, procStartTime: "T", io: "pty", desiredState: "running", state: "running" }) };
  // 前两次判活为真（kill 之后还没散），之后为假
  let aliveCalls = 0;
  const deps = fakeDeps(events, {}, () => {
    aliveCalls += 1;
    return aliveCalls <= 3;
  });
  const r = await reconcile(records, new Map([[X, inst]]), deps);
  assert.deepEqual(r.restarted, [X]);
  assert.equal(r.errors.length, 0);

  const killAt = events.findIndex((e) => e === "kill:1500:SIGTERM");
  const startAt = events.findIndex((e) => e === "start");
  assert.ok(killAt >= 0, `没发 SIGTERM：${events.join(",")}`);
  assert.ok(startAt > killAt, `start 必须排在 kill 之后：${events.join(",")}`);
  // kill 与 start 之间必须真的轮询过（说明不是 kill 完立刻 start）
  assert.ok(events.slice(killAt, startAt).some((e) => e.startsWith("alive:")));
  assert.equal(events.some((e) => e === "kill:1500:SIGKILL"), false); // 第一次就散了，不该升级到 SIGKILL
});

test("pty 旧组 3 s 不消失：记 errors 且不 start（不产生第二份）", async () => {
  const events: Event[] = [];
  const inst = fakeInstance(events);
  const records = { [X]: rec({ pid: 1600, pgid: 1600, procStartTime: "T", io: "pty", desiredState: "running", state: "running" }) };
  const r = await reconcile(records, new Map([[X, inst]]), fakeDeps(events, {}, () => true));
  assert.deepEqual(r.restarted, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /SIGKILL 后仍存活/);
  assert.equal(events.includes("start"), false);
  // SIGTERM 等满 3 s 才升级 SIGKILL
  assert.ok(events.includes("kill:1600:SIGTERM"));
  assert.ok(events.includes("kill:1600:SIGKILL"));
  assert.notEqual(inst.state().state, "running"); // 没 start，所以不可能是 running
});

test("pipe 四项校验全过：接管而不是重启", async () => {
  const inst = mk({ cmd: "sleep 30", io: "pipe" });
  await inst.start();
  const live = inst.record();
  try {
    const events: Event[] = [];
    // 实例自己的判活必须看到这组进程还活着，否则 adopt 会当场判 crashed
    const fresh = fakeInstance(events, {}, { groupAlive: () => true });
    const records = { [X]: { ...live, io: "pipe" as const, desiredState: "running" as const, state: "running" as const } };
    const deps = fakeDeps(
      events,
      { matchesIdentity: (pid, exp) => matchesIdentity(pid, exp), logFdMatches: () => true },
      () => true,
    );
    const r = await reconcile(records, new Map([[X, fresh]]), deps);
    assert.deepEqual(r.adopted, [X]);
    assert.deepEqual(r.restarted, []);
    assert.equal(fresh.record().pid, live.pid); // pid 未变 = 真的接管了
    assert.equal(fresh.record().pgid, live.pgid);
    assert.equal(fresh.state().state, "running");
  } finally {
    await inst.stop();
  }
});

test("pipe 日志 fd 不匹配：走重启，不 kill", async () => {
  const events: Event[] = [];
  const fresh = fakeInstance(events);
  const records = { [X]: rec({ pid: 1800, pgid: 1800, procStartTime: "T", io: "pipe", desiredState: "running", state: "running", logPath: "/tmp/x.log" }) };
  // 校验失败且旧组已消失 → 允许重启
  const deps = fakeDeps(events, { logFdMatches: () => false }, () => false);
  const r = await reconcile(records, new Map([[X, fresh]]), deps);
  assert.deepEqual(r.restarted, [X]);
  assert.deepEqual(r.adopted, []);
  assert.equal(events.includes("start"), true);
  assert.equal(events.some((e) => e.startsWith("kill:")), false);
});

test("pipe 日志 fd 不匹配且旧组仍存活：报错且不启动（宁可不接管也不误杀）", async () => {
  const events: Event[] = [];
  const fresh = fakeInstance(events);
  const records = { [X]: rec({ pid: 1850, pgid: 1850, procStartTime: "T", io: "pipe", desiredState: "running", state: "running", logPath: "/tmp/x.log" }) };
  const deps = fakeDeps(events, { logFdMatches: () => false }, () => true);
  const r = await reconcile(records, new Map([[X, fresh]]), deps);
  assert.deepEqual(r.restarted, []);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /校验未通过/);
  assert.equal(events.includes("start"), false);
  assert.equal(events.some((e) => e.startsWith("kill:")), false);
});

test("stopGroup 抛错：记 errors 且不中断其他记录", async () => {
  const events: Event[] = [];
  const other = "y/default" as InstanceId;
  const records = {
    [X]: rec({ pid: 1900, pgid: 1900, procStartTime: "T", desiredState: "running", state: "running" }),
    [other]: rec({ pid: 1901, pgid: 1901, procStartTime: "T", desiredState: "running", state: "running" }),
  };
  const deps = fakeDeps(
    events,
    {
      stopGroup: async (t) => {
        if (t.pgid === 1900) throw new Error("身份不匹配");
        events.push(`stopGroup:${t.pgid}`);
      },
    },
    () => true,
  );
  const r = await reconcile(records, new Map(), deps);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].id, X);
  assert.match(r.errors[0].message, /身份不匹配/);
  assert.deepEqual(r.removed, [other]); // 后面的记录照常处理
});

test("空记录集：全空结果", async () => {
  const events: Event[] = [];
  const r = await reconcile({}, new Map(), fakeDeps(events));
  assert.deepEqual(r, { adopted: [], restarted: [], cleared: [], removed: [], orphaned: [], errors: [] });
  assert.deepEqual(events, []);
});

test("adopt 之后 1 s 内组消失：标 crashed（不是永远 running）", async () => {
  const inst = mk({ cmd: "sleep 30", io: "pipe" });
  await inst.start();
  const live = inst.record();
  const fresh = fakeInstance([], {}, { groupAlive });
  fresh.adopt({ ...live, io: "pipe", desiredState: "running", state: "running" });
  assert.equal(fresh.state().state, "running");
  killGroup(live.pgid!, "SIGKILL"); // 被外部杀掉
  await waitFor(() => fresh.state().state === "crashed", 3000, "adopt 后组消失要标 crashed");
  assert.equal(fresh.state().desiredState, "running"); // 意图不改，交给下一次 reconcile 决定
  await inst.killForShutdown(); // 已经死了，只是收尾
});

test("logFdMatches：真实 pipe 子进程持有日志 fd 时为真，别的文件为假", async () => {
  const log = `${await mkTmpDir()}/fd.log`;
  const p = launch({ argv: ["/bin/sh", "-c", "sleep 5"], cwd: "/tmp", env: {}, io: "pipe", logPath: log });
  try {
    await waitFor(() => existsSync(log) && groupAlive(p.pid), 3000);
    assert.equal(logFdMatches(p.pid, log), true);
    assert.equal(logFdMatches(p.pid, `${log}.nope`), false);
  } finally {
    killGroup(p.pid, "SIGKILL");
  }
});
