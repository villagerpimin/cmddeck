import { contextBridge, ipcRenderer } from "electron";

/** 系统选择框参数：defaultPath 支持 `~`；相对路径会被忽略 */
export interface PickOptions {
  title?: string;
  defaultPath?: string;
}

/** renderer 能看到的全部能力；没有直接暴露 ipcRenderer */
const api = {
  /** 调 supervisor 的 JSON-RPC 方法（经主进程转发） */
  request: <T>(method: string, params?: unknown): Promise<T> =>
    ipcRenderer.invoke("cmddeck:request", method, params) as Promise<T>,

  /** 当前连接状态 */
  status: (): Promise<"connected" | "disconnected"> =>
    ipcRenderer.invoke("cmddeck:status") as Promise<"connected" | "disconnected">,

  /** 订阅 supervisor 推送的事件；返回取消订阅函数 */
  onEvent: (cb: (event: Record<string, unknown>) => void): (() => void) => {
    const handler = (_e: unknown, event: Record<string, unknown>): void => { cb(event); };
    ipcRenderer.on("cmddeck:event", handler);
    return () => { ipcRenderer.off("cmddeck:event", handler); };
  },

  /** 订阅连接状态变化；返回取消订阅函数 */
  onStatus: (cb: (status: "connected" | "disconnected") => void): (() => void) => {
    const handler = (_e: unknown, status: "connected" | "disconnected"): void => { cb(status); };
    ipcRenderer.on("cmddeck:status", handler);
    return () => { ipcRenderer.off("cmddeck:status", handler); };
  },

  /** 主进程按下 Cmd+K 时通知 renderer 打开搜索面板 */
  onFocusSearch: (cb: () => void): (() => void) => {
    const handler = (): void => { cb(); };
    ipcRenderer.on("cmddeck:focus-search", handler);
    return () => { ipcRenderer.off("cmddeck:focus-search", handler); };
  },

  /** supervisor 的进程状态：连接与否、是不是本次界面拉起的、错误、日志路径 */
  supervisorInfo: (): Promise<{
    connected: boolean;
    managedPid: number | null;
    starting: boolean;
    error: string | null;
    lastExitCode: number | null;
    logFile: string | null;
  }> => ipcRenderer.invoke("cmddeck:supervisor-info") as Promise<{
    connected: boolean;
    managedPid: number | null;
    starting: boolean;
    error: string | null;
    lastExitCode: number | null;
    logFile: string | null;
  }>,

  /** 拉起 supervisor（已在跑则直接返回 started:false） */
  startSupervisor: (): Promise<{ started: boolean; error: string | null }> =>
    ipcRenderer.invoke("cmddeck:supervisor-start") as Promise<{ started: boolean; error: string | null }>,

  /** 停掉本次界面拉起的 supervisor；不是本次拉起的返回 stopped:false */
  stopSupervisor: (): Promise<{ stopped: boolean; error: string | null }> =>
    ipcRenderer.invoke("cmddeck:supervisor-stop") as Promise<{ stopped: boolean; error: string | null }>,

  /**
   * 重启 supervisor：本次界面拉起的走 SIGTERM，别人拉起的走 server.shutdown。
   * 期间受管命令会停掉并按配置恢复。
   */
  restartSupervisor: (): Promise<{ restarted: boolean; error: string | null }> =>
    ipcRenderer.invoke("cmddeck:supervisor-restart") as Promise<{ restarted: boolean; error: string | null }>,

  /** 调起 Finder 选文件；返回绝对路径，取消返回 null */
  pickFile: (options?: PickOptions): Promise<string | null> =>
    ipcRenderer.invoke("cmddeck:pick-file", options) as Promise<string | null>,

  /** 调起 Finder 选文件夹；返回绝对路径，取消返回 null */
  pickDirectory: (options?: PickOptions): Promise<string | null> =>
    ipcRenderer.invoke("cmddeck:pick-directory", options) as Promise<string | null>,
};

contextBridge.exposeInMainWorld("cmddeck", api);

export type CmdDeckApi = typeof api;
