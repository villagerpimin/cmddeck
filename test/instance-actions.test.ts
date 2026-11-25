import test from "node:test";
import assert from "node:assert/strict";
import { canStart, startBlockedReason } from "../app/renderer/src/lib/instance-actions.ts";
import type { InstanceState, InstanceStatus } from "../app/renderer/src/types.ts";

/** 只关心 state 字段，其余给同一套默认值 */
function status(state: InstanceState): InstanceStatus {
  return {
    state,
    desiredState: "running",
    pid: null,
    pgid: null,
    exitCode: null,
    startedAt: null,
    restarts: 0,
    lastError: null,
  };
}

test("进程还在的状态下不能点「启动」", () => {
  for (const s of ["running", "starting", "stopping", "unhealthy"] as InstanceState[]) {
    assert.equal(canStart(status(s)), false, `${s} 不应该能启动`);
    assert.notEqual(startBlockedReason(status(s)), undefined, `${s} 需要给出置灰理由`);
  }
});

test("已停止/崩溃/放弃的实例可以点「启动」", () => {
  for (const s of ["stopped", "crashed", "failed"] as InstanceState[]) {
    assert.equal(canStart(status(s)), true, `${s} 应该能启动`);
    assert.equal(startBlockedReason(status(s)), undefined);
  }
});

test("状态还没加载时也禁用，避免对不存在的实例发请求", () => {
  assert.equal(canStart(undefined), false);
  assert.equal(startBlockedReason(undefined), "实例状态还没加载");
});

test("unhealthy 的置灰理由指向「重启」", () => {
  assert.match(String(startBlockedReason(status("unhealthy"))), /重启/);
});
