import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcClient } from "../src/supervisor/ipc.ts";
import { buildDuplicateCommand } from "../app/renderer/src/lib/duplicate-command.ts";
import { mkTmpDir, pgrepGroup, startSupervisor, waitFor } from "./helpers.ts";

/** 每个用例都自带一份配置：分组、备注、profile.files 都要覆盖到 */
function mkConfig(home: string): string {
  return `# 顶部注释：A3 的写盘必须保住它
version: 1

groups:
  - id: tunnel
    name: 内网穿透
    order: sequential

commands:
  - id: sleeper
    cmd: sleep 60
    cwd: ${home}
    group: tunnel
    notesFile: notes/sleeper.md
    profiles:
      - id: default
        files:
          - ./sleeper.conf
  - id: second
    cmd: echo second
    cwd: ${home}
    group: tunnel
`;
}

interface Fixture {
  home: string;
  cli: RpcClient;
  stop: () => Promise<void>;
}

/** 起一个真实 supervisor（临时 home）：A3 是端到端契约，不 mock */
async function setup(): Promise<Fixture> {
  const home = await mkTmpDir();
  await writeFile(join(home, "commands.yaml"), mkConfig(home), "utf8");
  const sup = await startSupervisor(home);
  return { home, cli: sup.cli, stop: sup.stop };
}

/** 跑完一个用例一定收尾：不关 supervisor 会让整轮测试挂住 */
async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const fixture = await setup();
  try {
    await fn(fixture);
  } finally {
    await fixture.stop();
  }
}

/** commands.list 里的命令 id 列表 */
async function listIds(cli: RpcClient): Promise<string[]> {
  const result = await cli.request<{ commands?: Array<{ id: string }> }>("commands.list");
  return (result?.commands ?? []).map((c) => c.id);
}

test("commands.upsert：写入后 commands.list 出现新命令，且注释仍保留", async () => {
  await withFixture(async ({ home, cli }) => {
    const result = await cli.request<{ config?: { commands: Array<{ id: string }> } }>("commands.upsert", {
      command: { id: "fresh", cmd: "echo fresh", cwd: home },
    });
    assert.deepEqual(
      result?.config?.commands.map((c) => c.id),
      ["sleeper", "second", "fresh"],
    );
    assert.deepEqual(await listIds(cli), ["sleeper", "second", "fresh"]);
    assert.match(await readFile(join(home, "commands.yaml"), "utf8"), /# 顶部注释：A3 的写盘必须保住它/);
  });
});

test("commands.delete：运行中拒绝，带 force 先把进程停掉再删", async () => {
  await withFixture(async ({ cli }) => {
    await cli.request("instances.start", { instanceId: "sleeper/default" });
    await waitFor(
      async () => (await cli.request<any>("instances.status", { instanceId: "sleeper/default" })).state === "running",
      10_000,
      "sleeper 进入 running",
    );
    const status = await cli.request<any>("instances.status", { instanceId: "sleeper/default" });
    const pgid = status.pgid as number;

    // 不带 force：必须拒绝
    await assert.rejects(
      () => cli.request("commands.delete", { commandId: "sleeper" }),
      /正在运行/,
    );
    assert.ok((await listIds(cli)).includes("sleeper"));

    // 带 force：先停进程，再删配置
    await cli.request("commands.delete", { commandId: "sleeper", force: true });
    assert.deepEqual(await listIds(cli), ["second"]);
    await waitFor(() => pgrepGroup(pgid).length === 0, 10_000, "force 删除后进程组被回收");
  });
});

test("validate：缺 cwd 返回 errors，合法命令返回 ok", async () => {
  await withFixture(async ({ cli }) => {
    const bad = await cli.request<{ ok: boolean; errors: string[] }>("validate", {
      command: { id: "nope", cmd: "echo hi" },
    });
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length > 0);
    assert.match(bad.errors.join("; "), /cwd/);

    const good = await cli.request<{ ok: boolean; errors: string[] }>("validate", {
      command: { id: "fine", cmd: "echo hi", cwd: "/tmp" },
    });
    assert.deepEqual(good, { ok: true, errors: [] });
    // validate 只校验，不落盘
    assert.ok(!(await listIds(cli)).includes("fine"));
  });
});

test("files.write：白名单内可写，越界被拒", async () => {
  await withFixture(async ({ home, cli }) => {
    // profile.files 里的 ./sleeper.conf（相对命令 cwd）属于白名单
    const written = await cli.request<{ path: string; mtimeMs: number }>("files.write", {
      path: join(home, "sleeper.conf"),
      content: "limit = 1\n",
    });
    assert.equal(await readFile(written.path, "utf8"), "limit = 1\n");

    // 白名单外：读允许、写拒绝
    await assert.rejects(
      () => cli.request("files.write", { path: join(home, "outside.txt"), content: "x" }),
      /白名单/,
    );
    // mtime 冲突也不覆盖
    await assert.rejects(
      () =>
        cli.request("files.write", {
          path: join(home, "sleeper.conf"),
          content: "limit = 2\n",
          expectedMtime: written.mtimeMs - 10_000,
        }),
      /已被外部修改|不覆盖/,
    );
    assert.equal(await readFile(join(home, "sleeper.conf"), "utf8"), "limit = 1\n");
  });
});

