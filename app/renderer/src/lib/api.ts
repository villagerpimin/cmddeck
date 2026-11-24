/** renderer 唯一的 IPC 入口。组件不直接碰 window.cmddeck，方便 mock 与集中处理错误。 */
import type { CommandInfo, ConfigFileEntry, InstanceStatus } from "../types.ts";

export interface CommandsListResult {
  commands: CommandInfo[];
  /** 侧栏分组树的节点；空数组表示配置里没有 groups */
  groups: Array<{ id: string; name: string }>;
  /** 保存时要原样带回去，用于 mtime 冲突检测 */
  mtime: number;
  /** commands.yaml 语法错时的可读信息；非空时 UI 要常驻告警 */
  configError: string | null;
}

export interface FileReadResult { path: string; content: string; mtimeMs: number }
export interface FileWriteResult { path: string; mtimeMs: number }
export interface FileStatResult { path: string; exists: boolean; mtimeMs: number | null; size: number }
export interface NotesResult { commandId: string; path: string; content: string; mtimeMs: number }
export interface ValidateResult { ok: boolean; errors: string[] }

function api(): Window["cmddeck"] {
  const w = window as Window & { cmddeck?: Window["cmddeck"] };
  if (w.cmddeck === undefined) throw new Error("不在 Electron 环境里（缺少 preload 桥）");
  return w.cmddeck;
}

export const rpc = {
  commands: async (): Promise<CommandsListResult> => api().request<CommandsListResult>("commands.list"),
  instances: async (): Promise<Record<string, InstanceStatus>> =>
    (await api().request<{ instances: Record<string, InstanceStatus> }>("instances.list")).instances,
  start: (instanceId: string) => api().request("instances.start", { instanceId }),
  stop: (instanceId: string, force = false) => api().request("instances.stop", { instanceId, force }),
  restart: (instanceId: string) => api().request("instances.restart", { instanceId }),

  upsertCommand: (command: Record<string, unknown>, expectedMtime?: number) =>
    api().request("commands.upsert", { command, expectedMtime }),
  deleteCommand: (commandId: string, force = false, expectedMtime?: number) =>
    api().request("commands.delete", { commandId, force, expectedMtime }),
  upsertGroup: (group: Record<string, unknown>, expectedMtime?: number) =>
    api().request("groups.upsert", { group, expectedMtime }),
  deleteGroup: (groupId: string, expectedMtime?: number) =>
    api().request("groups.delete", { groupId, expectedMtime }),
  startGroup: (groupId: string) => api().request("groups.start", { groupId }),
  stopGroup: (groupId: string) => api().request("groups.stop", { groupId }),
  /** 表单预填 + 配置 tab：原始字段与配置文件条目（已解析成绝对路径） */
  getCommand: (commandId: string) =>
    api().request<{
      command: Record<string, unknown> | null;
      files: ConfigFileEntry[];
      mtime: number;
    }>("commands.get", { commandId }),
  validate: (command: Record<string, unknown>) => api().request<ValidateResult>("validate", { command }),
  reloadConfig: () => api().request("config.reload"),
  readFile: (path: string) => api().request<FileReadResult>("files.read", { path }),
  writeFile: (path: string, content: string, expectedMtime?: number) =>
    api().request<FileWriteResult>("files.write", { path, content, expectedMtime }),
  statFile: (path: string) => api().request<FileStatResult>("files.stat", { path }),

  readNotes: (commandId: string) => api().request<NotesResult>("notes.read", { commandId }),
  writeNotes: (commandId: string, content: string, expectedMtime?: number) =>
    api().request<NotesResult>("notes.write", { commandId, content, expectedMtime }),

  /** 清空该实例的日志（文件与内存缓冲一起清） */
  clearLog: (instanceId: string) => api().request("logs.clear", { instanceId }),
  tail: (instanceId: string) =>
    api().request<{ offset: number; data: string }>("logs.tail", { instanceId }),
};

/** 把 IPC 抛出来的错误统一成可读文本 */
export function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
