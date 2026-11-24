/** 托盘菜单结构的纯函数：不依赖 electron，便于单测。 */

export interface TrayInstance {
  instanceId: string;
  label: string;
  state: string;
}

export interface TrayMenuItem {
  type: "normal" | "separator";
  id?: string;
  label?: string;
  enabled?: boolean;
}

export interface TrayInput {
  instances: TrayInstance[];
  windowVisible: boolean;
}

/** 有 crashed / failed 的实例时，托盘图标该显示红点 */
export function hasAlert(instances: TrayInstance[]): boolean {
  return instances.some((i) => i.state === "crashed" || i.state === "failed");
}

/**
 * 菜单结构：
 *   运行中的实例（点击聚焦 + 停止）
 *   ─────
 *   打开 CmdDeck / 退出
 *
 * 只列 running / unhealthy 的实例——列一堆 stopped 会让菜单变成垃圾场。
 */
export function buildTrayMenu(input: TrayInput): TrayMenuItem[] {
  const items: TrayMenuItem[] = [];
  const active = input.instances.filter((i) => i.state === "running" || i.state === "unhealthy");

  if (active.length > 0) {
    for (const inst of active) {
      const mark = inst.state === "unhealthy" ? " ⚠" : "";
      items.push({ type: "normal", id: `stop:${inst.instanceId}`, label: `${inst.label}${mark}`, enabled: true });
    }
    items.push({ type: "separator" });
  }

  items.push({
    type: "normal",
    id: "show",
    label: input.windowVisible ? "打开 CmdDeck" : "显示 CmdDeck",
    enabled: true,
  });
  items.push({ type: "separator" });
  items.push({ type: "normal", id: "quit", label: "退出", enabled: true });
  return items;
}

/** 悬停提示：一眼看出有几条在跑、有没有异常 */
export function trayTooltip(input: TrayInput): string {
  const active = input.instances.filter((i) => i.state === "running" || i.state === "unhealthy").length;
  const bad = input.instances.filter((i) => i.state === "crashed" || i.state === "failed").length;
  const parts = [`CmdDeck · ${active} 个运行中`];
  if (bad > 0) parts.push(`${bad} 个异常`);
  return parts.join(" · ");
}
