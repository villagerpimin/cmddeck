import { RpcClient } from "../../src/supervisor/ipc.ts";

export type BridgeStatus = "connected" | "disconnected";

export interface BridgeOptions {
  sockPath: string;
  /** 注入点：测试用假客户端替换真实 socket */
  createClient?: (sockPath: string) => RpcClient;
  onEvent?: (event: Record<string, unknown>) => void;
  onStatus?: (status: BridgeStatus) => void;
  /** 断线探测间隔；supervisor 未运行时也靠它自动重连 */
  pollMs?: number;
}

/**
 * Electron 主进程与 supervisor 之间的唯一连接。
 *
 * renderer 不碰 socket：它只能通过 preload 暴露的 IPC 调到这里。
 * 断线检测用「定时 ping」而不是事件超时——supervisor 完全没起来时
 * 根本不会有事件，超时策略会永远卡在 connected 的假象里。
 */
export class SupervisorBridge {
  private readonly sockPath: string;
  private readonly createClient: (sockPath: string) => RpcClient;
  private readonly onEvent: (event: Record<string, unknown>) => void;
  private readonly onStatus: (status: BridgeStatus) => void;
  private readonly pollMs: number;

  private cli: RpcClient | null = null;
  private status: BridgeStatus = "disconnected";
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(opts: BridgeOptions) {
    this.sockPath = opts.sockPath;
    this.createClient = opts.createClient ?? ((p) => new RpcClient(p));
    this.onEvent = opts.onEvent ?? (() => {});
    this.onStatus = opts.onStatus ?? (() => {});
    this.pollMs = opts.pollMs ?? 2000;
  }

  currentStatus(): BridgeStatus {
    return this.status;
  }

  async start(): Promise<void> {
    await this.tryConnect();
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref();
  }

  private setStatus(next: BridgeStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.onStatus(next);
  }

  private async tryConnect(): Promise<void> {
    const cli = this.createClient(this.sockPath);
    try {
      await cli.connect();
      await cli.subscribe((seq, event) => {
        this.onEvent({ ...(event as Record<string, unknown>), seq });
      });
      this.cli = cli;
      this.setStatus("connected");
    } catch {
      await cli.close().catch(() => {});
      this.cli = null;
      this.setStatus("disconnected");
    }
  }

  private async tick(): Promise<void> {
    if (this.closed) return;
    if (this.cli === null) {
      await this.tryConnect();
      return;
    }
    try {
      await this.cli.request("status.ping");
    } catch {
      // supervisor 挂了或重启了：丢掉旧连接，下一 tick 重连
      await this.cli.close().catch(() => {});
      this.cli = null;
      this.setStatus("disconnected");
    }
  }

  async request<T>(method: string, params?: unknown): Promise<T> {
    if (this.cli === null) throw new Error("supervisor 未运行");
    return this.cli.request<T>(method, params);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.cli !== null) {
      await this.cli.close().catch(() => {});
      this.cli = null;
    }
    this.setStatus("disconnected");
  }
}
