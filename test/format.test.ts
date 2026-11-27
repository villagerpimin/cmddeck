import test from "node:test";
import assert from "node:assert/strict";
import { formatBytes } from "../app/renderer/src/lib/format.ts";

test("formatBytes：按量级选单位，小数量级不进小数", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(20 * 1024), "20 KB");
  assert.equal(formatBytes(1024 * 1024), "1.0 MB");
  assert.equal(formatBytes(1536 * 1024), "1.5 MB");
  assert.equal(formatBytes(3 * 1024 * 1024 * 1024), "3.00 GB");
});

test("formatBytes：没有读数时给「—」，不显示 0 B", () => {
  assert.equal(formatBytes(null), "—");
  assert.equal(formatBytes(undefined), "—");
  assert.equal(formatBytes(0), "—");
  assert.equal(formatBytes(-1), "—");
  assert.equal(formatBytes(Number.NaN), "—");
});
