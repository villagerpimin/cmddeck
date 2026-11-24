import { execFileSync } from "node:child_process";

export interface ProcessIdentity {
  pid: number;
  startTime: string;
}

// 固定 locale 与时区是硬要求：lstart 的格式随 locale 变化，launchd 起的进程与终端起的进程
// 若拿到不同格式，startTime 比对会假阴性，活锁会被误判成「PID 复用」后被抢走。
const PS_ENV: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", TZ: "UTC" };

/**
 * 读进程身份（pid + 启动时间）。
 * 返回 null **仅当 ps 明确表示该 pid 不存在**（退出码非 0 且无输出）；
 * ps 本身失败（无法执行、权限、超时、输出不可解析）一律 throw，调用方据此区分「已死」与「无法确认」。
 */
export function processIdentity(pid: number): ProcessIdentity | null {
  let stdout: string;
  try {
    stdout = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: PS_ENV,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string | Buffer };
    const out = typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? "");
    if (typeof e.status === "number" && out.trim() === "") return null;
    throw err;
  }
  const startTime = stdout.trim();
  if (startTime === "") {
    throw new Error(`无法解析 ps 输出（pid ${pid}）`);
  }
  return { pid, startTime };
}

/** 只比启动时间：pid 会被复用，命令行会被 zsh exec 改写，都不能当判据 */
export function matchesIdentity(pid: number, expected: { startTime: string }): boolean {
  try {
    const id = processIdentity(pid);
    return id !== null && id.startTime === expected.startTime;
  } catch {
    // 无法确认时保守处理：不认为匹配
    return false;
  }
}

/** 进程组是否还有成员；pgid 非法一律 false，挡住 kill(-1)/kill(0) 这类灾难路径 */
export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程组还在，只是没权限发信号
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
