import test from "node:test";
import assert from "node:assert/strict";
import { buildDuplicateCommand } from "../app/renderer/src/lib/duplicate-command.ts";

/** 一条带满配置的命令：复制要「一模一样」，只差 id 与显示名 */
function sourceCommand(): Record<string, unknown> {
  return {
    id: "frp",
    name: "frp内网穿透",
    cmd: "./frpc -c {config}",
    cwd: "~/Works/Frp",
    group: "prod",
    kind: "daemon",
    io: "pty",
    env: { LOG_LEVEL: "info" },
    dependsOn: ["db"],
    restart: { policy: "always", maxRestarts: 3 },
    health: { type: "process", target: null },
    configFiles: [{ path: "frpc.toml", note: "主配置" }],
    profiles: [{ id: "default", vars: { config: "frpc.toml" }, files: ["frpc.toml"] }],
  };
}

test("复制只换 id 与显示名，其余配置原样带过去", () => {
  const source = sourceCommand();
  const dup = buildDuplicateCommand(source, ["frp"], ["frp内网穿透"]);

  assert.equal(dup.id, "frp-copy");
  assert.equal(dup.name, "frp内网穿透 副本");
  for (const key of ["cmd", "cwd", "group", "kind", "io", "env", "dependsOn", "restart", "health", "configFiles", "profiles"]) {
    assert.deepEqual(dup[key], source[key], `${key} 应该原样保留`);
  }
});

test("复制不改入参：原命令的 id / name 保持不动", () => {
  const source = sourceCommand();
  buildDuplicateCommand(source, ["frp"], ["frp内网穿透"]);
  assert.equal(source.id, "frp");
  assert.equal(source.name, "frp内网穿透");
});

test("id 与名称都撞车时追加序号，直到找到空位", () => {
  const dup = buildDuplicateCommand(
    sourceCommand(),
    ["frp", "frp-copy", "frp-copy-2"],
    ["frp内网穿透", "frp内网穿透 副本"],
  );
  assert.equal(dup.id, "frp-copy-3");
  assert.equal(dup.name, "frp内网穿透 副本 2");
});

test("没有 name 的命令按 id 生成副本名（与侧栏显示一致）", () => {
  const dup = buildDuplicateCommand({ id: "worker", cmd: "./w", cwd: "/tmp" }, ["worker"], ["worker"]);
  assert.equal(dup.id, "worker-copy");
  assert.equal(dup.name, "worker 副本");
});

test("没有 profiles 的命令照原样复制，由后端补 default profile", () => {
  const dup = buildDuplicateCommand({ id: "once", cmd: "./once", cwd: "/tmp" }, [], []);
  assert.equal(dup.id, "once-copy");
  assert.equal(dup.profiles, undefined);
});
