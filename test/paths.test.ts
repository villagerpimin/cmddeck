import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { expandTilde, resolveFrom } from "../src/shared/paths.ts";
import { parseConfig } from "../src/shared/schema.ts";

const HOME = homedir();

test("expandTilde：~ 与 ~/x 展开，其他原样", () => {
  assert.equal(expandTilde("~", HOME), HOME);
  assert.equal(expandTilde("~/Works/Frp", HOME), join(HOME, "Works/Frp"));
  assert.equal(expandTilde("~/a/../b", HOME), join(HOME, "b"));
  // 不该动的：绝对路径、相对路径、~user、中间出现的 ~
  assert.equal(expandTilde("/tmp/x", HOME), "/tmp/x");
  assert.equal(expandTilde("a/b", HOME), "a/b");
  assert.equal(expandTilde("~other/x", HOME), "~other/x");
  assert.equal(expandTilde("a/~/b", HOME), "a/~/b");
});

test("resolveFrom：先展开 ~，再按绝对/相对决定基准", () => {
  assert.equal(resolveFrom("~/x", "/base", HOME), join(HOME, "x"));
  assert.equal(resolveFrom("/abs/x", "/base"), "/abs/x");
  assert.equal(resolveFrom("rel/x", "/base"), "/base/rel/x");
});

test("配置里的 cwd 支持 ~ 与相对路径", () => {
  const byTilde = parseConfig({ version: 1, commands: [{ id: "a", cmd: "pwd", cwd: "~/Works/Frp" }] }, "/base");
  assert.equal(byTilde.commands[0]?.cwd, join(HOME, "Works/Frp"));
  const byRel = parseConfig({ version: 1, commands: [{ id: "b", cmd: "pwd", cwd: "sub/dir" }] }, "/base");
  assert.equal(byRel.commands[0]?.cwd, "/base/sub/dir");

  // 绝对路径一律原样保留
  const byAbs = parseConfig({ version: 1, commands: [{ id: "c", cmd: "pwd", cwd: "/opt/x" }] }, "/base");
  assert.equal(byAbs.commands[0]?.cwd, "/opt/x");
});

test("profile.files 里的 ~ 也能被白名单解析（否则写配置会被拒）", () => {
  const config = parseConfig(
    { version: 1, commands: [{ id: "d", cmd: "run", cwd: "~/proj", profiles: [{ id: "p", files: ["~/shared.toml", "local.toml"] }] }] },
    "/base",
  );
  const def = config.commands[0];
  assert.equal(def?.cwd, join(HOME, "proj"));
  const resolved = (def?.profiles[0]?.files ?? []).map((f) => resolveFrom(f, def?.cwd ?? "/"));
  assert.deepEqual(resolved, [join(HOME, "shared.toml"), join(HOME, "proj/local.toml")]);
});

test("configFiles：解析路径与备注，缺省是空数组", () => {
  const withFiles = parseConfig({
    version: 1,
    commands: [{ id: "x", cmd: "run", cwd: "/tmp", configFiles: [{ path: "a.toml", note: "改完要重启" }] }],
  }, "/base");
  assert.deepEqual(withFiles.commands[0]?.configFiles, [{ path: "a.toml", note: "改完要重启" }]);

  // 只给 path：note 补 null
  const noteOmitted = parseConfig({
    version: 1,
    commands: [{ id: "y", cmd: "run", cwd: "/tmp", configFiles: [{ path: "b.json" }] }],
  }, "/base");
  assert.deepEqual(noteOmitted.commands[0]?.configFiles, [{ path: "b.json", note: null }]);

  const none = parseConfig({ version: 1, commands: [{ id: "z", cmd: "run", cwd: "/tmp" }] }, "/base");
  assert.deepEqual(none.commands[0]?.configFiles, []);
});
