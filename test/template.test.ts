import test from "node:test";
import assert from "node:assert/strict";
import { buildArgv, MissingVarError, resolveTemplate, shQuote } from "../src/shared/template.ts";
import { def, profile } from "./helpers.ts";

test("替换 {config} 并加单引号", () => {
  assert.equal(resolveTemplate("./frpc -c {config}", { config: "./frpc.toml" }), "./frpc -c './frpc.toml'");
});
test("缺变量抛 MissingVarError 且含名字", () => {
  assert.throws(() => resolveTemplate("x {nope}", {}),
    (e: any) => e instanceof MissingVarError && /nope/.test(e.message));
});
test("{env:NAME} 命中并加引号；缺失替换为空串不抛", () => {
  assert.equal(resolveTemplate("PORT={env:PORT}", {}, { PORT: "8080" }), "PORT='8080'");
  assert.equal(resolveTemplate("PORT={env:NOT_SET}", {}, {}), "PORT=''");
});
test("{{ }} 转义为字面量且内部内容不被替换", () => {
  assert.equal(resolveTemplate("a {{b}} c", {}), "a {b} c");
  assert.equal(resolveTemplate("{{config}} {config}", { config: "v" }), "{config} 'v'");
});
test("单引号正确转义", () => {
  assert.equal(shQuote("it's $HOME"), `'it'\\''s $HOME'`);
});
test("buildArgv 默认 zsh -lc，env 参与替换", () => {
  const r = buildArgv(def({ cmd: "echo {env:X} {y}" }), profile({ vars: { y: "1" } }), { X: "v" });
  assert.deepEqual(r.argv, ["/bin/zsh", "-lc", "echo 'v' '1'"]);
  assert.equal(r.commandLine, "echo {env:X} {y}");
});
test("命令级 shell 覆盖默认", () => {
  assert.deepEqual(buildArgv(def({ shell: ["/bin/bash", "-c"] }), profile(), {}).argv.slice(0, 2),
    ["/bin/bash", "-c"]);
});
test("env 合并顺序：baseEnv < command.env", () => {
  const r = buildArgv(def({ env: { A: "cmd" } }), profile(), { A: "base", B: "base" });
  assert.equal(r.env.A, "cmd");
  assert.equal(r.env.B, "base");
});
