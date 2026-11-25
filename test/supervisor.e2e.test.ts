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
test("配置语法错误：进程照常启动，错误经 commands.list 的 configError 报到 UI", async () => {
  const broken = "version: 1\ncommands: [\n";
  const home = await mkTmpHome();
  await writeFile(join(home, "commands.yaml"), broken);
  const { cli, stop } = await startSupervisor(home);
  try {
    const r = await cli.request<any>("commands.list", {});
    // 进程活着才有地方显示错误：界面连不上就只能去翻日志了
    assert.deepEqual(r.commands, []);
    assert.match(String(r.configError), /配置|YAML/);
    // 坏文件一个字节都不许改
    assert.equal(await readFile(join(home, "commands.yaml"), "utf8"), broken);
  } finally { await stop(); }
});
test("commands.yaml 不存在：自动生成最小配置并正常启动", async () => {
  const home = await mkTmpDir();
  const { cli, stop } = await startSupervisor(home);
  try {
    const r = await cli.request<any>("commands.list", {});
    assert.deepEqual(r.commands, []);
    assert.equal(r.configError, null);
    const text = await readFile(join(home, "commands.yaml"), "utf8");
    assert.match(text, /version: 1/);
  } finally { await stop(); }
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
test("kill -9 supervisor 后重启：pty 实例被重启，旧组消失、新 pid 不同", async () => {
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
    // pty 的 master 随 supervisor 一起没了：旧组必须被回收后再起新的
    assert.equal(st.state, "running");
    assert.equal(st.desiredState, "running");
    assert.notEqual(st.pid, pid);                          // 新 pid
    assert.equal(pgrepGroup(pid).length, 0);               // 旧组已消失
    assert.equal(pgrepGroup(st.pgid).length, 1);           // 新组只有一份
  } finally { await second.stop(); }
});
test("优雅 SIGTERM 停机后重启：desiredState=running 的实例被自动恢复", async () => {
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
    // 这条是 desiredState 判据的证伪点：若按 state 判（停机后是 stopped），这里就不会恢复
    assert.equal(st.state, "running");
    assert.equal(st.desiredState, "running");
    assert.notEqual(st.pid, pid);                          // 确实重新起了一份
    assert.equal(pgrepGroup(st.pgid).length, 1);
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
test("残留进程组（身份匹配）：旧组被回收，新实例启动，只剩一份", async () => {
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
      // M1b：pty 的旧 master 已随 supervisor 失效，旧组必须被回收后重新启动
      assert.equal(st.state, "running");
      assert.notEqual(st.pid, orphan.pid);
      assert.equal(pgrepGroup(orphan.pid!).length, 0);     // 旧组已经被收掉
      assert.equal(pgrepGroup(st.pgid).length, 1);         // 同一 profile 只有一份
    } finally { await stop(); }
  } finally {
    if (groupAlive(orphan.pid!)) killGroup(orphan.pid!, "SIGKILL");
  }
});
test("组长已退出但进程组还活着：拒绝启动、且一个信号都不发", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  // 造一个「组长马上退出、子进程留在组里」的进程组：身份校验必然失败，
  // 此时 pgid 可能已被系统复用给无关进程组，杀它等于误杀别人的进程。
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
      // 证伪点一：pty 分支若无条件 killGroup，这里那组进程就没了
      assert.equal(pgrepGroup(leader.pid!).length, 1);
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      // 证伪点二：身份不明时不得启动，否则同一 profile 会变成两份
      assert.notEqual(st.state, "running");
      assert.equal(pgrepGroup(leader.pid!).length, 1);      // 仍然只有原来那一份
      await cli.request("instances.clearResidual", { instanceId: "a/default" });
      assert.equal(pgrepGroup(leader.pid!).length, 1);      // clearResidual 同样不杀
    } finally { await stop(); }
    assert.equal(pgrepGroup(leader.pid!).length, 1);        // 关机也不杀不归自己管的组
  } finally {
    if (groupAlive(leader.pid!)) killGroup(leader.pid!, "SIGKILL");
  }
});
test("desiredState=stopped 的残留组：被回收且 state.json 记录消失", async () => {
  const home = await mkTmpHome({ commands: [{ id: "a", name: "a", cmd: "sleep 300", cwd: "/tmp" }] });
  const orphan = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
  try {
    await waitFor(() => groupAlive(orphan.pid!), 3000);
    await writeFile(join(home, "state.json"), JSON.stringify({
      version: 1,
      instances: { "a/default": {
        pid: orphan.pid, pgid: orphan.pid, io: "pty", desiredState: "stopped", state: "running",
        startedAt: new Date().toISOString(), procStartTime: processIdentity(orphan.pid!)!.startTime,
        command: "x", logPath: null, restarts: 0, lastExit: null, lastError: null } } }));
    const { cli, stop } = await startSupervisor(home);
    try {
      const st = await cli.request<any>("instances.status", { instanceId: "a/default" });
      assert.equal(st.state, "stopped");
      assert.equal(st.pid, null);
      assert.equal(pgrepGroup(orphan.pid!).length, 0);     // 用户要的是停止，残留组被回收
      const persisted = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      assert.equal(persisted.instances["a/default"], undefined); // 回收完的记录不再留着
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
      [{ id: "sleeper", name: "sleeper", profiles: ["default"], group: null, io: "pty", cmd: "sleep 30", cwd: "/tmp" }]);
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
test("pipe 实例接管：supervisor 崩溃后子进程继续写日志，重启后 pid 不变且优雅停机不杀它", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "p", name: "p",
    cmd: "i=0; while true; do i=$((i+1)); echo tick$i; sleep 0.2; done", cwd: "/tmp", io: "pipe" }] });
  const log = join(logHome, "p/default.log");
  let pid = 0;
  const first = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await first.cli.request("instances.start", { instanceId: "p/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "p/default" })).pid;
    await waitFor(() => existsSync(log) && statSync(log).size > 0, 5000);
    first.proc.kill("SIGKILL");                             // supervisor 崩溃
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally { await first.stop(); }

  // 1. 子进程还活着，日志还在写（fd 直连，不依赖 supervisor）
  const sizeAtCrash = statSync(log).size;
  try {
    assert.equal(groupAlive(pid), true);
    await waitFor(() => statSync(log).size > sizeAtCrash, 5000, "崩溃后日志仍在增长");

    // 2. 重启后按 pid + 身份 + 日志 fd 接管：pid 不变、只有一份
    const second = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
    try {
      const st = await second.cli.request<any>("instances.status", { instanceId: "p/default" });
      assert.equal(st.state, "running");
      assert.equal(st.pid, pid);                            // 接管而不是重启
      // 原进程还在组里（组内还有临时的 sleep 子进程，所以不数个数）
      assert.ok(pgrepGroup(pid).includes(String(pid)));
    } finally { await second.stop(); }                      // 优雅停机：接管的组不归它管，不杀

    // 3. 优雅停机不杀接管的组，第三次启动仍然接管到同一个 pid
    assert.equal(groupAlive(pid), true);
    const third = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
    try {
      const st = await third.cli.request<any>("instances.status", { instanceId: "p/default" });
      assert.equal(st.pid, pid);
      assert.equal(st.state, "running");
    } finally { await third.stop(); }
  } finally {
    if (groupAlive(pid)) killGroup(pid, "SIGKILL");
  }
});
test("接管的 pipe 实例可以被用户 stop 掉（不是只清追踪）", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "p", name: "p",
    cmd: "while true; do echo tick; sleep 0.2; done", cwd: "/tmp", io: "pipe" }] });
  let pid = 0;
  const first = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await first.cli.request("instances.start", { instanceId: "p/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "p/default" })).pid;
    await waitFor(() => groupAlive(pid), 5000);
    first.proc.kill("SIGKILL");
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally { await first.stop(); }
  try {
    const second = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
    try {
      const st = await second.cli.request<any>("instances.status", { instanceId: "p/default" });
      assert.equal(st.pid, pid);                            // 先确认接管成功
      // 证伪点：adopt 若不标记归属，stop 只会清追踪、进程组仍在，且 lastError 写假话
      await second.cli.request("instances.stop", { instanceId: "p/default", force: true });
      await waitFor(() => !groupAlive(pid), 5000, "接管实例被 stop 后进程组消失");
      assert.equal(groupAlive(pid), false);
      const after = await second.cli.request<any>("instances.status", { instanceId: "p/default" });
      assert.equal(after.state, "stopped");
      assert.doesNotMatch(after.lastError ?? "", /无法确认.*归属/);   // 归属已校验过，不能写这句话
    } finally { await second.stop(); }
  } finally {
    if (groupAlive(pid)) killGroup(pid, "SIGKILL");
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

test("配置里删掉命令后重启：残留进程被回收，state.json 里的记录消失", async () => {
  const logHome = await mkTmpDir();
  const home = await mkTmpHome({ commands: [{ id: "gone", name: "gone", cmd: "sleep 300", cwd: "/tmp", io: "pipe" }] });
  let pid = 0;
  const first = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  try {
    await first.cli.request("instances.start", { instanceId: "gone/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "gone/default" })).pid;
    await waitFor(async () => {
      const f = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return f.instances["gone/default"]?.pid === pid;
    });
    first.proc.kill("SIGKILL");                              // pipe 子进程会活下来
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally { await first.stop(); }
  try {
    assert.equal(groupAlive(pid), true);                     // 前提：还有残留进程
    // 把命令从配置里删掉
    await writeFile(join(home, "commands.yaml"), JSON.stringify({ version: 1, commands: [] }));
    const second = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
    try {
      assert.equal(pgrepGroup(pid).length, 0);               // 身份匹配 → 回收
      const persisted = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      assert.deepEqual(persisted.instances, {});             // 记录也消失了
    } finally { await second.stop(); }
  } finally {
    if (groupAlive(pid)) killGroup(pid, "SIGKILL");
  }
});

test("cwd 不存在：启动抛可读错误，状态落 failed 而不是卡在 starting", async () => {
  const home = await mkTmpHome({ commands: [{ id: "bad", cmd: "echo hi", cwd: "/definitely/not/here" }] });
  const { cli, stop } = await startSupervisor(home);
  try {
    await assert.rejects(
      () => cli.request("instances.start", { instanceId: "bad/default" }),
      /工作目录不存在/,
    );
    const st = await cli.request<any>("instances.status", { instanceId: "bad/default" });
    assert.equal(st.state, "failed");
    assert.match(String(st.lastError), /工作目录不存在/);
  } finally { await stop(); }
});

test("logs.clear 清空日志文件，之后进程继续写也不留空洞", async () => {
  const logHome = await mkTmpDir();
  // sleep 2 是为了留出「清空」的时间窗口：命令跑完就没有新写入了，测不出截断后能否续写
  const home = await mkTmpHome({ commands: [{ id: "e", name: "e", cmd: "echo one; sleep 2; echo two", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home, { CMDECK_LOG_HOME: logHome });
  const logFile = join(logHome, "e", "default.log");
  try {
    await cli.request("instances.start", { instanceId: "e/default" });
    await waitFor(() => existsSync(logFile), 3000, "日志文件创建");
    await waitFor(async () => (await readFile(logFile, "utf8")).includes("one"), 3000, "写入第一行");

    await cli.request("logs.clear", { instanceId: "e/default" });
    assert.equal(await readFile(logFile, "utf8"), "");

    // append 模式：截断后的新写入落在文件头，不会留下空洞
    await waitFor(async () => (await readFile(logFile, "utf8")).includes("two"), 6000, "清空后继续写入");
    const text = await readFile(logFile, "utf8");
    assert.match(text, /two/);
    assert.doesNotMatch(text, /one/);
  } finally { await stop(); }
});

test("server.shutdown：先回收受管实例再退出，socket 不留给下一次启动", async () => {
  const home = await mkTmpHome({ commands: [{ id: "sleeper", name: "sleeper", cmd: "sleep 30", cwd: "/tmp" }] });
  const { cli, proc, stop } = await startSupervisor(home);
  try {
    await cli.request("instances.start", { instanceId: "sleeper/default" });
    const running = await cli.request<any>("instances.status", { instanceId: "sleeper/default" });
    const pid = running.pid;
    assert.ok(typeof pid === "number");

    // 响应可能在进程退出时被截断，能拿到算拿不到也无所谓
    await cli.request("server.shutdown").catch(() => undefined);
    await waitFor(() => proc.exitCode !== null, 10_000, "supervisor 应该自行退出");

    assert.equal(groupAlive(pid), false);
    assert.equal(existsSync(join(home, "supervisor.sock")), false);
  } finally { await stop(); }
});
