import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  shell,
  Tray,
} from "electron";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SupervisorBridge } from "./bridge.ts";
import { SupervisorProcess } from "./supervisor-process.ts";
import { buildTrayMenu, hasAlert, trayTooltip, type TrayInstance, type TrayMenuItem } from "./tray-menu.ts";
import { dataHome } from "../../src/shared/home.ts";

const here = dirname(fileURLToPath(import.meta.url));

/**
 * 18pt（36px @2x）的托盘图标 `>_`，内联 base64：不依赖构建产物里的图片文件，
 * 打包进 asar 之后路径不会变。normal 用 template image 跟随菜单栏主题变色，
 * alert 用固定红色（template 会把颜色压成黑/白，红色告警就没了）。
 */
const TRAY_NORMAL =
  "iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAAZElEQVR42u3WMQqAMAyF4XeXnM01l/OAurTgIEqktW/4fwhdOnyQJRIRkXebpL29ywtJx2XSDWSBSlCgQBmhApDjysCAmYnpt9PbfL6tKufH3d+niRGgLOKHg6on7PSVERH90Qn20XsL4iweTwAAAABJRU5ErkJggg==";
const TRAY_ALERT =
  "iVBORw0KGgoAAAANSUhEUgAAACQAAAAkCAYAAADhAJiYAAAAkElEQVR42u3XywnAIBAEUHuxHI/W4NXmUpN1JJcEEhB1hZ3MYQ5DLrPwwHw2oeUUmBIEEkgggb4pLafjvv4Oii2n85XKBoKgZoWKRq2UoKjVIgxlKUNQ1gF31M6QK2p3sIeKAjEeGdVNTfXYU70YqT4dFsyzO81SEOtHrztK9F7QICDrCut+ZPrrEEgggRC5APB3IrPP8vl9AAAAAElFTkSuQmCC";

let win: BrowserWindow | null = null;
let bridge: SupervisorBridge | null = null;
/** 由界面拉起/停止的 supervisor；启动它的 pid 决定 UI 能不能「停止」 */
let supervisorProc: SupervisorProcess | null = null;
let tray: Tray | null = null;
/** 关窗只是隐藏；只有真正退出（Cmd+Q / 托盘退出）才走 close */
let quitting = false;
/** 托盘菜单用的实例缓存：由 state 事件维护，首次启动时拉一次全量 */
const trayInstances = new Map<string, TrayInstance>();

