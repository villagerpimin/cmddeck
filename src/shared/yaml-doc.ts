import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { isMap, isSeq, parseDocument } from "yaml";
import type { Document, YAMLSeq } from "yaml";
import { ConfigError } from "./schema.ts";

/**
 * 保注释的文档级读写（spec §6.1.1 写入策略）。
 *
 * 三条铁律：
 * 1. 一律在既有 Document 上原位改节点，绝不 `parse` → 全量 `dump`——重建节点会丢注释；
 * 2. 只写调用方显式给出的键，补齐的默认值绝不能落盘（否则文件几轮之后就没法手改了）；
 * 3. 写盘前做 mtime 冲突检测，不一致就抛 ConflictError 且不覆盖。
 */

/** 读文件的结果：原文 + mtime（mtime 是后续写盘的冲突判据） */
export interface DocSnapshot {
  text: string;
  mtimeMs: number;
}

/** mtime 差值容忍度：文件系统时间戳精度不足 1 ms 时不该误报冲突 */
const MTIME_TOLERANCE_MS = 1;

/** 期望 mtime 与磁盘不符 */
export class ConflictError extends Error {
  readonly name = "ConflictError";
  constructor(message: string) {
    super(message);
  }
}

/** 顶层键名：与 schema.ts 的字段一一对应 */
const COMMANDS = "commands";
const GROUPS = "groups";
const VERSION = "version";

/** 把文本解析成 Document；语法错误包成 ConfigError（与 loadConfig 的报错风格一致） */
export function loadDoc(text: string): Document.Parsed {
  const doc = parseDocument(text);
  const first = doc.errors[0];
  if (first !== undefined) throw new ConfigError(`YAML 解析失败：${first.message}`);
  ensureVersion(doc);
  return doc;
}

/**
 * 按 id 找命令节点并逐字段改写；不存在则追加到末尾。
 * 只写 input 里出现过的键：`io` / `restart` 这类有默认值的字段没出现在 input 里就不写。
 */
export function upsertCommand(doc: Document.Parsed, input: Record<string, unknown>): void {
  const id = requireId(input, "command");
  const seq = ensureSeq(doc, COMMANDS);
  const idx = indexOfId(seq, id);
  if (idx === -1) {
    seq.add(doc.createNode(pruneUndefined(input)));
    return;
  }
  writeFields(doc, [COMMANDS, idx], input);
}

/** 删除命令；返回是否真的删掉了 */
export function removeCommand(doc: Document.Parsed, id: string): boolean {
  return removeById(doc.get(COMMANDS), id);
}

/**
 * 按 ids 重排某个分组内的命令；`group === null` 表示重排没有分组的命令。
 * 实现只替换「属于该分组」的那些槽位，别的分组的命令连位置都不动。
 */
export function reorderCommands(doc: Document.Parsed, group: string | null, ids: string[]): void {
  const seq = doc.get(COMMANDS);
  if (!isSeq(seq)) return;
  reorderSeq(seq, ids, (item) => groupOf(item) === group);
}

/** 分组名称 → id 片段：ASCII 转小写，其余当分隔符；全中文会得到空串 */
function slugifyGroupName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** 已被占用的分组 id：声明过的 groups 与命令里引用的 group 都算 */
function takenGroupIds(doc: Document.Parsed): Set<string> {
  const taken = new Set<string>();
  const groups = doc.get(GROUPS);
  if (isSeq(groups)) {
    for (const item of groups.items) {
      const id = isMap(item) ? item.get("id") : undefined;
      if (typeof id === "string" && id !== "") taken.add(id);
    }
  }
  const commands = doc.get(COMMANDS);
  if (isSeq(commands)) {
    for (const item of commands.items) {
      const group = groupOf(item);
      if (group !== null && group !== "") taken.add(group);
    }
  }
  return taken;
}

/**
 * 新分组的 id 由程序生成，界面上只让用户填名称。
 * ASCII 名称取 slug（`Media Stack` → `media-stack`），拿不到可读片段就用 `group-N`；
 * 与现有 id 冲突时递增序号，保证一定能落进配置。
 */
