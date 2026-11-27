import test from "node:test";
import assert from "node:assert/strict";
import { parsePsSamples, sampleProcesses, sumGroupMemory } from "../src/supervisor/metrics.ts";

test("parsePsSamples：按 pid/pgid/rss 解析，噪声行直接跳过", () => {
  const samples = parsePsSamples("    1     1  20576\n  537   537  32432\n\nps: warning\n  12  99  0\n");
  assert.deepEqual(samples, [
    { pid: 1, pgid: 1, rssKb: 20576 },
    { pid: 537, pgid: 537, rssKb: 32432 },
    { pid: 12, pgid: 99, rssKb: 0 },
  ]);
});

test("sumGroupMemory：整组合计（含子进程），没命中的组不出现在结果里", () => {
  const samples = [
    { pid: 10, pgid: 100, rssKb: 1024 },
    { pid: 11, pgid: 100, rssKb: 512 },
    { pid: 12, pgid: 200, rssKb: 64 },
  ];
  const sums = sumGroupMemory(samples, [100, 300]);
  assert.equal(sums.get(100), (1024 + 512) * 1024);
  // 300 这个组不在采样里：调用方据此把读数清成 null，而不是报 0
  assert.equal(sums.has(300), false);
});

test("sumGroupMemory：非法 pgid 一律不参与（0/负数会被理解成整机或自己这一组）", () => {
  const samples = [{ pid: 10, pgid: 0, rssKb: 1 }, { pid: 11, pgid: -1, rssKb: 1 }];
  assert.equal(sumGroupMemory(samples, [0, -1, 1.5]).size, 0);
});

test("sampleProcesses：真实 ps 读得到本进程所在的组，rss 为正", () => {
  const samples = sampleProcesses();
  assert.notEqual(samples, null);
  const mine = (samples ?? []).filter((s) => s.pid === process.pid);
  assert.equal(mine.length, 1);
  assert.ok(mine[0].rssKb > 0);
  assert.ok(Number.isInteger(mine[0].pgid) && mine[0].pgid > 1);
});
