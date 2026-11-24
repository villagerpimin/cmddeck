/** renderer 侧的类型副本。supervisor 的实现文件依赖 node 内置，不能直接 import。 */

export type InstanceState =
  | "stopped" | "starting" | "running" | "stopping" | "crashed" | "failed" | "unhealthy";

export interface HealthInfo {
  healthy: boolean;
  detail?: string;
}

export interface InstanceStatus {
  state: InstanceState;
  desiredState: "running" | "stopped";
  pid: number | null;
  pgid: number | null;
  exitCode: number | null;
  startedAt: string | null;
  restarts: number;
  lastError: string | null;
  health?: HealthInfo | null;
}

export interface CommandInfo {
  id: string;
  name: string;
  profiles: string[];
  group: string | null;
  io: "pty" | "pipe";
}

export interface LogEvent {
  type: "log";
  instanceId: string;
  stream: "stdout" | "stderr";
  offset: number;
  data: string;       // base64
}

export type SupervisorEvent =
  | { type: "state"; instanceId: string; seq: number; [k: string]: unknown }
  | ({ seq: number } & LogEvent)
  | { type: "health"; instanceId: string; healthy: boolean; detail?: string; seq: number };

export interface CmdDeckApi {
  request<T>(method: string, params?: unknown): Promise<T>;
  status(): Promise<"connected" | "disconnected">;
  onEvent(cb: (event: Record<string, unknown>) => void): () => void;
  onStatus(cb: (status: "connected" | "disconnected") => void): () => void;
  onFocusSearch(cb: () => void): () => void;
}

declare global {
  interface Window {
    cmddeck: CmdDeckApi;
  }
}
