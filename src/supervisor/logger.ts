import { copyFileSync, createWriteStream, existsSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { dirname } from "node:path";
import type { WriteStream } from "node:fs";

export interface LoggerOptions {
  filePath: string;
  // writer：PTY 模式，supervisor 独占写；tailer：pipe 模式，唯一写者是子进程，这里只读
  mode?: "writer" | "tailer";
  maxBytes?: number;
  maxFiles?: number;
  ringLines?: number;
}

// spec §9：单文件 10MB、保留 5 份、内存保留最近 2000 行
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const DEFAULT_RING_LINES = 2000;
// 关流兜底等待：流已经出错销毁时 finish/close 不一定都会来
const CLOSE_FALLBACK_MS = 1000;

const CSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const OSC_RE = /\x1b\][^\x07]*\x07/g;

/** 剥掉 ANSI 转义序列：落盘要的是能直接 grep 的纯文本 */
export function stripAnsi(s: string): string {
  return s.replace(CSI_RE, "").replace(OSC_RE, "");
}

/**
 * 实例日志。
 * - `writer`（PTY）：supervisor 独占写；落盘剥离 ANSI，内存环形缓冲保留原始字节；轮转用 copytruncate，绝不 rename 活文件；
 *   目录/磁盘不可写时降级为内存缓冲，绝不把异常抛进 supervisor。
 * - `tailer`（pipe）：唯一写者是子进程（fd 直连），这里只读：不建写流、不轮转，offset 现读文件长度。
 */
export class InstanceLogger {
  private readonly mode: "writer" | "tailer";
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly ringLines: number;

  private stream: WriteStream | null;
  // 当前日志文件的字节偏移（含尚未落盘的字节）；轮转成功后归零
  private written = 0;
  // 环形缓冲：每项是一行（含结尾换行），保留原始 chunk 的 ANSI
  private ring: string[] = [];
  private rotating = false;
  // 轮转窗口内收到的文本：轮转结束后按序补写，不补写就是静默丢盘
  private pending: string[] = [];
  private degradedFlag = false;
  // 已提交但回调未返回的写数：flush 靠它等到真正落盘
  private writesInFlight = 0;
  private flushWaiters: Array<() => void> = [];

