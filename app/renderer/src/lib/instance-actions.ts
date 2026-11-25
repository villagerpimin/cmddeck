import type { InstanceStatus } from "../types.ts";

/**
 * 「启动」是否可点。
 * 进程还在的实例（running / starting / stopping / unhealthy）再启动要么空转、
 * 要么在 supervisor 侧被拒绝；unhealthy 更危险，旧实现会再 spawn 一个进程。
 * 状态还没加载（undefined）也禁用，避免对不存在的实例发请求。
 */
export function canStart(state: InstanceStatus | undefined): boolean {
  if (state === undefined) return false;
  switch (state.state) {
    case "running":
    case "starting":
    case "stopping":
    case "unhealthy":
      return false;
    default:
      return true;
  }
}

/** 按钮置灰时给用户看的理由；可启动时返回 undefined，不挂 title */
export function startBlockedReason(state: InstanceStatus | undefined): string | undefined {
  if (state === undefined) return "实例状态还没加载";
  if (canStart(state)) return undefined;
  if (state.state === "unhealthy") return "进程还在跑（健康检查未通过），要重新拉起请用「重启」";
  return "已经在运行，要重新拉起请用「重启」";
}
