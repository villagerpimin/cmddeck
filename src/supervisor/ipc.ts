import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { dirname } from "node:path";

/** 一个 handler：params 由请求方给，返回值会被包成 JSON-RPC result */
export type RpcHandlers = Record<string, (params: any) => Promise<unknown>>;

/** 单条连接的服务端状态 */
interface Conn {
  buf: string;
  subscribed: boolean;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * NDJSON 切帧：按 \n 切开，最后一段（可能是半截帧）留作 rest。
 * 空行忽略；非法 JSON 会抛，由调用方决定丢弃还是断开。
 */
export function parseLines(buf: string): { messages: any[]; rest: string } {
  const parts = buf.split("\n");
  const rest = parts.pop() ?? "";
  const messages: any[] = [];
  for (const line of parts) {
    const text = line.trim();
    if (text === "") continue;
    messages.push(JSON.parse(text));
  }
  return { messages, rest };
}

/**
 * Unix socket 上的 JSON-RPC 服务端（NDJSON）。
 *
 * `listen()` 里的 unlink 是设计决定：调用它的前提是已持有 supervisor.lock，
 * 所以那个残留 socket 必定属于一个已死的实例，可以放心先删后建。
 *
 * seq 是服务端单调递增整数：broadcast 与 broadcastDropped 都 ++，只有 broadcast 投递。
 * 客户端据此发现跳号并重新订阅拿快照。
 */
export class RpcServer {
  private readonly handlers: RpcHandlers;
  private readonly conns = new Map<Socket, Conn>();
  private server: Server | null = null;
  private sockPath: string | null = null;
  private seqValue = 0;

  constructor(handlers: RpcHandlers) {
    this.handlers = handlers;
  }

  /** unlink 残留 → listen → chmod 0600 */
  async listen(sockPath: string): Promise<void> {
    mkdirSync(dirname(sockPath), { recursive: true });
    try {
      unlinkSync(sockPath);
    } catch (err) {
      if (!isEnoent(err)) throw err;
    }
    const server = createServer((socket) => this.handleConnection(socket));
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error): void => {
        server.off("error", onError);
        rejectListen(err);
      };
      server.once("error", onError);
      server.listen(sockPath, () => {
        server.off("error", onError);
        resolveListen();
      });
    });
    this.server = server;
    this.sockPath = sockPath;
    // 只有本用户可读写；鉴权靠文件权限，不监听 TCP
    chmodSync(sockPath, 0o600);
  }

  /** 递增 seq 并投递给所有已订阅的连接 */
  broadcast(event: Record<string, unknown>): void {
    this.seqValue += 1;
    const params = { seq: this.seqValue, ...event };
    const line = `${JSON.stringify({ jsonrpc: "2.0", method: "events", params })}\n`;
    for (const [socket, conn] of this.conns) {
      if (!conn.subscribed || socket.destroyed) continue;
      socket.write(line);
    }
  }

  /** 只递增 seq、不投递：让客户端看见跳号后自己重新订阅 */
  broadcastDropped(): void {
    this.seqValue += 1;
  }

  /** 当前 seq（供测试/诊断） */
  seq(): number {
    return this.seqValue;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server !== null) {
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        // 先断开所有连接，否则 server.close 的回调要等连接自行结束
        for (const socket of this.conns.keys()) socket.destroy();
        this.conns.clear();
      });
    }
    const sockPath = this.sockPath;
    this.sockPath = null;
    if (sockPath !== null) {
      try {
        unlinkSync(sockPath);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    }
  }

  private handleConnection(socket: Socket): void {
    const conn: Conn = { buf: "", subscribed: false };
    this.conns.set(socket, conn);
    // setEncoding 保证多字节字符不会被 chunk 边界切断
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string | Buffer) => {
      conn.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let parsed: { messages: any[]; rest: string };
      try {
        parsed = parseLines(conn.buf);
      } catch {
        // 坏帧：丢弃缓冲，不让一行垃圾打死整条连接
        conn.buf = "";
        return;
      }
      conn.buf = parsed.rest;
      for (const msg of parsed.messages) void this.handleMessage(socket, conn, msg);
    });
    socket.on("error", () => {
      this.conns.delete(socket);
    });
    socket.on("close", () => {
      this.conns.delete(socket);
    });
  }

  /** 处理一条请求：未知方法 -32601，handler 抛错 -32603（message 透传） */
  private async handleMessage(socket: Socket, conn: Conn, msg: any): Promise<void> {
    if (msg === null || typeof msg !== "object") return;
    const method = msg.method;
    if (typeof method !== "string" || msg.id === undefined || msg.id === null) return;
    const id = msg.id;
    const handler = this.handlers[method];
    if (handler === undefined) {
      this.send(socket, { jsonrpc: "2.0", id, error: { code: -32601, message: `未知方法 ${method}` } });
      return;
    }
    try {
      const result = await handler(msg.params ?? {});
      if (method === "subscribe") {
        // 快照与当前 seq 一起回：客户端据此把本地状态复位，此后只收增量事件
        conn.subscribed = true;
        this.send(socket, { jsonrpc: "2.0", id, result: { snapshot: result, seq: this.seqValue } });
        return;
      }
      this.send(socket, { jsonrpc: "2.0", id, result });
    } catch (err) {
      this.send(socket, { jsonrpc: "2.0", id, error: { code: -32603, message: errorMessage(err) } });
    }
  }

  private send(socket: Socket, message: Record<string, unknown>): void {
    if (socket.destroyed) return;
    socket.write(`${JSON.stringify(message)}\n`);
  }
}