  constructor(opts: LoggerOptions) {
    this.filePath = opts.filePath;
    this.mode = opts.mode ?? "writer";
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
    this.ringLines = opts.ringLines ?? DEFAULT_RING_LINES;

    // tailer 模式绝不建写流：pipe 模式下日志的唯一写者是子进程（spec §8.1.1）
    if (this.mode === "tailer") {
      this.stream = null;
      return;
    }

    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
    } catch {
      // 建目录失败不在这里抛：下面 open 会失败并走 error 事件降级
    }
    // 以追加模式打开：O_APPEND 保证 copytruncate 之后写入自动落在文件头，不会留下空洞
    this.stream = createWriteStream(this.filePath, { flags: "a" });
    this.stream.on("error", (err: Error) => {
      this.degradedFlag = true;
      console.warn(`[logger] 写日志失败（${this.filePath}）：${err.message}`);
    });
    try {
      this.written = statSync(this.filePath).size;
    } catch {
      this.written = 0;
    }
  }

  /**
   * 写一段输出；writer 模式返回写后累计偏移与本次（剥 ANSI 后）字节数。
   * tailer 模式返回 null：pipe 模式下日志的唯一写者是子进程，这里只把 chunk 收进环形缓冲。
   */
  append(chunk: string): { offset: number; bytes: number } | null {
    this.pushRing(chunk);
    if (this.mode === "tailer") return null;
    const text = stripAnsi(chunk);
    const bytes = Buffer.byteLength(text);

    // 1. 阈值判断必须在写盘之前：写在写盘之后会把刚写进去的字节立刻轮转走
    if (!this.rotating && this.maxBytes > 0 && this.written > this.maxBytes) {
      this.rotating = true;
      this.pending = [];
      void this.rotateIfNeeded().catch((err: unknown) => {
        this.degradedFlag = true;
        console.warn(`[logger] 轮转失败，跳过本次（${this.filePath}）：${err instanceof Error ? err.message : String(err)}`);
      });
    }
    // 2. 轮转窗口内只入 pending，等 finally 补写
    if (this.rotating) {
      this.pending.push(text);
      return { offset: this.written, bytes };
    }
    // 3. 正常写盘
    this.writeRaw(text);
    return { offset: this.written, bytes };
  }

  /** 内存环形缓冲的快照：含 ANSI 的原始输出，供 UI 首次连接时回放 */
  snapshot(): string {
    return this.ring.join("");
  }

  /** 当前文件已有字节数；tailer 模式现读文件（写者不是自己，缓存的计数必然漂移） */
  offset(): number {
    if (this.mode === "tailer") {
      try {
        return statSync(this.filePath).size;
      } catch {
        return 0;
      }
    }
    return this.written;
  }

  /** 等到已提交的写全部落盘 */
  async flush(): Promise<void> {
    if (this.writesInFlight === 0) return;
    await new Promise<void>((resolveFlush) => {
      this.flushWaiters.push(resolveFlush);
    });
  }

  /** 超过 maxBytes 时做一次 copytruncate；返回是否真的轮转（tailer 模式永不轮转） */
  async rotateIfNeeded(): Promise<boolean> {
    if (this.mode === "tailer") return false;
    if (this.maxBytes <= 0 || this.written <= this.maxBytes) return false;
    this.rotating = true;
    try {
      // 先把在途字节落盘：append 里的写入是异步的，不 flush 的话 copyFile 会碰到还没创建的文件
      await this.flush();
      // copytruncate：绝不 rename 当前文件，否则 inode 被抽走，后续写入进黑洞
      for (let i = this.maxFiles - 1; i >= 1; i--) {
        if (existsSync(`${this.filePath}.${i}`)) {
          copyFileSync(`${this.filePath}.${i}`, `${this.filePath}.${i + 1}`);
        }
      }
      copyFileSync(this.filePath, `${this.filePath}.1`);
      truncateSync(this.filePath, 0);
      return true;
    } finally {
      // 无论如何都要复位：copyFile 抛过一次之后若不复位，这个实例此后彻底不写盘
      this.rotating = false;
      this.written = 0;
      const pending = this.pending;
      this.pending = [];
      for (const text of pending) this.writeRaw(text);
    }
  }

  /** 是否已降级为内存缓冲（磁盘日志不可用） */
  degraded(): boolean {
    return this.degradedFlag;
  }

  /**
   * 清空日志文件。
   *
   * 写流是 `flags: "a"` 打开的：截断后下一次写入自然落在文件头，不会留下空洞，
   * 所以正在跑的实例也能安全清空。环形缓冲必须一起清，否则 logs.tail 还能读到「已删掉」的内容。
   */
  clear(): void {
    this.pending = [];
    this.ring = [];
    this.written = 0;
    try {
      truncateSync(this.filePath, 0);
    } catch (err) {
      // 文件不存在等于已经是空的；其他错误要留痕，否则用户以为清了其实没清
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.degradedFlag = true;
        console.warn(`[logger] 清空日志失败（${this.filePath}）：${(err as Error).message}`);
      }
    }
  }

  async close(): Promise<void> {
    const stream = this.stream;
    this.stream = null;
    await this.flush();
    if (stream === null || stream.destroyed) return;
    await new Promise<void>((resolveClose) => {
      let settled = false;
      const settle = (): void => {
        if (settled) return;
        settled = true;
        resolveClose();
      };
      stream.once("error", settle);
      stream.once("finish", settle);
      stream.once("close", settle);
      const timer = setTimeout(settle, CLOSE_FALLBACK_MS);
      timer.unref();
      stream.end();
    });
  }

  /** 只负责写盘与字节计数；轮转期间由 finally 调用，正常路径由 append 调用 */
  private writeRaw(text: string): void {
    if (text === "") return;
    this.written += Buffer.byteLength(text);
    const stream = this.stream;
    if (stream === null) {
      this.degradedFlag = true;
      return;
    }
    this.writesInFlight += 1;
    stream.write(text, (err) => {
      if (err) this.degradedFlag = true;
      this.writesInFlight -= 1;
      if (this.writesInFlight === 0) {
        const waiters = this.flushWaiters;
        this.flushWaiters = [];
        for (const resolveWaiter of waiters) resolveWaiter();
      }
    });
  }

  /** 把 chunk 按行放进环形缓冲；未以换行结尾的尾段与上一行合并 */
  private pushRing(chunk: string): void {
    if (this.ringLines <= 0) return;
    const pieces = chunk.split("\n");
    for (let i = 0; i < pieces.length; i++) {
      const terminated = i < pieces.length - 1;
      const piece = pieces[i];
      // chunk 以换行结尾时 split 会产生一个空尾段：没有新内容，不占行
      if (piece === "" && !terminated) continue;
      const text = terminated ? `${piece}\n` : piece;
      const last = this.ring.length - 1;
      if (last >= 0 && !this.ring[last].endsWith("\n")) {
        this.ring[last] += text;
      } else {
        this.ring.push(text);
      }
    }
    const overflow = this.ring.length - this.ringLines;
    if (overflow > 0) this.ring.splice(0, overflow);
  }
}
