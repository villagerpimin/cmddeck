import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig } from "../src/shared/schema.ts";
import type { CommandDef, GroupDef, InstanceId } from "../src/shared/types.ts";
import {
  expandInstances,
  startGroup,
  stopGroup,
  topoOrder,
} from "../src/supervisor/orchestrator.ts";
import type { OrchestratableInstance, OrchestratorDeps } from "../src/supervisor/orchestrator.ts";

/** 造一份通过了引用校验的 commands + groups（dependsOn 指向不存在的 id 会被 parseConfig 拦住） */
function config(
  commands: Array<Record<string, unknown>>,
  groups: Array<Record<string, unknown>> = [],
): { commands: CommandDef[]; groups: GroupDef[] } {
  const cfg = parseConfig(
    {
      version: 1,
      groups,
      commands: commands.map((c) => ({ cmd: "echo", cwd: "/tmp", ...c })),
    },
    "/tmp",
  );
  return { commands: cfg.commands, groups: cfg.groups };
}

/** 记录调用的假实例：start/stop 只把 id 写进数组，state 固定 stopped */
function fakeInstance(
  id: string,
  calls: string[],
  hooks: { onStart?: (id: string) => Promise<void>; onStop?: (id: string) => void } = {},
): OrchestratableInstance {
  return {
    async start() {
      calls.push(`start:${id}`);
      await hooks.onStart?.(id);
      return {};
    },
    async stop() {
      calls.push(`stop:${id}`);
      hooks.onStop?.(id);
    },
    state() {
      return { state: "stopped" as const };
    },
  };
}

/** 组装 deps：waitRunning 默认立刻成功，可替换成会抛错的实现 */
function mkDeps(
  commands: CommandDef[],
  groups: GroupDef[],
  options: {
    calls?: string[];
    startHooks?: Record<string, () => Promise<void>>;
    waitRunning?: (id: InstanceId, timeoutMs: number) => Promise<void>;
  } = {},
): OrchestratorDeps & { calls: string[] } {
  const calls = options.calls ?? [];
  const ids = expandInstances(commands);
  const instances = new Map<InstanceId, OrchestratableInstance>();
  for (const id of ids) {
    const commandId = id.slice(0, id.indexOf("/"));
    instances.set(
      id,
      fakeInstance(id, calls, {
        onStart: options.startHooks?.[commandId],
      }),
    );
  }
  return {
    calls,
    instances,
    groups,
    commands,
    waitRunning: options.waitRunning ?? (async () => undefined),
    sleep: async () => undefined,
  };
}

test("sequential：按组内顺序一个进 running 再启下一个", async () => {
  const { commands, groups } = config(
    [
      { id: "a", group: "g", order: "sequential" },
      { id: "b", group: "g" },
      { id: "c", group: "g" },
    ],
    [{ id: "g", order: "sequential" }],
  );
  const waits: string[] = [];
  const deps = mkDeps(commands, groups, {
    waitRunning: async (id) => {
      waits.push(id);
    },
  });
  const result = await startGroup(deps, "g");
  assert.deepEqual(result.started, ["a/default", "b/default", "c/default"]);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(deps.calls, ["start:a/default", "start:b/default", "start:c/default"]);
  // 每一步都必须等 running 才轮到下一个：waitRunning 的调用序与启动序一致
  assert.deepEqual(waits, ["a/default", "b/default", "c/default"]);
});

test("sequential：某一步超时即中止整组，并报出卡住的那一条", async () => {
  const { commands, groups } = config(
    [{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "c", group: "g" }],
    [{ id: "g", order: "sequential" }],
  );
  const timeouts: number[] = [];
  const deps = mkDeps(commands, groups, {
    waitRunning: async (id, timeoutMs) => {
      timeouts.push(timeoutMs);
      if (id === "b/default") throw new Error(`实例 b/default 在 ${timeoutMs}ms 内未进入 running`);
    },
  });
  const result = await startGroup(deps, "g");
  assert.deepEqual(result.started, ["a/default"]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].id, "b/default");
  assert.match(result.failed[0].error, /未进入 running/);
  // c 绝不能被启动
  assert.deepEqual(deps.calls, ["start:a/default", "start:b/default"]);
  // 单步超时是 60 s（spec §10）
  assert.deepEqual(timeouts, [60_000, 60_000]);
});

