import test from "node:test";
import assert from "node:assert/strict";
import { parsePastedCommand, previewCommand } from "../app/renderer/src/lib/parseCommand.ts";

test("cd X && cmd 被拆成 cwd + cmd", () => {
  const r = parsePastedCommand("cd /Users/a/proj && ./frpc -c frpc.toml");
  assert.equal(r?.cwd, "/Users/a/proj");
  assert.equal(r?.cmd, "./frpc -c frpc.toml");
  assert.deepEqual(r?.files, ["frpc.toml"]);
});

test("带引号的路径去引号，引号内的空格保留", () => {
  const r = parsePastedCommand(`cd "/Users/a/my proj" && npm run dev`);
  assert.equal(r?.cwd, "/Users/a/my proj");
  assert.equal(r?.cmd, "npm run dev");
});

test("没有 cd 前缀时 cwd 为 null，命令原样保留", () => {
  const r = parsePastedCommand("python server.py --port 8080");
  assert.equal(r?.cwd, null);
  assert.equal(r?.cmd, "python server.py --port 8080");
});

test("命令内部的 && 不被误拆（只拆第一个 cd 前缀）", () => {
  const r = parsePastedCommand("cd /a && cd /b && run --flag");
  assert.equal(r?.cwd, "/a");
  assert.equal(r?.cmd, "cd /b && run --flag");
});

test("{var} 与 {env:NAME} 在解析中不被破坏", () => {
  const r = parsePastedCommand("cd /w && ./x -c {config} --port {env:PORT}");
  assert.equal(r?.cmd, "./x -c {config} --port {env:PORT}");
  assert.deepEqual(r?.files, []);
});

test("空串与只有空白的输入返回 null", () => {
  assert.equal(parsePastedCommand(""), null);
  assert.equal(parsePastedCommand("   \n\t "), null);
});

test("以 - 开头的参数不被当成配置文件", () => {
  const r = parsePastedCommand("cd /a && docker compose -f docker-compose.json up");
  assert.deepEqual(r?.files, ["docker-compose.json"]);
});

test("previewCommand 替换 vars 与 env，并报出缺失的变量", () => {
  const r = previewCommand("./frpc -c {config} --port {env:PORT}", { config: "./a.toml" }, { PORT: "7000" });
  assert.equal(r.text, "./frpc -c ./a.toml --port 7000");
  assert.deepEqual(r.missing, []);
});

test("previewCommand 对缺失的 var 保留占位符并记录", () => {
  const r = previewCommand("echo {nope} {env:HOME}", {}, {});
  assert.equal(r.text, "echo {nope} ");
  assert.deepEqual(r.missing, ["nope"]);
});
