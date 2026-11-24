export type InstanceState = "stopped" | "starting" | "running" | "stopping" | "crashed" | "failed" | "unhealthy";
export type InstanceId = `${string}/${string}`;

export interface RestartDef {
  policy: "never" | "on-failure" | "always";
  maxRestarts: number;
  backoff: { initialMs: number; maxMs: number };
  resetAfterMs: number;
}
export interface HealthDef {
  type: "process" | "tcp" | "http" | "none";
  target: string | null;
  intervalMs: number; timeoutMs: number; failures: number;
}
export interface ProfileDef { id: string; name: string; vars: Record<string, string>; files: string[] }
/** 命令级配置文件登记项：路径（相对 cwd / 绝对 / ~）+ 备注 */
export interface ConfigFileDef { path: string; note: string | null }

export interface CommandDef {
  id: string; name: string; description: string | null;
  kind: "daemon" | "task";
  cmd: string; cwd: string; shell: string[];
  env: Record<string, string>;
  group: string | null; dependsOn: string[];
  restart: RestartDef; health: HealthDef;
  io: "pty" | "pipe";
  maxStartWaitMs: number;
  notesFile: string | null;
  /** 用户手动登记、可在界面里编辑的配置文件 */
  configFiles: ConfigFileDef[];
  profiles: ProfileDef[];
}
export interface GroupDef { id: string; name: string; order: "sequential" | "parallel" }
export interface Config {
  version: 1;
  baseDir: string;          // commands.yaml 所在目录：相对 cwd 的解析基准
  defaults: { shell: string[]; env: Record<string, string> };
  groups: GroupDef[];
  commands: CommandDef[];
  [extra: string]: unknown;
}
export interface InstanceStateRecord {
  pid: number | null; pgid: number | null;
  io: "pty" | "pipe";
  desiredState: "running" | "stopped";
  state: InstanceState;
  startedAt: string | null;
  procStartTime: string | null;   // 身份判据，唯一
  command: string | null;         // 仅供展示，不作判据
  logPath: string | null;
  restarts: number;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  lastError: string | null;
}
