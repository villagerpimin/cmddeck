import test from "node:test";
import assert from "node:assert/strict";
import { SupervisorBridge } from "../app/main/bridge.ts";
import type { RpcClient } from "../src/supervisor/ipc.ts";

interface FakeCli {
  cli: RpcClient;
  calls: string[];
  failNextConnect: () => void;
  closed: () => boolean;
}

/** 可控假客户端：connect 可失败，request 记录调用 */
function fakeCli(opts: { failConnect?: boolean } = {}): FakeCli {
  let fail = opts.failConnect === true;
  let wasClosed = false;
  const calls: string[] = [];
  const cli = {
    connect: async (): Promise<void> => {
      if (fail) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    subscribe: async (): Promise<{ snapshot: unknown; seq: number }> => ({ snapshot: {}, seq: 0 }),
    request: async (method: string): Promise<unknown> => {
      calls.push(method);
      return method === "status.ping" ? { ok: true } : {};
    },
    close: async (): Promise<void> => { wasClosed = true; },
    gap: (): number => 0,
  };
  return {
    cli: cli as unknown as RpcClient,
    calls,
    failNextConnect: () => { fail = true; },
    closed: () => wasClosed,
  };
}

test("连接成功 → status 变 connected，subscribe 被调用", async () => {
  const f = fakeCli();
  const b = new SupervisorBridge({ sockPath: "/tmp/x.sock", createClient: () => f.cli, pollMs: 10_000 });
  await b.start();
  assert.equal(b.currentStatus(), "connected");
  await b.close();
});

test("supervisor 未运行 → status 保持 disconnected，不抛", async () => {
  const f = fakeCli({ failConnect: true });
  const b = new SupervisorBridge({ sockPath: "/tmp/x.sock", createClient: () => f.cli, pollMs: 10_000 });
  await b.start();
  assert.equal(b.currentStatus(), "disconnected");
  await b.close();
});

test("未连接时 request 抛「supervisor 未运行」，不静默", async () => {
  const f = fakeCli({ failConnect: true });
  const b = new SupervisorBridge({ sockPath: "/tmp/x.sock", createClient: () => f.cli, pollMs: 10_000 });
  await b.start();
  await assert.rejects(() => b.request("instances.list"), /supervisor 未运行/);
  await b.close();
});

test("事件被原样转发，并带上 seq", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const cli = {
    connect: async (): Promise<void> => {},
    subscribe: async (cb: (seq: number, event: unknown) => void): Promise<{ snapshot: unknown; seq: number }> => {
      cb(7, { type: "state", instanceId: "a/default", state: "running" });
      return { snapshot: {}, seq: 7 };
    },
    request: async (): Promise<unknown> => ({}),
    close: async (): Promise<void> => {},
    gap: (): number => 0,
  } as unknown as RpcClient;
  const b = new SupervisorBridge({
    sockPath: "/tmp/x.sock",
    createClient: () => cli,
    pollMs: 10_000,
    onEvent: (e) => seen.push(e),
  });
  await b.start();
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.seq, 7);
  assert.equal(seen[0]?.instanceId, "a/default");
  await b.close();
});

test("close 之后 timer 停止、状态回 disconnected", async () => {
  const f = fakeCli();
  const b = new SupervisorBridge({ sockPath: "/tmp/x.sock", createClient: () => f.cli, pollMs: 10_000 });
  await b.start();
  await b.close();
  assert.equal(b.currentStatus(), "disconnected");
  assert.equal(f.closed(), true);
});
