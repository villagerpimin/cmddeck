/** 从「粘贴进来的一整条 shell 命令」里拆出 cwd 与关联配置文件。 */

export interface ParsedCommand {
  /** `cd X && ...` 的 X；没有 cd 前缀时为 null */
  cwd: string | null;
  /** 真正要执行的命令 */
  cmd: string;
  /** 看起来像配置文件的参数（用于预填 profile.files） */
  files: string[];
}

/** 只认这些扩展名，避免把二进制或脚本误当配置文件 */
const CONFIG_EXT = /\.(toml|ya?ml|json|ini|conf|cfg|env|properties|plist)$/i;

/** 去掉一层成对的引号 */
function unquote(s: string): string {
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return s.slice(1, -1);
  }
  return s;
}

/** 按空白切分，但保留引号内的空格 */
function tokens(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of s) {
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === " " || ch === "\t") { if (cur !== "") { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur !== "") out.push(cur);
  return out;
}

/**
 * 解析粘贴的完整命令。无法解析（空串）返回 null，调用方应原样保留用户输入。
 *
 * 只拆**第一个** `cd X &&` 前缀：`cd /a && cd /b && run` 的 cmd 是 `cd /b && run`，
 * 因为 `/a` 只是路径中转，把它当 cwd 会跑错目录。
 */
export function parsePastedCommand(text: string): ParsedCommand | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;

  let cwd: string | null = null;
  let cmd = trimmed;

  const m = /^cd\s+((?:"[^"]*"|'[^']*'|\S+))\s*&&\s*([\s\S]+)$/.exec(trimmed);
  if (m !== null) {
    cwd = unquote(m[1] as string);
    cmd = (m[2] as string).trim();
  }
  if (cmd === "") return null;

  const files: string[] = [];
  for (const tok of tokens(cmd)) {
    if (tok.startsWith("-")) continue;              // 参数不是文件
    const bare = unquote(tok);
    if (CONFIG_EXT.test(bare)) files.push(bare);
  }

  return { cwd, cmd, files };
}

/** 表单里的实时预览：把 {var} 与 {env:NAME} 替换成可见文本（不做 shell 转义，只为展示）。 */
export function previewCommand(
  cmd: string,
  vars: Record<string, string>,
  env: Record<string, string> = {},
): { text: string; missing: string[] } {
  const missing: string[] = [];
  const text = cmd
    .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => env[name] ?? "")
    .replace(/\{([A-Za-z0-9_]+)\}/g, (_m, name: string) => {
      const v = vars[name];
      if (v === undefined) { missing.push(name); return `{${name}}`; }
      return v;
    });
  return { text, missing };
}
