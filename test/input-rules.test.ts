import test from "node:test";
import assert from "node:assert/strict";
import {
  validateCommandName,
  validateConfigPath,
  validateGroupName,
  validateNewConfigPath,
  validateNewGroupName,
} from "../app/renderer/src/lib/input-rules.ts";

test("分组名称只要求非空，中文和空格都允许", () => {
  assert.equal(validateGroupName("生产环境"), null);
  assert.equal(validateGroupName("a b"), null);
  assert.notEqual(validateGroupName("  "), null);
});

test("新建分组拒绝重名（按 trim 后比较）", () => {
  assert.equal(validateNewGroupName("新组", ["内网穿透"]), null);
  assert.equal(validateNewGroupName("内网穿透", ["内网穿透"]), "已经有同名分组了");
  assert.equal(validateNewGroupName("  内网穿透  ", ["内网穿透"]), "已经有同名分组了");
  // 空值优先报空，而不是报重名
  assert.equal(validateNewGroupName("   ", ["内网穿透"]), "显示名不能为空");
});

test("配置文件路径：非空且不含换行", () => {
  assert.equal(validateConfigPath("./config/app.yaml"), null);
  assert.equal(validateConfigPath("~/x.yml"), null);
  assert.notEqual(validateConfigPath("   "), null);
  assert.notEqual(validateConfigPath("a\nb"), null);
});

test("新路径查重按 trim 后比较", () => {
  assert.equal(validateNewConfigPath("a.yaml", ["a.yaml"]), "这个路径已经登记过了");
  assert.equal(validateNewConfigPath("  a.yaml  ", ["a.yaml"]), "这个路径已经登记过了");
  assert.equal(validateNewConfigPath("b.yaml", ["a.yaml"]), null);
  // 空值优先报空，而不是报重复
  assert.equal(validateNewConfigPath("", [""]), "路径不能为空");
});

test("命令显示名：非空且不含换行", () => {
  assert.equal(validateCommandName("frp内网穿透"), null);
  assert.equal(validateCommandName("frp 内网穿透"), null);
  assert.notEqual(validateCommandName("   "), null);
  assert.notEqual(validateCommandName("a\nb"), null);
});
