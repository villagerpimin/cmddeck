import { contextBridge, ipcRenderer } from "electron";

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
};

contextBridge.exposeInMainWorld("cmddeck", api);

export type CmdDeckApi = typeof api;