test("parallel：同一批同时启动，不互相等", async () => {
  const { commands, groups } = config(
    [{ id: "a", group: "g" }, { id: "b", group: "g" }],
    [{ id: "g", order: "parallel" }],
  );
  let release!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    release = resolveGate;
  });
  let inFlight = 0;
  let maxInFlight = 0;
  const deps = mkDeps(commands, groups, {
    startHooks: {
      a: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await gate;
        inFlight -= 1;
      },
    },
  });
  const pending = startGroup(deps, "g");
  // 让两个 start 都跑到第一个 await
  await new Promise((resolveTick) => setTimeout(resolveTick, 0));
  assert.equal(maxInFlight, 1, "只有 a 有门闩，先确认它确实在跑");
  release();
  const result = await pending;
  assert.deepEqual(result.started, ["a/default", "b/default"]);
  assert.deepEqual(deps.calls, ["start:a/default", "start:b/default"]);
});

test("dependsOn：启动前等依赖就绪（commandId 展开成全部 profile）", async () => {
  const { commands, groups } = config(
    [
      { id: "db", group: "g", profiles: [{ id: "p1" }, { id: "p2" }] },
      { id: "app", group: "g", dependsOn: ["db"] },
    ],
    [{ id: "g", order: "sequential" }],
  );
  const waits: string[] = [];
  const deps = mkDeps(commands, groups, {
    waitRunning: async (id) => {
      waits.push(id);
    },
  });
  const result = await startGroup(deps, "g");
  assert.deepEqual(result.started, ["db/p1", "db/p2", "app/default"]);
  // app 启动前后都要等 db 的两个 profile
  assert.equal(waits.filter((w) => w.startsWith("db/")).length, 4);
  assert.ok(deps.calls.indexOf("start:app/default") > deps.calls.indexOf("start:db/p2"));
});

test("dependsOn：依赖超时则本次启动失败，提示「依赖 X 未就绪」", async () => {
  const { commands, groups } = config(
    [{ id: "db", group: "g" }, { id: "app", group: "g", dependsOn: ["db"] }],
    [{ id: "g", order: "sequential" }],
  );
  const deps = mkDeps(commands, groups, {
    waitRunning: async (id) => {
      if (id === "db/default") throw new Error("实例 db/default 在 60000ms 内未进入 running");
    },
  });
  const result = await startGroup(deps, "g");
  assert.deepEqual(result.started, []);
  // db 自己的 waitRunning 先失败，app 根本起不来
  assert.equal(result.failed[0].id, "db/default");
  assert.ok(!deps.calls.includes("start:app/default"));
});

test("instanceId 依赖超时：错误消息里带「依赖 X 未就绪」", async () => {
  const { commands, groups } = config(
    [
      { id: "app", group: "g", dependsOn: ["ext/default"] },
      { id: "ext", group: "other" },
    ],
    [{ id: "g", order: "sequential" }, { id: "other", order: "sequential" }],
  );
  const deps = mkDeps(commands, groups, {
    waitRunning: async (id) => {
      if (id === "ext/default") throw new Error("超时");
    },
  });
  const result = await startGroup(deps, "g");
  assert.equal(result.failed.at(0)?.id, "app/default");
  assert.match(result.failed[0].error, /依赖 ext\/default 未就绪/);
  // 依赖没就绪，app 不能被启动
  assert.deepEqual(deps.calls, []);
});

test("环检测：topoOrder 抛错且 message 带完整链路", () => {
  const { commands } = config([
    { id: "a", dependsOn: ["c"] },
    { id: "b", dependsOn: ["a"] },
    { id: "c", dependsOn: ["b"] },
  ]);
  const ids = expandInstances(commands);
  assert.throws(
    () => topoOrder(commands, ids),
    (err: unknown) =>
      err instanceof Error &&
      /依赖成环/.test(err.message) &&
      /a\/default -> c\/default -> b\/default -> a\/default/.test(err.message),
  );
});

test("stopGroup：按依赖逆序停止", async () => {
  const { commands, groups } = config(
    [
      { id: "a", group: "g" },
      { id: "b", group: "g", dependsOn: ["a"] },
      { id: "c", group: "g", dependsOn: ["b"] },
    ],
    [{ id: "g", order: "sequential" }],
  );
  const deps = mkDeps(commands, groups);
  await stopGroup(deps, "g");
  assert.deepEqual(deps.calls, ["stop:c/default", "stop:b/default", "stop:a/default"]);
});

test("没有分组的命令各自独立：不属于任何组、顺序保持声明顺序", async () => {
  const { commands, groups } = config(
    [{ id: "a", group: "g" }, { id: "x" }, { id: "y" }],
    [{ id: "g", order: "sequential" }],
  );
  const ids = expandInstances(commands);
  assert.deepEqual(ids, ["a/default", "x/default", "y/default"]);
  assert.deepEqual(topoOrder(commands, ids), ids);

  const deps = mkDeps(commands, groups);
  const result = await startGroup(deps, "g");
  assert.deepEqual(result.started, ["a/default"]);
  assert.deepEqual(deps.calls, ["start:a/default"]);
});
