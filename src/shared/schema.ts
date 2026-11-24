import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { resolveFrom } from "./paths.ts";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { CommandDef, Config, GroupDef, ProfileDef } from "./types.ts";

/** 配置层的可预期错误：zod 校验失败、版本不支持、引用不存在、YAML 语法错误 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// zod 4 的 z.object() 默认 strip 未知键，必须用 looseObject 才能「未知字段原样保留」（设计 6.1.1）
const restartSchema = z.looseObject({
  policy: z.enum(["never", "on-failure", "always"]).default("on-failure"),
  maxRestarts: z.number().int().min(0).default(0), // 0 = 不限
  // zod 4 的 .default() 会短路（不解析默认值内部），嵌套对象用 .prefault({}) 才能吃到子字段默认值
  backoff: z
    .looseObject({
      initialMs: z.number().int().min(0).default(1000),
      maxMs: z.number().int().min(0).default(60000),
    })
    .prefault({}),
  resetAfterMs: z.number().int().min(0).default(60000),
});

const healthSchema = z.looseObject({
  type: z.enum(["process", "tcp", "http", "none"]).default("none"),
  target: z.string().nullable().default(null),
  intervalMs: z.number().int().min(1).default(5000),
  timeoutMs: z.number().int().min(1).default(2000),
  failures: z.number().int().min(1).default(3),
});

const profileSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().optional(),
  vars: z.record(z.string(), z.string()).default({}),
  files: z.array(z.string()).default([]),
});

/** 用户手动登记的配置文件：路径 + 一句备注，写在命令级（不属于某个 profile） */
const configFileSchema = z.looseObject({
  path: z.string().min(1),
  note: z.string().nullable().default(null),
});

const commandSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().optional(),
  description: z.string().nullable().default(null),
  kind: z.enum(["daemon", "task"]).default("daemon"),
  cmd: z.string().min(1),
  cwd: z.string().min(1),
  shell: z.array(z.string()).nullable().optional(), // 缺省/null 都回落到 defaults.shell
  env: z.record(z.string(), z.string()).default({}),
  group: z.string().nullable().default(null),
  dependsOn: z.array(z.string()).default([]),
  restart: restartSchema.prefault({}),
  health: healthSchema.prefault({}),
  io: z.enum(["pty", "pipe"]).default("pty"),
  maxStartWaitMs: z.number().int().min(0).default(30000),
  notesFile: z.string().nullable().default(null),
  /** 用户手动登记、可在界面里编辑的配置文件（路径相对 cwd 或绝对，支持 ~） */
  configFiles: z.array(configFileSchema).default([]),
  profiles: z.array(profileSchema).default([]),
});

const groupSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string().optional(),
  order: z.enum(["sequential", "parallel"]).default("sequential"),
});

const configSchema = z.looseObject({
  version: z.number().int().default(1),
  defaults: z
    .looseObject({
      shell: z.array(z.string()).min(1).default(["/bin/zsh", "-lc"]),
      env: z.record(z.string(), z.string()).default({}),
    })
    .prefault({}),
  groups: z.array(groupSchema).default([]),
  commands: z.array(commandSchema).default([]),
});

/** 把 zod issues 拼成一条带字段路径的 message，方便定位配置里出错的那一行 */
function formatIssues(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  return issues
    .map((i) => `${i.path.length > 0 ? i.path.map(String).join(".") : "<root>"}: ${i.message}`)
    .join("; ");
}

/** 未声明 profiles 时自动补一个 default profile */
function defaultProfile(): ProfileDef {
  return { id: "default", name: "default", vars: {}, files: [] };
}

/**
 * 引用完整性校验：command id 重复、group 不存在、dependsOn 指向不存在的目标。
 * dependsOn 按 spec §10 支持两种写法：commandId（任一 profile 即可）与 instanceId（`cmd/profile`）。
 */
function validateReferences(data: z.infer<typeof configSchema>): void {
  const commandIds = new Set<string>();
  // 展开后的实例 id 集合：未声明 profiles 时按 default profile 记
  const instanceIds = new Set<string>();
  for (const c of data.commands) {
    if (commandIds.has(c.id)) throw new ConfigError(`command id 重复：${c.id}`);
    commandIds.add(c.id);
    for (const p of c.profiles.length > 0 ? c.profiles : [{ id: "default" }]) {
      instanceIds.add(`${c.id}/${p.id}`);
    }
  }
  const groupIds = new Set(data.groups.map((g) => g.id));
  for (const c of data.commands) {
    if (c.group !== null && !groupIds.has(c.group)) {
      throw new ConfigError(`command ${c.id} 的 group "${c.group}" 不存在`);
    }
    for (const dep of c.dependsOn) {
      // command/profile 形式的依赖必须精确命中实例；裸命令名命中命令即可
      const known = dep.includes("/") ? instanceIds.has(dep) : commandIds.has(dep);
      if (!known) {
        throw new ConfigError(`command ${c.id} 的 dependsOn "${dep}" 不存在（既不是命令 id 也不是实例 id）`);
      }
    }
  }
}

/**
 * 校验并展开配置：补默认值、合 defaults、解析相对 cwd。
 * baseDir 是相对 cwd 的解析基准（commands.yaml 所在目录），默认取当前工作目录。
 */
export function parseConfig(raw: unknown, baseDir: string = process.cwd()): Config {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`配置校验失败：${formatIssues(parsed.error.issues)}`);
  }
  const data = parsed.data;
  if (data.version !== 1) {
    throw new ConfigError(`配置版本 ${data.version} 不受支持，本版本只接受 1（可能由更新版本创建）`);
  }
  validateReferences(data);

  const commands: CommandDef[] = data.commands.map((c) => ({
    ...c,
    name: c.name ?? c.id,
    // 相对 cwd 必须按 baseDir 解析，否则会落到 supervisor 自己的进程目录
    // cwd 支持 ~ 展开；相对路径按 commands.yaml 所在目录解析
    cwd: resolveFrom(c.cwd, baseDir),
    // shell 的缺省值来自 defaults.shell，命令级优先
    shell: c.shell ?? data.defaults.shell,
    // defaults.env 合入每个命令，命令级优先
    env: { ...data.defaults.env, ...c.env },
    profiles:
      c.profiles.length > 0
        ? c.profiles.map((p) => ({ ...p, name: p.name ?? p.id }))
        : [defaultProfile()],
  }));
  const groups: GroupDef[] = data.groups.map((g) => ({ ...g, name: g.name ?? g.id }));

  return { ...data, baseDir, version: 1, defaults: data.defaults, groups, commands };
}

/** 读文件 + YAML 解析 + parseConfig；ENOENT 原样抛出，YAML 语法错误包成 ConfigError */
export async function loadConfig(path: string): Promise<Config> {
  const text = await readFile(path, "utf8");
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    throw new ConfigError(`YAML 解析失败（${path}）：${err instanceof Error ? err.message : String(err)}`);
  }
  return parseConfig(raw, dirname(resolve(path)));
}
