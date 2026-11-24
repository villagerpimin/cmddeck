import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupAlive, matchesIdentity, processIdentity } from "../src/supervisor/identity.ts";
import { launch, killGroup, stopGroup } from "../src/supervisor/launcher.ts";
import type { Launched, LaunchSpec } from "../src/supervisor/launcher.ts";
import { collect, mkTmpDir, spec, waitFor } from "./helpers.ts";

test("pty 输出可达，isatty 为真", async () => {
  const p = launch(spec("test -t 1 && echo tty || echo notty"));
  const out = await collect(p);
  assert.match(out, /tty/);
  assert.doesNotMatch(out, /notty/); // 只跑一次、只断言一次，避免重复 spawn 掩盖问题
});
test("pgid 等于 pid（进程组长）", async () => {
  const p = launch(spec("sleep 60"));
  await waitFor(() => groupAlive(p.pid));
  assert.equal(p.pgid, p.pid);
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime });
});
test("cwd 与 env 生效", async () => {
  const dir = await mkTmpDir();
  const p = launch({ ...spec('pwd; echo "V=$MARK"'), cwd: dir, env: { MARK: "hello" } });
  const out = await collect(p);
  assert.match(out, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(out, /V=hello/);
});
test("killGroup 拒绝非法 pgid（0/1/负数/非整数）", () => {
  for (const bad of [0, 1, -1, -42, 1.5, NaN]) {
    assert.throws(() => killGroup(bad as number, "SIGTERM"), /pgid/);
  }
});
test("stopGroup 身份不符时拒绝发信号", async () => {
  const p = launch(spec("./test/fixtures/trap-loop.sh"));
  await waitFor(() => groupAlive(p.pid));
  await assert.rejects(
    () => stopGroup({ pid: p.pid, pgid: p.pgid, startTime: "Mon Jan  1 00:00:00 2001" }),
    /身份不匹配/,
  );
  assert.equal(groupAlive(p.pgid), true);
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime });
});
test("forker 整组清理，无孤儿", async () => {
  const p = launch(spec("./test/fixtures/forker.sh"));
  await waitFor(() => groupAlive(p.pid));
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime }, 3000);
  assert.equal(groupAlive(p.pgid), false);
});
test("忽略 TERM 的进程被 SIGKILL 收掉", async () => {
  const p = launch(spec("trap '' TERM; while :; do sleep 0.1; done"));
  await waitFor(() => groupAlive(p.pid));
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime }, 300);
  assert.equal(groupAlive(p.pgid), false);
});
test("exit 事件带退出码", async () => {
  const p = launch(spec("exit 3"));
  const e = await new Promise<{ code: number | null }>((r) => p.onExit(r));
  assert.equal(e.code, 3);
});

test("pipe 模式输出直连日志文件，不经 supervisor 管道", async () => {
  const log = join(await mkTmpDir(), "x.log");
  const p = launch({ ...spec("echo hello-pipe; sleep 0.3"), io: "pipe", logPath: log });
  await collect(p);
  assert.match(await readFile(log, "utf8"), /hello-pipe/);
});
test("pipe 模式 pgid 等于 pid", async () => {
  const p = launch({ ...spec("sleep 30"), io: "pipe" });
  await waitFor(() => groupAlive(p.pid));
  assert.equal(p.pgid, p.pid);
  await stopGroup({ pid: p.pid, pgid: p.pgid, startTime: processIdentity(p.pid)!.startTime });
});
test("pipe 模式 tail 能收到新写入", async () => {
  const log = join(await mkTmpDir(), "t.log");
  const p = launch({ ...spec("for i in 1 2 3; do echo line$i; sleep 0.1; done; sleep 0.2"), io: "pipe", logPath: log });
  const out = await collect(p);
  assert.match(out, /line1/);
  assert.match(out, /line3/);
});
test("pipe 模式不产生 supervisor 侧管道（stdout 直接是文件）", async () => {
  const log = join(await mkTmpDir(), "f.log");
  const p = launch({ ...spec("echo direct; sleep 0.3"), io: "pipe", logPath: log });
  await waitFor(() => existsSync(log) && statSync(log).size > 0);
  // 直接看子进程的 fd 类型：普通文件（tREG）而非 FIFO，才说明 stdout 没被 supervisor 接管
  const lsof = ((): string => {
    try {
      return execFileSync("lsof", ["-p", String(p.pid), "-a", "-d", "1,2", "-Fn", "-Ft"], { encoding: "utf8" });
    } catch {
      return ""; // lsof 不可用时只做退化断言，不让环境差异导致假失败
    }
  })();
  if (lsof !== "") {
    assert.match(lsof, /tREG/);
    assert.doesNotMatch(lsof, /tFIFO/);
  }
  assert.ok(statSync(log).ino > 0);
  await collect(p);
});

test("cwd 不存在时 launch 直接抛可读错误（pty 自己只会静默 exit 1、零输出）", () => {
  const log = join(tmpdir(), `cmddeck-cwd-${randomUUID()}.log`);
  assert.throws(
    () => launch({ argv: ["/bin/sh", "-c", "true"], cwd: join(tmpdir(), "cmddeck-not-here"), env: {}, logPath: log, io: "pty" }),
    /工作目录不存在/,
  );
  // pipe 分支也走同一道检查
  assert.throws(
    () => launch({ argv: ["/bin/sh", "-c", "true"], cwd: join(tmpdir(), "cmddeck-not-here"), env: {}, logPath: log, io: "pipe" }),
    /工作目录不存在/,
  );
});

test("cwd 指向普通文件时也拒绝（否则会在错误的地方静默跑起来）", async () => {
  const file = join(tmpdir(), `cmddeck-file-${randomUUID()}`);
  await writeFile(file, "x", "utf8");
  const log = join(tmpdir(), `cmddeck-cwd-${randomUUID()}.log`);
  assert.throws(
    () => launch({ argv: ["/bin/sh", "-c", "true"], cwd: file, env: {}, logPath: log, io: "pty" }),
    /不是目录/,
  );
});
