import test from "node:test";
import assert from "node:assert/strict";
import { compareMtime, needsRestart } from "../app/renderer/src/lib/fileConflict.ts";

test("mtime 相同 → ok", () => {
  assert.equal(compareMtime(1000, 1000), "ok");
});

test("mtime 差异超过容差 → conflict", () => {
  assert.equal(compareMtime(1000, 1500), "conflict");
});

test("1 ms 内的抖动不算冲突", () => {
  assert.equal(compareMtime(1000, 1000.5), "ok");
});

test("运行中/启动中/不健康 保存配置后需要重启", () => {
  assert.equal(needsRestart("running"), true);
  assert.equal(needsRestart("starting"), true);
  assert.equal(needsRestart("unhealthy"), true);
  assert.equal(needsRestart("stopped"), false);
  assert.equal(needsRestart(undefined), false);
});
