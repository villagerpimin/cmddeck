import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/**
 * 展开 `~` 与 `~/x`。
 *
 * 用户在配置里写 `~/Works/Frp` 是最自然的写法；不展开的话 `resolve()` 会把它
 * 拼成 `<base>/~/Works/Frp`——一个永远不存在的路径，而且失败时毫无提示。
 * 只处理 `~` 和 `~/`，`~user` 这种形式不支持（也用不到）。
 */
export function expandTilde(p: string, home: string = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return resolve(home, p.slice(2));
  return p;
}

/** 先展开 `~`，再按「绝对路径原样 / 相对路径挂到 base」解析 */
/** 先展开 `~`，再按「绝对路径原样 / 相对路径挂到 base」解析。home 可注入，只为可测。 */
export function resolveFrom(p: string, base: string, home: string = homedir()): string {
  const expanded = expandTilde(p, home);
  return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}