function makeWindow(): BrowserWindow {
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
      sandbox: false,
    },
  });

  w.once("ready-to-show", () => { w.show(); });

  // 关窗 = 隐藏，命令继续跑（spec §13）
  w.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      w.hide();
    }
  });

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
  if (process.env.CMDECK_SMOKE === "1") {
    w.webContents.once("did-finish-load", () => {
      setTimeout(() => {
        // CMDECK_SHOT=<path> 存一张窗口截图；CMDECK_SMOKE_TAB=<tab 文案> 先切到那个 tab，
        // 调界面时能直接看到目标面板，而不是只看默认的概览页
        const shotPath = process.env.CMDECK_SHOT;
        const tabName = process.env.CMDECK_SMOKE_TAB;
        void (async (): Promise<string> => {
          if (tabName !== undefined && tabName !== "") {
            await w.webContents.executeJavaScript(`(() => {
              const b = [...document.querySelectorAll(".tabs .tab")].find((x) => x.textContent.trim() === ${JSON.stringify(tabName)});
              if (b) b.click();
              return b !== undefined;
            })()`);
            await new Promise((r) => { setTimeout(r, 400); });
          }
          if (shotPath !== undefined) {
            const img = await w.webContents.capturePage();
            writeFileSync(shotPath, img.toPNG());
          }
          return String(await w.webContents.executeJavaScript("document.body.innerText"));
        })()
          .then((text) => {
            console.log(`SMOKE_TEXT_BEGIN\n${text}\nSMOKE_TEXT_END`);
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

function trayImage(): Electron.NativeImage {
  const alert = hasAlert([...trayInstances.values()]);
  // 36px 图按 scaleFactor 2 解析成 18pt：菜单栏里尺寸合适且高分屏不糊
  const img = nativeImage.createFromBuffer(
    Buffer.from(alert ? TRAY_ALERT : TRAY_NORMAL, "base64"),
    { scaleFactor: 2 },
  );
  if (!alert) img.setTemplateImage(true);
  return img;
}

function toTemplateItem(item: TrayMenuItem): Electron.MenuItemConstructorOptions {
  if (item.type === "separator") return { type: "separator" };
  return {
    label: item.label ?? "",
    enabled: item.enabled ?? true,
    click: () => { void onTrayClick(item.id ?? ""); },
  };
}

async function onTrayClick(id: string): Promise<void> {
  if (id === "quit") {
    quitting = true;
    app.quit();
    return;
  }
  if (id === "show") {
    win?.show();
    win?.focus();
    return;
  }
  if (id.startsWith("stop:")) {
    const instanceId = id.slice("stop:".length);
    try {
      await bridge?.request("instances.stop", { instanceId });
    } catch (err) {
      console.error("托盘停止失败:", err);
    }
    refreshTray();
  }
}

function refreshTray(): void {
  if (tray === null) return;
  const input = { instances: [...trayInstances.values()], windowVisible: win?.isVisible() ?? false };
  tray.setImage(trayImage());
  tray.setToolTip(trayTooltip(input));
  tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenu(input).map(toTemplateItem)));
}

async function bootstrap(): Promise<void> {
  const sockPath = join(dataHome(), "supervisor.sock");
  supervisorProc = new SupervisorProcess({ sockPath });
  // 先把桥建好、窗口出来，再在后台把 supervisor 拉起来：启动耗时不拖住界面。
  // 已在跑（launchd / 手动）时 start() 只探测不 spawn，不会抢别人的实例。
  // CMDECK_NO_AUTOSTART=1 可关掉自动拉起，便于「只想看日志」的场景。
  if (process.env.CMDECK_NO_AUTOSTART !== "1") void supervisorProc.start();

  bridge = new SupervisorBridge({
    sockPath,
    onEvent: (event) => {
      win?.webContents.send("cmddeck:event", event);
      const type = event.type;
      const id = event.instanceId;
      if (type === "state" && typeof id === "string") {
        const prev = trayInstances.get(id);
        const state = typeof event.state === "string" ? event.state : (prev?.state ?? "stopped");
        trayInstances.set(id, {
          instanceId: id,
          label: prev?.label ?? id,
          state,
        });
        refreshTray();
      }
    },
    onStatus: (status) => {
      win?.webContents.send("cmddeck:status", status);
      if (status === "disconnected") {
        trayInstances.clear();
        refreshTray();
      }
    },
  });
  await bridge.start();

  // 首次拉一次全量，否则托盘要等到第一个 state 事件才有内容
  try {
    const snap = await bridge.request<{ instances: Record<string, { state: string }> }>("instances.list");
    for (const [id, st] of Object.entries(snap.instances)) {
      trayInstances.set(id, { instanceId: id, label: id, state: st.state });
    }
    refreshTray();
  } catch {
    refreshTray();
  }
}

/** 界面顶部状态条：连接状态由 bridge 给，能不能「停止」由是否本次拉起决定 */
ipcMain.handle("cmddeck:supervisor-info", () => ({
  connected: (bridge?.currentStatus() ?? "disconnected") === "connected",
  managedPid: supervisorProc?.managedPid ?? null,
  starting: supervisorProc?.isStarting ?? false,
  error: supervisorProc?.error ?? null,
  lastExitCode: supervisorProc?.lastExitCode ?? null,
  logFile: supervisorProc?.logFile ?? null,
}));

ipcMain.handle("cmddeck:supervisor-start", async () => {
  if (supervisorProc === null) throw new Error("supervisor 启动器未初始化");
  const started = await supervisorProc.start();
  return { started, error: supervisorProc.error };
});

ipcMain.handle("cmddeck:supervisor-stop", async () => {
  if (supervisorProc === null) throw new Error("supervisor 启动器未初始化");
  const stopped = await supervisorProc.stop();
  return { stopped, error: supervisorProc.error };
});

ipcMain.handle("cmddeck:supervisor-restart", async () => {
  if (supervisorProc === null) throw new Error("supervisor 启动器未初始化");
  const restarted = await supervisorProc.restart();
  return { restarted, error: supervisorProc.error };
});

ipcMain.handle("cmddeck:status", () => bridge?.currentStatus() ?? "disconnected");

ipcMain.handle("cmddeck:request", async (_e, method: unknown, params: unknown) => {
  if (typeof method !== "string") throw new Error("非法方法名");
  if (bridge === null) throw new Error("supervisor 未运行");
  const result = await bridge.request(method, params);
  // 改动命令之后托盘的名字也该跟着变
  if (method === "commands.upsert" || method === "commands.delete") refreshTray();
  return result;
});

void app.whenReady().then(async () => {
  win = makeWindow();
  await bootstrap();

  tray = new Tray(trayImage());
  refreshTray();
  tray.on("click", () => {
    win?.show();
    win?.focus();
  });

  // Cmd+K：唤起窗口并让 renderer 打开搜索面板
  globalShortcut.register("CommandOrControl+K", () => {
    if (win === null) return;
    win.show();
    win.focus();
    win.webContents.send("cmddeck:focus-search");
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) win = makeWindow();
    else win?.show();
  });
});

app.on("before-quit", () => {
  quitting = true;
  void bridge?.close();
  // 只解绑引用：supervisor 必须活过 GUI 退出，常驻任务才不会跟界面一起死
  supervisorProc?.dispose();
});
app.on("will-quit", () => { globalShortcut.unregisterAll(); });
app.on("window-all-closed", () => {
  // macOS 上关窗不退出应用（窗口只是隐藏）；其他平台保持默认行为
  if (process.platform !== "darwin") app.quit();
});