test("files.read：越界路径允许读（spec §15），files.stat 给出 mtime", async () => {
  await withFixture(async ({ home, cli }) => {
    const outside = join(home, "secret.txt");
    await writeFile(outside, "随便读\n", "utf8");
    const read = await cli.request<{ content: string }>("files.read", { path: outside });
    assert.equal(read.content, "随便读\n");

    const info = await cli.request<{ exists: boolean; mtimeMs: number; size: number }>("files.stat", {
      path: outside,
    });
    assert.equal(info.exists, true);
    assert.equal(info.mtimeMs, (await stat(outside)).mtimeMs);
    assert.ok(info.size > 0);

    const missing = await cli.request<{ exists: boolean }>("files.stat", { path: join(home, "nope.txt") });
    assert.equal(missing.exists, false);
  });
});

test("notes.write 之后 notes.read 拿到内容，文件落在 CMDECK_HOME 下", async () => {
  await withFixture(async ({ home, cli }) => {
    const empty = await cli.request<{ content: string }>("notes.read", { commandId: "sleeper" });
    assert.equal(empty.content, "");

    await cli.request("notes.write", { commandId: "sleeper", content: "# 备注\n已确认可用\n" });
    const read = await cli.request<{ content: string; path: string }>("notes.read", { commandId: "sleeper" });
    assert.equal(read.content, "# 备注\n已确认可用\n");
    assert.equal(read.path, join(home, "notes", "sleeper.md"));
    assert.equal(await readFile(read.path, "utf8"), "# 备注\n已确认可用\n");
  });
});

test("config.reload：反映手改的 commands.yaml", async () => {
  await withFixture(async ({ home, cli }) => {
    const text = await readFile(join(home, "commands.yaml"), "utf8");
    await writeFile(join(home, "commands.yaml"), `${text}  - id: handwritten\n    cmd: sleep 60\n    cwd: ${home}\n`, "utf8");

    await cli.request("config.reload");
    assert.ok((await listIds(cli)).includes("handwritten"));
    // 手改进来的新命令也能直接启动
    await cli.request("instances.start", { instanceId: "handwritten/default" });
    await waitFor(
      async () => (await cli.request<any>("instances.status", { instanceId: "handwritten/default" })).state === "running",
      10_000,
      "手改的命令能启动",
    );
    await cli.request("instances.stop", { instanceId: "handwritten/default" });
  });
});

test("commands.reorder：组内顺序按 ids 重排", async () => {
  await withFixture(async ({ cli }) => {
    const result = await cli.request<{ config?: { commands: Array<{ id: string }> } }>("commands.reorder", {
      group: "tunnel",
      ids: ["second", "sleeper"],
    });
    assert.deepEqual(
      result?.config?.commands.map((c) => c.id),
      ["second", "sleeper"],
    );
    assert.deepEqual(await listIds(cli), ["second", "sleeper"]);
  });
});

test("两个并发 upsert：只有一个成功，另一个撞 mtime 冲突", async () => {
  await withFixture(async ({ home, cli }) => {
    const mtime = (await cli.request<{ mtimeMs: number }>("files.stat", { path: join(home, "commands.yaml") }))
      .mtimeMs;
    const results = await Promise.allSettled([
      cli.request("commands.upsert", { command: { id: "race-a", cmd: "echo a", cwd: home }, expectedMtime: mtime }),
      cli.request("commands.upsert", { command: { id: "race-b", cmd: "echo b", cwd: home }, expectedMtime: mtime }),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    assert.equal(ok.length, 1, "并发写只能有一个成功");
    assert.equal(failed.length, 1);
    assert.match(String((failed[0] as PromiseRejectedResult).reason.message), /已被外部修改|不覆盖/);

    const ids = await listIds(cli);
    assert.equal(ids.filter((id) => id.startsWith("race-")).length, 1);
  });
});

test("复制命令：整份配置写入后新实例是 stopped，不会跟着源命令自动跑", async () => {
  await withFixture(async ({ cli }) => {
    // 源命令先跑起来：复制出来的实例绝不能跟着启动
    await cli.request("instances.start", { instanceId: "sleeper/default" });
    const before = await cli.request<{ instances: Record<string, { state: string }> }>("instances.list");
    assert.equal(before.instances["sleeper/default"]?.state, "running");

    const got = await cli.request<{ command: Record<string, unknown> | null }>("commands.get", { commandId: "sleeper" });
    assert.ok(got.command !== null);
    const dup = buildDuplicateCommand(got.command, ["sleeper", "second"], ["sleeper", "second"]);
    await cli.request("commands.upsert", { command: dup });

    const after = await cli.request<{
      instances: Record<string, { state: string; desiredState: string }>;
    }>("instances.list");
    assert.equal(after.instances["sleeper-copy/default"]?.state, "stopped");
    assert.equal(after.instances["sleeper-copy/default"]?.desiredState, "stopped");
    // 源实例不受影响，仍在 running
    assert.equal(after.instances["sleeper/default"]?.state, "running");

    // 配置本身是「一套一样的」：cmd 与 profile.files 都跟过来
    const copy = await cli.request<{ command: Record<string, unknown> | null }>("commands.get", {
      commandId: "sleeper-copy",
    });
    assert.equal(copy.command?.cmd, "sleep 60");
    assert.deepEqual(copy.command?.profiles, [{ id: "default", files: ["./sleeper.conf"] }]);
  });
});
