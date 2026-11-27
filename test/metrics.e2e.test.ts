import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { killGroup } from "../src/supervisor/launcher.ts";
import { mkTmpHome, startSupervisor, waitFor } from "./helpers.ts";

const ID = "sleeper/default";

function metricsEvents(events: Array<Record<string, any>>, id: string): Array<Record<string, any>> {
  return events.filter((e) => e.type === "metrics" && e.instanceId === id);
}

test("常驻任务的内存：status 带 memBytes，读数变化时广播 metrics 事件", async () => {
  const home = await mkTmpHome({ commands: [{ id: "sleeper", name: "sleeper", cmd: "sleep 30", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home);
  const events: Array<Record<string, any>> = [];
  try {
    await cli.subscribe((_seq, event) => { events.push(event as Record<string, any>); });
    // 没启动过的实例：没有读数，不是 0
    assert.equal((await cli.request<any>("instances.status", { instanceId: ID })).memBytes, null);

    await cli.request("instances.start", { instanceId: ID });
    // 状态变化触发的补采是 50ms 级的，不必等 5s 周期
    await waitFor(() => metricsEvents(events, ID).length > 0, 5000, "metrics 事件");
    assert.ok(metricsEvents(events, ID).every((e) => typeof e.memBytes === "number" && e.memBytes > 0));

    const st = await cli.request<any>("instances.status", { instanceId: ID });
    assert.equal(typeof st.memBytes, "number");
    assert.ok(st.memBytes > 0);

    await cli.request("instances.stop", { instanceId: ID, force: true });
    // 进程没了读数就该消失，不能挂着上一轮的数字
    assert.equal((await cli.request<any>("instances.status", { instanceId: ID })).memBytes, null);
  } finally {
    await stop();
  }
});

test("进程退出后内存读数被清掉：崩溃的实例不会一直挂着上一轮的数字", async () => {
  const home = await mkTmpHome({ commands: [{ id: "short", name: "short", cmd: "sleep 0.3", cwd: "/tmp" }] });
  const { cli, stop } = await startSupervisor(home);
  const events: Array<Record<string, any>> = [];
  try {
    await cli.subscribe((_seq, event) => { events.push(event as Record<string, any>); });
    await cli.request("instances.start", { instanceId: "short/default" });
    await waitFor(
      async () => (await cli.request<any>("instances.status", { instanceId: "short/default" })).state === "crashed",
      5000,
      "实例退出",
    );
    // crashed 仍保留 pid/pgid 当崩溃现场，但读数必须是 null
    assert.equal((await cli.request<any>("instances.status", { instanceId: "short/default" })).memBytes, null);
    // 界面靠 state 事件把数字抹掉：crashed 那条的 memBytes 必须是 null
    const lastState = events.filter((e) => e.type === "state" && e.instanceId === "short/default").at(-1);
    assert.equal(lastState?.memBytes, null);
  } finally {
    await stop();
  }
});

test("supervisor 崩溃重启后接管的 pipe 实例：启动那一轮采样就有读数", async () => {
  const home = await mkTmpHome({ commands: [{ id: "p", name: "p", cmd: "sleep 30", cwd: "/tmp", io: "pipe" }] });
  const first = await startSupervisor(home);
  let pid = 0;
  try {
    await first.cli.request("instances.start", { instanceId: "p/default" });
    pid = (await first.cli.request<any>("instances.status", { instanceId: "p/default" })).pid;
    // 等记录落盘：接管靠的是 state.json
    await waitFor(async () => {
      const file = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return file.instances["p/default"]?.pid === pid;
    }, 5000, "状态落盘");
    first.proc.kill("SIGKILL");
    await new Promise<void>((r) => first.proc.on("close", () => r()));
  } finally {
    await first.stop();
  }

  const second = await startSupervisor(home);
  try {
    const st = await second.cli.request<any>("instances.status", { instanceId: "p/default" });
    assert.equal(st.state, "running");
    assert.equal(st.pid, pid);                                   // 接管，不是重启出来的新进程
    // 启动时那一轮采样必须覆盖接管来的实例，否则界面要等 5s 才有数字
    assert.equal(typeof st.memBytes, "number");
    assert.ok(st.memBytes > 0);
  } finally {
    await second.stop();
    // 接管的组不归第二个 supervisor 管，自己收尾，别留 30s 的 sleep
    try {
      killGroup(pid, "SIGTERM");
    } catch {
      // 已经自己退出了
    }
  }
});