/** 一条客户端连接上的未决请求 */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/**
 * JSON-RPC 客户端。
 * `gap()` 累计发现的跳号数量：客户端发现跳号应当丢弃本地状态并重新 subscribe，
 * 服务端不重放事件。
 */
export class RpcClient {
  private readonly sockPath: string;
  private socket: Socket | null = null;
  private buf = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners: Array<(seq: number, event: any) => void> = [];
  private lastSeq = 0;
  private gapCount = 0;
  private subscribed = false;

  constructor(sockPath: string) {
    this.sockPath = sockPath;
  }

  async connect(): Promise<void> {
    if (this.socket !== null) return;
    const socket = createConnection(this.sockPath);
    socket.setEncoding("utf8");
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const onError = (err: Error): void => {
        cleanup();
        socket.destroy();
        rejectConnect(err);
      };
      const onConnect = (): void => {
        cleanup();
        resolveConnect();
      };
      const cleanup = (): void => {
        socket.off("error", onError);
        socket.off("connect", onConnect);
      };
      socket.once("error", onError);
      socket.once("connect", onConnect);
    });
    this.socket = socket;
    socket.on("data", (chunk: string | Buffer) => {
      this.onData(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    socket.on("error", (err: Error) => {
      this.failAll(err);
    });
    socket.on("close", () => {
      this.socket = null;
      this.failAll(new Error("连接已关闭"));
    });
  }

  /** 发一次请求并等响应；error 转成带 code 的 Error */
  request<T>(method: string, params?: unknown): Promise<T> {
    const socket = this.socket;
    if (socket === null || socket.destroyed) {
      return Promise.reject(new Error("尚未连接到 supervisor"));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<T>((resolveRequest, rejectRequest) => {
      this.pending.set(id, {
        resolve: resolveRequest as (value: unknown) => void,
        reject: rejectRequest,
      });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** 订阅：先拿快照与当前 seq，之后每个事件都回调 (seq, event) */
  async subscribe(
    cb: (seq: number, event: any) => void,
    sinceSeq?: number,
  ): Promise<{ snapshot: any; seq: number }> {
    this.listeners.push(cb);
    const res = await this.request<{ snapshot: any; seq: number }>("subscribe", { sinceSeq });
    this.subscribed = true;
    // 以快照对应的 seq 为基准重新计数：跳号只针对本次订阅之后的事件
    this.lastSeq = res.seq;
    this.gapCount = 0;
    return res;
  }

  /** 累计跳号数量（收到 seq 不连续的事件时增加） */
  gap(): number {
    return this.gapCount;
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    this.subscribed = false;
    if (socket !== null && !socket.destroyed) {
      await new Promise<void>((resolveClose) => {
        socket.once("close", () => resolveClose());
        socket.destroy();
      });
    }
    this.failAll(new Error("客户端已关闭"));
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let parsed: { messages: any[]; rest: string };
    try {
      parsed = parseLines(this.buf);
    } catch {
      this.buf = "";
      return;
    }
    this.buf = parsed.rest;
    for (const msg of parsed.messages) this.dispatch(msg);
  }

  private dispatch(msg: any): void {
    if (msg === null || typeof msg !== "object") return;
    // 响应：带 id 且没有 method
    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (pending === undefined) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined && msg.error !== null) {
        const err = new Error(String(msg.error.message ?? "未知错误")) as Error & { code?: number };
        err.code = msg.error.code;
        pending.reject(err);
        return;
      }
      pending.resolve(msg.result);
      return;
    }
    // 事件：method === "events"
    if (msg.method === "events" && msg.params !== null && typeof msg.params === "object") {
      const seq = msg.params.seq;
      if (typeof seq === "number" && this.subscribed) {
        if (seq > this.lastSeq + 1) this.gapCount += seq - this.lastSeq - 1;
        if (seq > this.lastSeq) this.lastSeq = seq;
      }
      for (const cb of this.listeners) {
        try {
          cb(msg.params.seq, msg.params);
        } catch {
          // 订阅方异常不能打断读循环
        }
      }
    }
  }

  private failAll(err: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(err);
  }
}
