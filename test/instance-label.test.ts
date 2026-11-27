import test from "node:test";
import assert from "node:assert/strict";
import { instanceLabel, showProfile } from "../app/renderer/src/lib/instance-label.ts";

test("showProfile：单 default profile 不显示，多 profile 与自定义 profile 都显示", () => {
  assert.equal(showProfile(["default"]), false);
  assert.equal(showProfile(["dev", "prod"]), true);
  // 单条但名字不是 default：用户自己起的名字，藏掉就分不清是哪一份参数
  assert.equal(showProfile(["worker"]), true);
  assert.equal(showProfile([]), false);
});

test("instanceLabel：不显示 profile 时省掉后缀，id 本身仍保持完整", () => {
  assert.equal(instanceLabel("frp", "default", ["default"]), "frp");
  assert.equal(instanceLabel("frp", "dev", ["dev", "prod"]), "frp/dev");
  assert.equal(instanceLabel("frp", "worker", ["worker"]), "frp/worker");
  // profile 未知（命令还没加载出来）：只显示命令 id，不能拼出 "frp/null"
  assert.equal(instanceLabel("frp", null, ["default"]), "frp");
  assert.equal(instanceLabel("frp", "", ["default"]), "frp");
});
