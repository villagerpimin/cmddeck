import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SupervisorProcess } from "../app/main/supervisor-process.ts";

/** 探测 socket 上是否有人在监听；测试里用来等子进程就绪 */
function canConnect(sockPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(sockPath);
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => { done(true); });
    sock.once("error", () => { done(false); });
    sock.setTimeout(timeoutMs, () => { done(false); });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/**
 * 假 supervisor：监听 unix socket、按 NDJSON 回最小响应、收到 SIGTERM 或
 * server.shutdown 就干净退出。真 supervisor 依赖构建产物与完整配置，
 * 单测里用这个替身更快也更稳。
 */
const FAKE_SUPERVISOR = `
const { createServer } = require("node:net");
const server = createServer((s) => {
  let buf = "";
  s.on("data", (d) => {
    buf += d.toString();
    let cut;
    while ((cut = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, cut);
      buf = buf.slice(cut + 1);
      let req;
      try { req = JSON.parse(line); } catch { continue; }
      if (req.method === "server.shutdown") {
        s.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } }) + "\\n");
        setTimeout(() => { server.close(() => process.exit(0)); }, 20);
        continue;
      }
      s.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "no method" } }) + "\\n");
    }
  });
});
server.listen(process.env.FAKE_SOCK);
process.on("SIGTERM", () => { server.close(() => process.exit(0)); });
`;

interface Fixture {
  dir: string;
  sockPath: string;
  entryPath: string;
  logPath: string;
}

async function makeFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "cmddeck-sup-"));
  const entryPath = join(dir, "fake-supervisor.cjs");
  await writeFile(entryPath, FAKE_SUPERVISOR, "utf8");
  const sockPath = join(dir, "s.sock");
  // 假 supervisor 从环境变量拿监听路径；SupervisorProcess 会透传 process.env
  process.env.FAKE_SOCK = sockPath;
  return { dir, sockPath, entryPath, logPath: join(dir, "sup.log") };
}

function makeLauncher(f: Fixture): SupervisorProcess {
  return new SupervisorProcess({
    sockPath: f.sockPath,
    entryPath: f.entryPath,
    logPath: f.logPath,
    startTimeoutMs: 5000,
  });
}

test("start() 拉起进程并等到 socket 可连，stop() 让它优雅退出", async () => {
  const f = await makeFixture();
  const p = makeLauncher(f);
  try {
    assert.equal(await p.start(), true);
    assert.notEqual(p.managedPid, null);
    assert.equal(await canConnect(f.sockPath), true);
    assert.equal(p.error, null);

    assert.equal(await p.stop(), true);
    assert.equal(p.managedPid, null);
    // 退出后 socket 没人监听了
    assert.equal(await canConnect(f.sockPath), false);
  } finally {
    await p.stop().catch(() => {});
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("已经在跑时 start() 返回 false，且不会多起一个进程", async () => {
  const f = await makeFixture();
  const p = makeLauncher(f);
  try {
    assert.equal(await p.start(), true);
    const pid = p.managedPid;

    // 第二次：socket 已可连，直接返回 false，pid 不变
    assert.equal(await p.start(), false);
    assert.equal(p.managedPid, pid);
  } finally {
    await p.stop().catch(() => {});
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("别人起的 supervisor：不重复拉起，也不能被 stop()", async () => {
  const f = await makeFixture();
  // 外部先起一个，模拟 launchd / 手动在终端里跑的那种
  const external = spawn(process.execPath, [f.entryPath], {
    env: { ...process.env, FAKE_SOCK: f.sockPath },
    stdio: "ignore",
  });
  const p = makeLauncher(f);
  try {
    // 等外部那个真的开始监听
    for (let i = 0; i < 40; i++) {
      if (await canConnect(f.sockPath)) break;
      await sleep(50);
    }
    assert.equal(await canConnect(f.sockPath), true);

    assert.equal(await p.start(), false);        // 不拉起
    assert.equal(p.managedPid, null);            // 也没「认领」它
    assert.equal(await p.stop(), false);         // 因此无权停止

    // 外部进程必须还活着：一个信号都不该发出去
    assert.equal(external.exitCode, null);
    assert.equal(await canConnect(f.sockPath), true);
  } finally {
    external.kill("SIGTERM");
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("dispose() 只解绑引用，不会杀掉已拉起的进程（GUI 退出不能带走常驻任务）", async () => {
  const f = await makeFixture();
  const p = makeLauncher(f);
  let pid: number | null = null;
  try {
    assert.equal(await p.start(), true);
    pid = p.managedPid;
    assert.notEqual(pid, null);

    p.dispose();
    assert.equal(p.managedPid, null);            // 不再认领
    await sleep(200);

    // 进程照跑：dispose 之后 socket 依然可连
    assert.equal(await canConnect(f.sockPath), true);
  } finally {
    if (pid !== null) {
      try { process.kill(pid, "SIGTERM"); } catch { /* 已经退出 */ }
    }
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("入口不存在时报可读错误，而不是抛异常", async () => {
  const f = await makeFixture();
  const p = new SupervisorProcess({
    sockPath: f.sockPath,
    entryPath: join(f.dir, "does-not-exist.js"),
    logPath: f.logPath,
    startTimeoutMs: 3000,
  });
  try {
    assert.equal(await p.start(), false);
    assert.notEqual(p.error, null);
    assert.match(p.error ?? "", /退出|超时|ENOENT/);
  } finally {
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("restart() 自己拉起的：换新进程，socket 仍可连", async () => {
  const f = await makeFixture();
  const p = makeLauncher(f);
  try {
    assert.equal(await p.start(), true);
    const first = p.managedPid;
    assert.notEqual(first, null);

    assert.equal(await p.restart(), true);
    assert.notEqual(p.managedPid, null);
    assert.notEqual(p.managedPid, first);
    assert.equal(await canConnect(f.sockPath), true);
    assert.equal(p.error, null);
  } finally {
    await p.stop().catch(() => {});
    await rm(f.dir, { recursive: true, force: true });
  }
});

test("restart() 别人拉起的：先 server.shutdown 让它退出，再由本进程拉起", async () => {
  const f = await makeFixture();
  const external = spawn(process.execPath, [f.entryPath], {
    env: { ...process.env, FAKE_SOCK: f.sockPath },
    stdio: "ignore",
  });
  const p = makeLauncher(f);
  try {
    for (let i = 0; i < 40; i++) {
      if (await canConnect(f.sockPath)) break;
      await sleep(50);
    }
    assert.equal(await canConnect(f.sockPath), true);
    assert.equal(p.managedPid, null);          // 不是自己拉起的
    assert.equal(await p.stop(), false);       // 也就不能直接 stop

    assert.equal(await p.restart(), true);
    assert.notEqual(p.managedPid, null);       // 重启后由本进程拉起
    assert.equal(await canConnect(f.sockPath), true);

    // 外部那个确实退出了
    for (let i = 0; i < 40; i++) {
      if (external.exitCode !== null) break;
      await sleep(50);
    }
    assert.notEqual(external.exitCode, null);
  } finally {
    try { external.kill("SIGTERM"); } catch { /* 已退出 */ }
    await p.stop().catch(() => {});
    await rm(f.dir, { recursive: true, force: true });
  }
});
