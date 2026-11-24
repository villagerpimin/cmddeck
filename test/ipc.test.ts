import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient, RpcServer, parseLines } from "../src/supervisor/ipc.ts";
import { fixture, mkTmpDir, waitFor } from "./helpers.ts";

test("request/response 往返", async () => {
  const { cli, close } = await fixture({ ping: async () => "pong" });
  assert.equal(await cli.request("ping"), "pong");
  await close();
});
test("未知方法返回 -32601", async () => {
  const { cli, close } = await fixture({});
  await assert.rejects(cli.request("nope"), (e: any) => e.code === -32601);
  await close();
});
test("handler 抛错转成 -32603 且 message 透传", async () => {
  const { cli, close } = await fixture({ boom: async () => { throw new Error("炸了"); } });
  await assert.rejects(cli.request("boom"), (e: any) => e.code === -32603 && /炸了/.test(e.message));
  await close();
});
test("subscribe 返回快照与当前 seq", async () => {
  const { srv, cli, close } = await fixture({ subscribe: async () => ({ instances: {} }) });
  srv.broadcast({ type: "state" });
  const { snapshot, seq } = await cli.subscribe(() => {});
  assert.deepEqual(snapshot, { instances: {} });
  assert.equal(seq, 1);
  await close();
});
test("客户端检测 seq 跳号并给出 gap 计数", async () => {
  const { srv, cli, close } = await fixture({ subscribe: async () => ({}) });
  const seen: number[] = [];
  await cli.subscribe((s) => seen.push(s));
  srv.broadcast({ type: "state" });
  srv.broadcast({ type: "state" });
  srv.broadcastDropped();          // 只递增 seq，不投递
  srv.broadcast({ type: "state" });
  await waitFor(() => seen.includes(4));
  assert.equal(cli.gap(), 1);
  await close();
});
test("log 事件带 stream/offset/base64", async () => {
  const { srv, cli, close } = await fixture({ subscribe: async () => ({}) });
  let got: any;
  await cli.subscribe((_, e) => { if (e.type === "log") got = e; });
  srv.broadcast({ type: "log", instanceId: "a/default", stream: "stdout", offset: 12,
    data: Buffer.from("hi").toString("base64") });
  await waitFor(() => !!got);
  assert.equal(got.offset, 12);
  assert.equal(Buffer.from(got.data, "base64").toString(), "hi");
  await close();
});
test("listen 覆盖残留 socket 文件", async () => {
  const sock = join(await mkTmpDir(), "s.sock");
  await writeFile(sock, "stale");                 // 不是真 socket，模拟死掉留下的垃圾
  const srv = new RpcServer({ ping: async () => "pong" });
  await srv.listen(sock);
  const cli = new RpcClient(sock);
  await cli.connect();
  assert.equal(await cli.request("ping"), "pong");
  await cli.close(); await srv.close();
});
test("socket 文件权限为 0600", async () => {
  const { sock, close } = await fixture({});
  assert.equal(statSync(sock).mode & 0o777, 0o600);
  await close();
});
test("parseLines 能拼跨 chunk 的半截帧", () => {
  const a = parseLines('{"a":1}\n{"b"');
  assert.deepEqual(a.messages, [{ a: 1 }]);
  assert.equal(a.rest, '{"b"');
  const b = parseLines(a.rest + ":2}\n");
  assert.deepEqual(b.messages, [{ b: 2 }]);
  assert.equal(b.rest, "");
});
