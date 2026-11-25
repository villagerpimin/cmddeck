import test from "node:test";
import assert from "node:assert/strict";
import {
  validateConfigPath,
  validateGroupId,
  validateGroupName,
  validateNewConfigPath,
} from "../app/renderer/src/lib/input-rules.ts";

test("分组 id：字母开头，允许数字、下划线、短横线", () => {
  for (const ok of ["api", "api-2", "api_worker", "A1", "  api  "]) {
    assert.equal(validateGroupId(ok), null, `${ok} 应该通过`);
  }
  for (const bad of ["", "   ", "2api", "-api", "api worker", "api/worker", "接口"]) {
    assert.notEqual(validateGroupId(bad), null, `${bad} 应该被拒绝`);
  }
});

test("分组显示名只要求非空，中文和空格都允许", () => {
  assert.equal(validateGroupName("生产环境"), null);
  assert.equal(validateGroupName("a b"), null);
  assert.notEqual(validateGroupName("  "), null);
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
