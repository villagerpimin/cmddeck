import type { CommandDef, ProfileDef } from "./types.ts";

/** 模板里引用了未定义的 {var} 时抛出 */
export class MissingVarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissingVarError";
  }
}

/**
 * POSIX 单引号转义：单引号内一切字符都是字面量，内部的 ' 用 '\'' 闭合再续。
 * 这样 {var} 的值里即使有空格、$、反引号也不会被 shell 解释。
 */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

const ENV_RE = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const VAR_RE = /\{([A-Za-z0-9_]+)\}/g;

/**
 * 把 {var} / {env:NAME} 替换成 shell 安全的单引号字面量。
 * 顺序不能换：先做 {{ }} 转义（换成哨兵），否则转义内容会被后续正则吃掉。
 */
export function resolveTemplate(
  t: string,
  vars: Record<string, string>,
  env: Record<string, string> = {},
): string {
  const LEFT = "\u0000L";
  const RIGHT = "\u0000R";
  let out = t.replaceAll("{{", LEFT).replaceAll("}}", RIGHT);
  out = out.replace(ENV_RE, (_m, name: string) => shQuote(env[name] ?? ""));
  out = out.replace(VAR_RE, (_m, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new MissingVarError(`缺少变量 {${name}}`);
    return shQuote(value);
  });
  return out.replaceAll(LEFT, "{").replaceAll(RIGHT, "}");
}

/**
 * 组装一次 spawn 的 argv 与 env。
 * - argv = def.shell + [解析后的命令]（shell 缺省值已在 parseConfig 里由 defaults.shell 补齐）
 * - env = baseEnv 里只保留 string 值，再被 def.env 覆盖
 * - commandLine 保留未替换的模板：只用于展示/落盘，不作判据
 */
export function buildArgv(
  def: CommandDef,
  profile: ProfileDef,
  baseEnv: NodeJS.ProcessEnv,
): { argv: string[]; commandLine: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, def.env);
  const resolved = resolveTemplate(def.cmd, profile.vars, env);
  return { argv: [...def.shell, resolved], commandLine: def.cmd, env };
}
