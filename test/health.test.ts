import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { HealthDef } from "../src/shared/types.ts";
import { checkHealth } from "../src/supervisor/health.ts";

/** 造一份 HealthDef（schema 的默认值这里手写，避免测试依赖 parseConfig） */
function h(over: Partial<HealthDef> = {}): HealthDef {
  return { type: "none", target: null, intervalMs: 1000, timeoutMs: 500, failures: 3, ...over };
}

/** 起一个 TCP 监听，返回端口与关闭函数 */
async function listenTcp(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = createTcpServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

/** 起一个固定返回 status 的 HTTP 服务 */
async function listenHttp(status: number): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = createHttpServer((_req, res) => {
    res.writeHead(status, { "content-type": "text/plain" });
    res.end("x");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const port = (srv.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test("tcp：端口在监听 → healthy", async () => {
  const s = await listenTcp();
  try {
    const r = await checkHealth(h({ type: "tcp", target: `127.0.0.1:${s.port}`, timeoutMs: 1000 }), process.pid);
    assert.deepEqual(r, { healthy: true });
  } finally {
    await s.close();
  }
});

test("tcp：端口没在监听 → 不健康且 detail 含端口", async () => {
  const s = await listenTcp();
  const port = s.port;
  await s.close(); // 端口已经没人听
  const r = await checkHealth(h({ type: "tcp", target: `127.0.0.1:${port}`, timeoutMs: 300 }), process.pid);
  assert.equal(r.healthy, false);
  assert.match(r.healthy ? "" : r.detail, new RegExp(String(port)));
});

test("http：500 → 不健康且 detail 含状态码", async () => {
  const s = await listenHttp(500);
  try {
    const r = await checkHealth(h({ type: "http", target: `http://127.0.0.1:${s.port}/health`, timeoutMs: 1000 }), process.pid);
    assert.equal(r.healthy, false);
    assert.match(r.healthy ? "" : r.detail, /500/);
  } finally {
    await s.close();
  }
});

test("http：404 也算健康（< 500）", async () => {
  const s = await listenHttp(404);
  try {
    const r = await checkHealth(h({ type: "http", target: `http://127.0.0.1:${s.port}/nope`, timeoutMs: 1000 }), process.pid);
    assert.deepEqual(r, { healthy: true });
  } finally {
    await s.close();
  }
});

test("process：不存在的 pid → 不健康", async () => {
  // macOS 的 pid 上限是 99998，这个值必然不存在
  const r = await checkHealth(h({ type: "process" }), 99999);
  assert.equal(r.healthy, false);
  assert.match(r.healthy ? "" : r.detail, /99999/);
});

test("none：只看进程存活，直接 healthy", async () => {
  assert.deepEqual(await checkHealth(h({ type: "none" }), 99999), { healthy: true });
});