export function nextGroupId(doc: Document.Parsed, name: string): string {
  const taken = takenGroupIds(doc);
  const slug = slugifyGroupName(name);
  if (slug !== "") {
    if (!taken.has(slug)) return slug;
    for (let n = 2; ; n += 1) {
      const candidate = `${slug}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }
  for (let n = 1; ; n += 1) {
    const candidate = `group-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * 针对 groups 的 upsert：带 id 是改写已有分组，不带 id 就是新建、由程序生成 id。
 * 只写 input 里出现过的键，注释与未知字段都留在原地。
 */
export function upsertGroup(doc: Document.Parsed, input: Record<string, unknown>): void {
  const seq = ensureSeq(doc, GROUPS);
  const explicitId = typeof input.id === "string" && input.id !== "" ? input.id : null;
  const name = typeof input.name === "string" ? input.name : "";
  if (explicitId === null && name.trim() === "") throw new ConfigError("新建分组缺少 name");
  const id = explicitId ?? nextGroupId(doc, name);
  const idx = indexOfId(seq, id);
  if (idx === -1) {
    seq.add(doc.createNode(pruneUndefined({ ...input, id })));
    return;
  }
  writeFields(doc, [GROUPS, idx], input);
}

/** 删除分组；返回是否真的删掉了 */
export function removeGroup(doc: Document.Parsed, id: string): boolean {
  return removeById(doc.get(GROUPS), id);
}

/** 读文件原文与 mtime；ENOENT 原样抛出（调用方决定怎么报） */
export async function readDocFile(path: string): Promise<DocSnapshot> {
  const text = await readFile(path, "utf8");
  const info = await stat(path);
  return { text, mtimeMs: info.mtimeMs };
}

/**
 * 原子写：`${path}.tmp` → rename，返回新 mtime。
 * expectedMtime 与磁盘差超过 1 ms 直接抛 ConflictError，磁盘内容一个字节都不动。
 */
export async function writeDocFile(
  path: string,
  doc: Document.Parsed,
  expectedMtime?: number,
): Promise<number> {
  if (expectedMtime !== undefined) {
    const info = await stat(path);
    if (Math.abs(info.mtimeMs - expectedMtime) > MTIME_TOLERANCE_MS) {
      throw new ConflictError(
        `文件已被外部修改：${path}（期望 mtime ${expectedMtime}，磁盘上是 ${info.mtimeMs}），本次不覆盖`,
      );
    }
  }
  ensureVersion(doc);
  const tmp = `${path}.tmp`;
  try {
    await writeFile(tmp, doc.toString(), "utf8");
    await rename(tmp, path);
  } catch (err) {
    // 失败也要清掉临时文件，不能给用户留半份 YAML
    await unlink(tmp).catch(() => {
      // 本来就没写出来
    });
    throw err;
  }
  return (await stat(path)).mtimeMs;
}

/** 顶层 version 缺失时补 1；其余不动（spec §6.1.1 版本迁移） */
function ensureVersion(doc: Document.Parsed): void {
  if (doc.get(VERSION) === undefined) doc.set(VERSION, 1);
}

/** 取一个顶层数组节点；没有就建一个空的 */
function ensureSeq(doc: Document.Parsed, key: string): YAMLSeq {
  const existing = doc.get(key);
  if (existing === undefined || existing === null) {
    doc.set(key, doc.createNode([]));
    const created = doc.get(key);
    if (!isSeq(created)) throw new ConfigError(`配置里的 ${key} 不是数组，无法原位改写`);
    return created;
  }
  if (!isSeq(existing)) throw new ConfigError(`配置里的 ${key} 不是数组，无法原位改写`);
  return existing;
}

/** 按 id 找下标；找不到返回 -1 */
function indexOfId(seq: YAMLSeq, id: string): number {
  return seq.items.findIndex((item) => isMap(item) && item.get("id") === id);
}

/** 删除数组里 id 匹配的项；返回是否真的删掉了 */
function removeById(node: unknown, id: string): boolean {
  if (!isSeq(node)) return false;
  const before = node.items.length;
  node.items = node.items.filter((item) => !(isMap(item) && item.get("id") === id));
  return node.items.length !== before;
}

/**
 * 逐键写 map：`doc.setIn([...path, key], value)` 只替换该键的值节点，
 * 键的注释（commentBefore / 行内 comment）与相邻节点都留在原地。
 */
function writeFields(doc: Document.Parsed, path: Array<string | number>, input: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(input)) {
    // id 是定位键，不重写；undefined 等于「没设过」，一律不写
    if (key === "id" || value === undefined) continue;
    doc.setIn([...path, key], value);
  }
}

/** 重排：只重排 inScope 的项，其余项原地不动 */
function reorderSeq(seq: YAMLSeq, ids: string[], inScope: (item: unknown) => boolean): void {
  const scoped = seq.items.filter(inScope);
  const byId = new Map<string, unknown>();
  for (const item of scoped) {
    const id = isMap(item) ? item.get("id") : undefined;
    if (typeof id === "string") byId.set(id, item);
  }
  const ordered: unknown[] = [];
  const used = new Set<unknown>();
  for (const id of ids) {
    const item = byId.get(id);
    if (item !== undefined && !used.has(item)) {
      ordered.push(item);
      used.add(item);
    }
  }
  // ids 里漏掉的项按原顺序追加在末尾：重排不该顺手删命令
  for (const item of scoped) {
    if (!used.has(item)) ordered.push(item);
  }
  let cursor = 0;
  seq.items = seq.items.map((item) => (inScope(item) ? ordered[cursor++] : item));
}

/** 取命令项的分组；缺省与显式 null 都算「没有分组」 */
function groupOf(item: unknown): string | null {
  const value = isMap(item) ? item.get("group") : undefined;
  return value === undefined || value === null ? null : String(value);
}

/** 定位用的 id 必须是非空字符串 */
function requireId(input: Record<string, unknown>, kind: string): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new ConfigError(`${kind} 必须是一个对象`);
  }
  const id = input.id;
  if (typeof id !== "string" || id === "") throw new ConfigError(`${kind} 缺少 id`);
  return id;
}

/** 去掉值为 undefined 的键（JSON 里不会有，但内部调用可能传） */
function pruneUndefined(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
