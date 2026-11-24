/** 配置文件冲突判定与「是否要重启」的纯逻辑，便于单测。 */

export type ConflictVerdict = "ok" | "conflict";

/**
 * 打开时的 mtime 与磁盘上的 mtime 是否一致。
 * 容差 1 ms：某些文件系统的时间戳精度只到毫秒，同一毫秒内的多次写入不该算冲突。
 */
export function compareMtime(opened: number, onDisk: number, toleranceMs = 1): ConflictVerdict {
  return Math.abs(onDisk - opened) <= toleranceMs ? "ok" : "conflict";
}

/** 保存配置文件之后，是否应该提示「需要重启才生效」 */
export function needsRestart(state: string | undefined): boolean {
  return state === "running" || state === "starting" || state === "unhealthy";
}
