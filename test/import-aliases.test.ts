import test from "node:test";
import assert from "node:assert/strict";
import { parseAliases, toCommandId } from "../src/shared/importAliases.ts";

test("三种引号形式的 alias 都能解析", () => {
  const drafts = parseAliases([
    "alias ll='ls -la'",
    'alias gs="git status"',
    "alias pn=pnpm",
  ].join("\n"));
  assert.deepEqual(drafts.map((d) => d.name), ["ll", "gs", "pn"]);
  assert.equal(drafts[0]?.cmd, "ls -la");
  assert.equal(drafts[1]?.cmd, "git status");
  assert.equal(drafts[2]?.cmd, "pnpm");
});

test("注释行与 alias -g 被跳过", () => {
  const drafts = parseAliases([
    "# alias nope='should not appear'",
    "alias -g G='| grep'",
    "alias ok='echo yes'",
  ].join("\n"));
  assert.deepEqual(drafts.map((d) => d.name), ["ok"]);
});

test("同名 alias 只保留第一次出现", () => {
  const drafts = parseAliases("alias a='first'\nalias a='second'");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]?.cmd, "first");
});

test("含 $ 展开与 sudo/cd 开头的值被跳过", () => {
  const drafts = parseAliases([
    "alias dyn='echo $HOME'",
    "alias su='sudo apt'",
    "alias jump='cd /tmp'",
    "alias keep='node app.js'",
  ].join("\n"));
  assert.deepEqual(drafts.map((d) => d.name), ["keep"]);
});

test("toCommandId 把名字收敛成合法 id", () => {
  assert.equal(toCommandId("my_alias.v2"), "my-alias-v2");
  assert.equal(toCommandId("---x---"), "x");
  assert.equal(toCommandId("中文"), "alias");
});
