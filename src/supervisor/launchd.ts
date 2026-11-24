import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataHome, logHome } from "../shared/home.ts";

export const LABEL = "com.local.cmddeck.supervisor";

/**
 * plist 落点：~/Library/LaunchAgents/<label>.plist。
 * CMDECK_LAUNCHD_DIR 只给测试用（把落点指到临时目录），正常路径不设。
 */
export function plistPath(): string {
  const dir = process.env.CMDECK_LAUNCHD_DIR ?? join(homedir(), "Library", "LaunchAgents");
  return join(dir, `${LABEL}.plist`);
}

/** XML 文本节点转义：路径里有 & < > 时不能让 plist 变成非法 XML */
function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 生成 launchd plist（spec §13）。
 *
 * 三项写死，改错就是事故：
 * - `RunAtLoad` = true：登录后自动起；
 * - `KeepAlive` = { SuccessfulExit: false }：正常退出不重拉、崩溃才重拉；
 * - `ThrottleInterval` = 10：崩溃循环至少间隔 10s，别把整机拖住。
 */
export function renderPlist(opts: {
  nodePath: string;
  scriptPath: string;
  home: string;
  logPath: string;
}): string {
  const esc = xmlEscape;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc(LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(opts.nodePath)}</string>
    <string>${esc(opts.scriptPath)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CMDECK_HOME</key>
    <string>${esc(opts.home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(opts.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(opts.logPath)}</string>
</dict>
</plist>
`;
}

/** supervisor 入口脚本的绝对路径（launchd 不认相对路径，也不读 PATH） */
function supervisorScriptPath(): string {
  return fileURLToPath(new URL("./main.ts", import.meta.url));
}

/**
 * 注册到 launchd：只写 plist（幂等覆盖），不 bootstrap。
 * 真正加载发生在下次登录 / 手动 `launchctl bootstrap gui/$UID <plist>`。
 */
export async function install(opts: { dryRun?: boolean } = {}): Promise<{ plist: string; written: boolean }> {
  const target = plistPath();
  const plist = renderPlist({
    nodePath: process.execPath,
    scriptPath: supervisorScriptPath(),
    home: dataHome(),
    logPath: join(logHome(), "supervisor.log"),
  });
  if (opts.dryRun === true) return { plist, written: false };
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, plist, "utf8");
  return { plist, written: true };
}

/** 取消注册：plist 不存在也算成功（幂等） */
export async function uninstall(): Promise<void> {
  rmSync(plistPath(), { force: true });
}
