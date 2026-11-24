import { app, BrowserWindow, ipcMain, shell } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SupervisorBridge } from "./bridge.ts";
import { dataHome } from "../../src/shared/home.ts";

const here = dirname(fileURLToPath(import.meta.url));

let win: BrowserWindow | null = null;
let bridge: SupervisorBridge | null = null;

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 900,
    minHeight: 520,
    title: "CmdDeck",
    titleBarStyle: "hiddenInset",
    backgroundColor: "#0f1115",
    show: false,
    webPreferences: {
      preload: join(here, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 用 ESM + import，必须关沙箱
      sandbox: false,
    },
  });

  w.once("ready-to-show", () => { w.show(); });

  // 外链一律交给系统浏览器，不在应用内开新窗口
  w.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl !== undefined && devUrl !== "") {
    void w.loadURL(devUrl);
  } else {
    void w.loadFile(join(here, "../renderer/index.html"));
  }

  // 冒烟模式：把渲染后的 DOM 文本打到 stdout 再退出，用于 CI / 自动化断言。
  // 只看「进程没崩」不足以证明 UI 真的渲染了、IPC 真的通了。
  if (process.env.CMDECK_SMOKE === "1") {
    w.webContents.once("did-finish-load", () => {
      setTimeout(() => {
        void w.webContents
          .executeJavaScript("document.body.innerText")
          .then((text: unknown) => {
            console.log(`SMOKE_TEXT_BEGIN\n${String(text)}\nSMOKE_TEXT_END`);
            app.exit(0);
          })
          .catch((err: unknown) => {
            console.error("SMOKE_FAILED:", err);
            app.exit(1);
          });
      }, 2500);
    });
  }

  return w;
}

async function bootstrap(): Promise<void> {
  const sockPath = join(dataHome(), "supervisor.sock");
  bridge = new SupervisorBridge({
    sockPath,
    onEvent: (event) => {
      win?.webContents.send("cmddeck:event", event);
    },
    onStatus: (status) => {
      win?.webContents.send("cmddeck:status", status);
    },
  });
  await bridge.start();
}

ipcMain.handle("cmddeck:status", () => bridge?.currentStatus() ?? "disconnected");

ipcMain.handle("cmddeck:request", async (_e, method: unknown, params: unknown) => {
  if (typeof method !== "string") throw new Error("非法方法名");
  if (bridge === null) throw new Error("supervisor 未运行");
  return bridge.request(method, params);
});

void app.whenReady().then(async () => {
  win = createWindow();
  await bootstrap();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) win = createWindow();
  });
});

app.on("window-all-closed", () => {
  // 关窗即退出 UI；supervisor 与命令继续由 launchd / 自带进程管理
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  void bridge?.close();
});
