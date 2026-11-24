import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { groupAlive, processIdentity } from "../src/supervisor/identity.ts";
import { killGroup } from "../src/supervisor/launcher.ts";
import {
  connect,
  mkTmpDir,
  mkTmpHome,
  pgrepGroup,
  runSupervisor,
  spawnMain,
  startSupervisor,
  waitFor,
} from "./helpers.ts";

test("加载 → 启动 → 状态 → 停止", async () => {
  const home = await mkTmpHome({ commands: [{ id: "sleeper", name: "sleeper", cmd: "sleep 30", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    await cli.request("instances.start", { instanceId: "sleeper/default" });
    assert.equal((await cli.request<any>("instances.status", { instanceId: "sleeper/default" })).state, "running");
    await cli.request("instances.stop", { instanceId: "sleeper/default", force: true });
    assert.equal((await cli.request<any>("instances.status", { instanceId: "sleeper/default" })).state, "stopped");
  } finally { await stop(); }
});
test("配置语法错误：exit 1，stderr 含路径与 ConfigError", async () => {
  const home = await mkTmpHome();
  await writeFile(join(home, "commands.yaml"), "version: 1\ncommands: [\n");
  const r = await runSupervisor(home);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /commands\.yaml/);
  assert.match(r.stderr, /ConfigError|配置/);
});
test("commands.yaml 不存在：exit 1，stderr 含 ENOENT 与路径", async () => {
  const r = await runSupervisor(await mkTmpDir());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ENOENT/);
  assert.match(r.stderr, /commands\.yaml/);
});
test("io: pipe 命令能启动，输出由子进程直连写入日志文件", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "p", name: "p",
    cmd: "for i in 1 2 3; do echo pipe$i; sleep 0.1; done; sleep 5", cwd: "/tmp", io: "pipe" }] });
  const { cli, stop } = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await cli.request("instances.start", { instanceId: "p/default" });
    const log = join(logHome, "p/default.log");
    await waitFor(async () => existsSync(log) && (await readFile(log, "utf8")).includes("pipe3"), 5000);
    assert.equal((await cli.request<any>("instances.status", { instanceId: "p/default" })).state, "running");
    const tail = await cli.request<any>("logs.tail", { instanceId: "p/default" });
    assert.match(Buffer.from(tail.data, "base64").toString(), /pipe1/);
    await cli.request("instances.stop", { instanceId: "p/default", force: true });
  } finally { await stop(); }
});
test("两个 supervisor 并发启动：输家 exit 0，只有一个进程组", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 30", cwd: "/tmp" }] });
  const first = await startSupervisor(home);
  try {
    const second = spawnMain(home);
    const code = await new Promise<number | null>((r) => second.on("close", (c) => r(c)));
    assert.equal(code, 0);
    await first.cli.request("instances.start", { instanceId: "a/default" });
    const st = await first.cli.request<any>("instances.status", { instanceId: "a/default" });
    assert.equal(pgrepGroup(st.pgid).length, 1);
  } finally { await first.stop(); }
});
test("SIGTERM 不写 desiredState：停进程但意图保留", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const { cli, proc, stop } = await startSupervisor(home);
  try {
    await cli.request("instances.start", { instanceId: "a/default" });
    const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
    await waitFor(async () => {
      const f = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return f.instances["a/default"]?.pid === st.pid;
    });
    proc.kill("SIGTERM");
    const code = await new Promise<number | null>((r) => proc.on("close", r));
    assert.equal(code, 0);                                 // 优雅停机是成功退出，launchd 才不会判成崩溃
    const persisted = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
    assert.equal(persisted.instances["a/default"].desiredState, "running");
    assert.equal(persisted.instances["a/default"].state, "stopped");
    assert.equal(pgrepGroup(st.pgid).length, 0);
  } finally { await stop(); }
});
test("kill -9 supervisor 后重启：running 记录被标 crashed 且 pid 清空", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const first = await startSupervisor(home);
  let pid = 0;
  try {
    await first.cli.request("instances.start", { instanceId: "a/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "a/default" })).pid;
    await waitFor(async () => {
      const f = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return f.instances["a/default"]?.pid === pid;
    });
    first.proc.kill("SIGKILL");                            // 崩溃，不是优雅停机
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally { await first.stop(); }
  const second = await startSupervisor(home);
  try {
    const st = await second.cli.request<any>("instances.status", { instanceId: "a/default" });
    assert.equal(st.state, "crashed");
    assert.equal(st.pid, null);
    assert.equal(st.desiredState, "running");
  } finally { await second.stop(); }
});
test("优雅 SIGTERM 停机后重启：desiredState=running 的记录被标 crashed", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const first = await startSupervisor(home);
  let pid = 0;
  try {
    await first.cli.request("instances.start", { instanceId: "a/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "a/default" })).pid;
    await waitFor(async () => {
      const f = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return f.instances["a/default"]?.pid === pid;
    });
    first.proc.kill("SIGTERM");
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally { await first.stop(); }
  const persisted = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
  assert.equal(persisted.instances["a/default"].state, "stopped");        // 停机那一刻确实停了
  assert.equal(persisted.instances["a/default"].desiredState, "running"); // 意图保留
  const second = await startSupervisor(home);
  try {
    const st = await second.cli.request<any>("instances.status", { instanceId: "a/default" });
    // 这条是 desiredState 判据的唯一证伪点：若按 state 判，这里会得到 stopped
    assert.equal(st.state, "crashed");
    assert.equal(st.pid, null);
    assert.equal(st.desiredState, "running");
  } finally { await second.stop(); }
});
test("用户 stop 后重启：记录保持 stopped，不被误标 crashed", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const first = await startSupervisor(home);
  try {
    await first.cli.request("instances.start", { instanceId: "a/default" });
    await first.cli.request("instances.stop", { instanceId: "a/default" });
  } finally { await first.stop(); }
  const second = await startSupervisor(home);
  try {
    const st = await second.cli.request<any>("instances.status", { instanceId: "a/default" });
    assert.equal(st.state, "stopped");                     // desiredState 是 stopped，不该标 crashed
    assert.equal(st.desiredState, "stopped");
  } finally { await second.stop(); }
});
test("实例输出经 IPC 推给订阅者，logs.tail 能读到历史", async () => {
  const home = await mkTmpHome({ commands: [{ id: "echoer", name: "echoer", cmd: "echo hello-log",
    cwd: "/tmp", kind: "task", restart: { policy: "never" } }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    const logs: string[] = [];
    await cli.subscribe((_, e) => { if (e.type === "log") logs.push(Buffer.from(e.data, "base64").toString()); });
    await cli.request("instances.start", { instanceId: "echoer/default" });
    await waitFor(() => logs.join("").includes("hello-log"), 5000);
    const tail = await cli.request<any>("logs.tail", { instanceId: "echoer/default" });
    assert.match(Buffer.from(tail.data, "base64").toString(), /hello-log/);
    assert.ok(tail.offset > 0);
  } finally { await stop(); }
});
test("检测到残留进程组：保留 pid/pgid 标 crashed、拒绝 start、不杀那组进程", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  // 手工造一个「上个 supervisor 留下但没死」的进程组，并伪造 state.json 指向它
  const orphan = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
  const id = processIdentity(orphan.pid!)!;
  try {
    await writeFile(join(home, "state.json"), JSON.stringify({
      version: 1,
      instances: { "a/default": {
        pid: orphan.pid, pgid: orphan.pid, io: "pty", desiredState: "running", state: "running",
        startedAt: new Date().toISOString(), procStartTime: id.startTime,
        command: "/bin/zsh -lc sleep 300", logPath: null, restarts: 0, lastExit: null, lastError: null } } }));
    const { cli, stop } = await startSupervisor(home);
    try {
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      assert.equal(st.state, "crashed");
      assert.equal(st.pid, orphan.pid);                    // 保留，没被清空
      assert.match(st.lastError ?? "", /残留进程组/);
      await assert.rejects(cli.request("instances.start", { instanceId: "a/default" }), /残留进程组/);
      assert.equal(pgrepGroup(orphan.pid!).length, 1);      // 那组进程还在，M1a 没杀它
    } finally { await stop(); }                       // 关机流程不得杀掉不归自己管的组
    assert.equal(pgrepGroup(orphan.pid!).length, 1);  // 关机之后那组进程仍然活着
  } finally {
    if (groupAlive(orphan.pid!)) killGroup(orphan.pid!, "SIGKILL");
  }
});
test("组长已退出但进程组还活着：仍然拒绝 start", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  // 造一个「组长马上退出、子进程留在组里」的进程组
  const leader = spawn("/bin/sh", ["-c", "sleep 300 & exit 0"], { detached: true, stdio: "ignore" });
  const startTime = processIdentity(leader.pid!)!.startTime;
  await new Promise<void>((r) => leader.on("close", () => r()));
  try {
    await waitFor(() => pgrepGroup(leader.pid!).length === 1, 3000);
    await writeFile(join(home, "state.json"), JSON.stringify({
      version: 1,
      instances: { "a/default": {
        pid: leader.pid, pgid: leader.pid, io: "pty", desiredState: "running", state: "running",
        startedAt: new Date().toISOString(), procStartTime: startTime,
        command: "sleep 300 &", logPath: null, restarts: 0, lastExit: null, lastError: null } } }));
    const { cli, stop } = await startSupervisor(home);
    try {
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      assert.equal(st.state, "crashed");
      assert.equal(st.pgid, leader.pid);                 // 组长死了但组还在 → 必须保留 pgid
      // 这条是「守卫不看组长身份」的唯一证伪点：若实现要求 matchesIdentity 为真，这里会放行
      await assert.rejects(cli.request("instances.start", { instanceId: "a/default" }), /残留进程组/);
      assert.equal(pgrepGroup(leader.pid!).length, 1);
    } finally { await stop(); }
    assert.equal(pgrepGroup(leader.pid!).length, 1);      // 关机也不得杀掉它
  } finally {
    if (groupAlive(leader.pid!)) killGroup(leader.pid!, "SIGKILL");
  }
});
test("clearResidual 之后可以重新 start，旧进程组保持不动", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const orphan = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
  try {
    await waitFor(() => groupAlive(orphan.pid!), 3000);
    await writeFile(join(home, "state.json"), JSON.stringify({
      version: 1,
      instances: { "a/default": {
        pid: orphan.pid, pgid: orphan.pid, io: "pty", desiredState: "running", state: "running",
        startedAt: new Date().toISOString(), procStartTime: processIdentity(orphan.pid!)!.startTime,
        command: "x", logPath: null, restarts: 0, lastExit: null, lastError: null } } }));
    const { cli, stop } = await startSupervisor(home);
    try {
      await assert.rejects(cli.request("instances.start", { instanceId: "a/default" }), /残留进程组/);
      await cli.request("instances.clearResidual", { instanceId: "a/default" });
      await cli.request("instances.start", { instanceId: "a/default" });
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      assert.equal(st.state, "running");
      assert.equal(groupAlive(orphan.pid!), true);         // 旧组没被动过
      await cli.request("instances.stop", { instanceId: "a/default", force: true });
    } finally { await stop(); }
  } finally {
    if (groupAlive(orphan.pid!)) killGroup(orphan.pid!, "SIGKILL");
  }
});
test("restart：旧进程组被清掉，新 pid 不同", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    await cli.request("instances.start", { instanceId: "a/default" });
    const before = await cli.request<any>("instances.status", { instanceId: "a/default" });
    await cli.request("instances.restart", { instanceId: "a/default" });
    await waitFor(async () =>
      (await cli.request<any>("instances.status", { instanceId: "a/default" })).state === "running");
    const after = await cli.request<any>("instances.status", { instanceId: "a/default" });
    assert.notEqual(after.pid, before.pid);
    assert.equal(pgrepGroup(before.pgid).length, 0);        // 旧组已清
    assert.equal(pgrepGroup(after.pgid).length, 1);
  } finally { await stop(); }
});
test("commands.list 返回命令与 profile", async () => {
  const home = await mkTmpHome({ commands: [{ id: "sleeper", name: "sleeper", cmd: "sleep 30", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    const r = await cli.request<any>("commands.list");
    assert.deepEqual(r.commands,
      [{ id: "sleeper", name: "sleeper", profiles: ["default"], group: null, io: "pty" }]);
  } finally { await stop(); }
});
test("defaults.env 与 {env:NAME} 在真实启动里都生效", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({
    defaults: { shell: ["/bin/zsh", "-lc"], env: { D: "dv" } },
    commands: [{ id: "e", name: "e", cmd: "echo D=$D P={env:PATH}",
      cwd: "/tmp", kind: "task", restart: { policy: "never" } }],
  });
  const { cli, stop } = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await cli.request("instances.start", { instanceId: "e/default" });
    const log = join(logHome, "e/default.log");
    await waitFor(async () => existsSync(log) && (await readFile(log, "utf8")).includes("D=dv"), 5000);
    const text = await readFile(log, "utf8");
    assert.match(text, /D=dv/);                 // defaults.env 合进了 command.env
    assert.doesNotMatch(text, /P=''/);          // {env:PATH} 解析出了真实值
  } finally { await stop(); }
});
test("同一命令两个 profile：各自独立启停，日志分开", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "multi", name: "multi", cmd: "sleep 300", cwd: "/tmp",
    profiles: [{ id: "a", name: "A" }, { id: "b", name: "B" }] }] });
  const { cli, stop } = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    const list = await cli.request<any>("commands.list");
    assert.deepEqual(list.commands[0].profiles, ["a", "b"]);
    await cli.request("instances.start", { instanceId: "multi/a" });
    await cli.request("instances.start", { instanceId: "multi/b" });
    const a = await cli.request<any>("instances.status", { instanceId: "multi/a" });
    const b = await cli.request<any>("instances.status", { instanceId: "multi/b" });
    assert.notEqual(a.pid, b.pid);                        // 两个 profile = 两个独立进程组
    assert.equal(pgrepGroup(a.pgid).length, 1);
    assert.equal(pgrepGroup(b.pgid).length, 1);
    assert.equal(existsSync(join(logHome, "multi/a.log")), true);
    assert.equal(existsSync(join(logHome, "multi/b.log")), true);
    await cli.request("instances.stop", { instanceId: "multi/a", force: true });
    assert.equal((await cli.request<any>("instances.status", { instanceId: "multi/b" })).state, "running");
    await cli.request("instances.stop", { instanceId: "multi/b", force: true });
  } finally { await stop(); }
});
test("残留组上的 stop 只清追踪，不发信号，关机也不杀", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const orphan = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
  try {
    await waitFor(() => groupAlive(orphan.pid!), 3000);
    await writeFile(join(home, "state.json"), JSON.stringify({
      version: 1,
      instances: { "a/default": {
        pid: orphan.pid, pgid: orphan.pid, io: "pty", desiredState: "running", state: "crashed",
        startedAt: new Date().toISOString(), procStartTime: processIdentity(orphan.pid!)!.startTime,
        command: "x", logPath: null, restarts: 0, lastExit: null, lastError: null } } }));
    const { cli, stop } = await startSupervisor(home);
    try {
      await cli.request("instances.stop", { instanceId: "a/default" });   // 只清追踪，不杀
      assert.equal(pgrepGroup(orphan.pid!).length, 1);
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      assert.equal(st.pid, null);
      assert.match(st.lastError ?? "", /无法确认.*归属/);
    } finally { await stop(); }
    assert.equal(pgrepGroup(orphan.pid!).length, 1);       // 关机也不杀
  } finally {
    if (groupAlive(orphan.pid!)) killGroup(orphan.pid!, "SIGKILL");
  }
});
test("一次性命令跑完为 stopped，exitCode 为 0", async () => {
  const home = await mkTmpHome({ commands: [{ id: "once", name: "once", cmd: "echo done", cwd: "/tmp",
    kind: "task", restart: { policy: "never" } }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    await cli.request("instances.start", { instanceId: "once/default" });
    await waitFor(async () => (await cli.request<any>("instances.status", { instanceId: "once/default" })).state === "stopped");
    assert.equal((await cli.request<any>("instances.status", { instanceId: "once/default" })).exitCode, 0);
  } finally { await stop(); }
});
test("日志落到 CMDECK_LOG_HOME/<cmd>/<profile>.log 且非空", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "echo hello", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await cli.request("instances.start", { instanceId: "a/default" });
    const log = join(logHome, "a/default.log");
    await waitFor(() => existsSync(log) && statSync(log).size > 0);
    assert.match(await readFile(log, "utf8"), /hello/);
  } finally { await stop(); }
});
test("断线重连后快照反映期间变更，seq 递增", async () => {
  const home = await mkTmpHome({ commands: [{ id: "sleeper", name: "sleeper", cmd: "sleep 30", cwd: "/tmp" }] });
  const { stop } = await startSupervisor(home);
  try {
    const a = await connect(home);
    const first = await a.subscribe(() => {});
    await a.request("instances.start", { instanceId: "sleeper/default" });
    await a.close();
    const b = await connect(home);
    const second = await b.subscribe(() => {});
    assert.equal(second.snapshot.instances["sleeper/default"].state, "running");
    assert.ok(second.seq > first.seq);
    await b.request("instances.stop", { instanceId: "sleeper/default", force: true });
    await b.close();
  } finally { await stop(); }
});
test("残留 socket 不影响后续启动", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 30", cwd: "/tmp" }] });
  await writeFile(join(home, "supervisor.sock"), "stale");
  const { cli, stop } = await startSupervisor(home);
  try { assert.equal((await cli.request<any>("status.ping")).ok, true); } finally { await stop(); }
});
