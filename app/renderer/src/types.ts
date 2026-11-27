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
  /** 进程组 RSS 合计（字节）；没有进程或还没采到时为 null */
  memBytes?: number | null;
}

export interface CommandInfo {
  id: string;
  name: string;
  profiles: string[];
  group: string | null;
  io: "pty" | "pipe";
  /** 模板原文（{var} 不展开），左侧列表悬停提示用 */
  cmd: string;
  cwd: string;
}

/** 配置 tab 的条目：来自 profile.files（只读）或命令级 configFiles（可改备注） */
export interface ConfigFileEntry {
  path: string;
  note: string | null;
  from: "profile" | "command";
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
  | { type: "health"; instanceId: string; healthy: boolean; detail?: string; seq: number }
  | { type: "metrics"; instanceId: string; memBytes: number | null; seq: number };

/** supervisor 进程状态：连接态 + 是否本次界面拉起（决定能不能「停止」） */
export interface SupervisorInfo {
  connected: boolean;
  managedPid: number | null;
  starting: boolean;
  error: string | null;
  lastExitCode: number | null;
  logFile: string | null;
}
/** 系统选择框参数：defaultPath 支持 `~`，相对路径会被忽略 */
export interface PickOptions {
  title?: string;
  defaultPath?: string;
}

export interface CmdDeckApi {
  request<T>(method: string, params?: unknown): Promise<T>;
  status(): Promise<"connected" | "disconnected">;
  onEvent(cb: (event: Record<string, unknown>) => void): () => void;
  onStatus(cb: (status: "connected" | "disconnected") => void): () => void;
  onFocusSearch(cb: () => void): () => void;
  supervisorInfo(): Promise<SupervisorInfo>;
  startSupervisor(): Promise<{ started: boolean; error: string | null }>;
  stopSupervisor(): Promise<{ stopped: boolean; error: string | null }>;
  restartSupervisor(): Promise<{ restarted: boolean; error: string | null }>;
  /** 调起 Finder 选文件：返回绝对路径，取消返回 null */
  pickFile(options?: PickOptions): Promise<string | null>;
  /** 调起 Finder 选文件夹：返回绝对路径，取消返回 null */
  pickDirectory(options?: PickOptions): Promise<string | null>;
}

declare global {
  interface Window {
    cmddeck: CmdDeckApi;
  }
}
