import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { acquireLock, AlreadyRunningError } from "../src/supervisor/lock.ts";
import { processIdentity } from "../src/supervisor/identity.ts";
import type { Lock } from "../src/supervisor/lock.ts";
import { mkTmpDir } from "./helpers.ts";

test("同目录第二次抢锁抛 AlreadyRunningError", async () => {
  const dir = await mkTmpDir();
  const a = await acquireLock(dir);
  await assert.rejects(() => acquireLock(dir), (e: any) => e instanceof AlreadyRunningError);
  await a.release();
});
test("release 后可以重新抢到", async () => {
  const dir = await mkTmpDir();
  const a = await acquireLock(dir);
  await a.release();
  const b = await acquireLock(dir);
  assert.equal(b.info.pid, process.pid);
  await b.release();
});
test("陈旧锁（持有者已死）被抢占", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"),
    JSON.stringify({ pid: 999999, startTime: "Mon Jan  1 00:00:00 2001", heldSince: "x" }));
  const l = await acquireLock(dir);
  assert.equal(l.info.pid, process.pid);
  const owner = JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8"));
  assert.equal(owner.pid, process.pid);
  await l.release();
});
test("PID 复用（同 pid 不同启动时间）被判定为陈旧并抢占", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"),
    JSON.stringify({ pid: process.pid, startTime: "Mon Jan  1 00:00:00 2001", heldSince: "x" }));
  const l = await acquireLock(dir);
  assert.equal(l.info.startTime, processIdentity(process.pid)!.startTime);
  await l.release();
});
test("owner.json 尚未写出时不抢占，只等待到超时", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);                       // 只有目录、没有 owner.json：另一个进程刚 mkdir
  await assert.rejects(() => acquireLock(dir, { timeoutMs: 400 }), /抢锁超时/);
  assert.equal(existsSync(lockDir), true);    // 目录仍在，没被误删
  assert.equal(existsSync(join(lockDir, "owner.json")), false);
});
test("owner.json 缺失但目录已陈旧时被抢占", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);
  const old = new Date(Date.now() - 60_000);  // 目录 mtime 退到 60 秒前
  await utimes(lockDir, old, old);
  const l = await acquireLock(dir);
  assert.equal(l.info.pid, process.pid);
  await l.release();
});
test("owner.json 损坏且目录新鲜时只等待，不删除", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"), "{not json");
  await assert.rejects(() => acquireLock(dir, { timeoutMs: 400 }), /抢锁超时/);
  assert.equal(await readFile(join(lockDir, "owner.json"), "utf8"), "{not json");
});
test("持有者身份无法确认时只等待，不抢锁", async () => {
  const dir = await mkTmpDir();
  const lockDir = join(dir, "supervisor.lock");
  await mkdir(lockDir);
  await writeFile(join(lockDir, "owner.json"),
    JSON.stringify({ pid: 424242, startTime: "Tue Nov 24 15:16:25 2026", heldSince: "x" }));
  const boom = (): never => { throw new Error("ps 不可用"); };
  // 「读不到身份」绝不能被当成「持有者已死」，否则活锁会被抢走
  await assert.rejects(() => acquireLock(dir, { timeoutMs: 400, identity: boom }), /抢锁超时/);
  assert.equal(existsSync(lockDir), true);
  assert.equal(JSON.parse(await readFile(join(lockDir, "owner.json"), "utf8")).pid, 424242);
});
test("release 不删别人的锁", async () => {
  const dir = await mkTmpDir();
  const l = await acquireLock(dir);
  const owner = join(dir, "supervisor.lock", "owner.json");
  const foreign = JSON.stringify({ pid: 999999, startTime: "Mon Jan  1 00:00:00 2001", heldSince: "x" });
  await writeFile(owner, foreign);            // 模拟锁被别人接管
  await l.release();
  assert.equal(existsSync(join(dir, "supervisor.lock")), true);
  assert.equal(await readFile(owner, "utf8"), foreign);
});
test("并发 20 个抢锁只有一个成功，其余 19 个 AlreadyRunningError", async () => {
  const dir = await mkTmpDir();
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => acquireLock(dir)));
  const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<Lock>[];
  assert.equal(ok.length, 1);
  assert.equal(results.filter((r) => r.status === "rejected" &&
    (r.reason as any)?.name === "AlreadyRunningError").length, 19);
  await ok[0].value.release();
});
