import test from "node:test";
import assert from "node:assert/strict";
import { parseConfig, ConfigError } from "../src/shared/schema.ts";

const one = { version: 1, commands: [{ id: "x", name: "X", cmd: "echo", cwd: "/tmp" }] };

test("缺省值补齐", () => {
  const c = parseConfig(one).commands[0];
  assert.equal(c.kind, "daemon");
  assert.equal(c.io, "pty");
  assert.deepEqual(c.shell, ["/bin/zsh", "-lc"]);
  assert.equal(c.maxStartWaitMs, 30000);
  assert.equal(c.restart.policy, "on-failure");
  assert.equal(c.restart.backoff.initialMs, 1000);
  assert.equal(c.health.type, "none");
  assert.equal(c.profiles[0].id, "default");
});

test("重复 command id 报 ConfigError 且含 id", () => {
  const raw = { version: 1, commands: [
    { id: "dup", name: "A", cmd: "echo", cwd: "/tmp" },
    { id: "dup", name: "B", cmd: "echo", cwd: "/tmp" }] };
  assert.throws(() => parseConfig(raw), (e: any) => e instanceof ConfigError && /dup/.test(e.message));
});

test("未知字段原样保留（顶层与命令级）", () => {
  const cfg: any = parseConfig({ version: 1, future: { a: 1 },
    commands: [{ id: "x", name: "X", cmd: "e", cwd: "/tmp", mystery: true }] });
  assert.equal(cfg.future.a, 1);
  assert.equal(cfg.commands[0].mystery, true);
});

test("dependsOn 指向不存在命令报错并含 id", () => {
  assert.throws(() => parseConfig({ version: 1,
    commands: [{ id: "a", name: "A", cmd: "e", cwd: "/tmp", dependsOn: ["nope"] }] }), /nope/);
});

test("group 指向不存在分组报错并含 id", () => {
  assert.throws(() => parseConfig({ version: 1,
    commands: [{ id: "a", name: "A", cmd: "e", cwd: "/tmp", group: "nosuch" }] }), /nosuch/);
});

test("version 大于 1 拒绝并说明原因", () => {
  assert.throws(() => parseConfig({ version: 2, commands: [] }), /版本/);
});

test("显式 profile 保留，vars 默认空对象", () => {
  const c = parseConfig({ version: 1, commands: [{ id: "x", name: "X", cmd: "e", cwd: "/tmp",
    profiles: [{ id: "a", name: "A" }] }] }).commands[0];
  assert.equal(c.profiles.length, 1);
  assert.deepEqual(c.profiles[0].vars, {});
  assert.deepEqual(c.profiles[0].files, []);
});
test("缺省 version 视为 1", () => {
  assert.equal(parseConfig({ commands: [] }).version, 1);
});
test("相对 cwd 按 baseDir 解析，绝对路径原样", () => {
  const c = parseConfig({ version: 1, commands: [
    { id: "a", name: "A", cmd: "e", cwd: "./sub" },
    { id: "b", name: "B", cmd: "e", cwd: "../up" },
    { id: "c", name: "C", cmd: "e", cwd: "/abs/dir" }] }, "/base/x").commands;
  assert.equal(c[0].cwd, "/base/x/sub");
  assert.equal(c[1].cwd, "/base/up");
  assert.equal(c[2].cwd, "/abs/dir");
});
