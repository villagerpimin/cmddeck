/** 从 ~/.zshrc 里抓 alias，生成命令草稿。纯函数，CLI 与 GUI 共用。 */

export interface AliasDraft {
  /** 建议的命令 id（已 sanitize，可被用户改） */
  id: string;
  /** alias 名，作为命令的展示名 */
  name: string;
  /** alias 展开后的命令 */
  cmd: string;
}

/** `alias` 行：name 允许带 - 和 .，值允许三种引号形式 */
const ALIAS_RE = /^\s*alias\s+(-g\s+)?([A-Za-z0-9_.-]+)=(?:'([^']*)'|"([^"]*)"|(\S+))\s*$/;

/** 把 alias 名变成合法的命令 id：只留字母数字，其余转 -，去掉首尾 - */
export function toCommandId(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "alias" : cleaned;
}

/**
 * 解析 zshrc 文本，返回去重后的草稿（同名 alias 只保留第一次出现的）。
 *
 * 跳过：注释行、`alias -g`（全局 alias 不是命令）、值里含 `$` 的（展开依赖 shell 状态，
 * 存成命令后行为会变）、以及以 `sudo`/`cd` 开头的（不是常驻命令）。
 */
export function parseAliases(text: string): AliasDraft[] {
  const seen = new Set<string>();
  const out: AliasDraft[] = [];
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("#")) continue;
    const m = ALIAS_RE.exec(line);
    if (m === null) continue;
    if (m[1] !== undefined) continue;                 // alias -g
    const name = m[2] as string;
    const value = (m[3] ?? m[4] ?? m[5] ?? "").trim();
    if (value === "") continue;
    if (value.includes("$")) continue;                // 依赖运行时变量的展开，不适合静态存
    if (/^(sudo|cd)\b/.test(value)) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ id: toCommandId(name), name, cmd: value });
  }
  return out;
}
