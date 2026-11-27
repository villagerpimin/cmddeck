/**
 * 复制一条命令的配置。
 *
 * 语义：编辑命令页上的字段（cmd / cwd / env / profiles / configFiles / restart / health …）
 * 原样带过去，只把 `id` 换成不撞车的新值、`name` 标成「副本」。
 * 纯函数，不碰 IPC 也不改入参，方便单测。
 */

/** id 与名称各自一套后缀：id 走 `-copy`，中文名走「副本」 */
const ID_SUFFIX = "-copy";
const NAME_SUFFIX = " 副本";

/** 取字符串字段；缺省 / 非字符串时回落到 fallback */
function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback;
}

/**
 * 在 base 后面追加 suffix，撞车就继续加序号。
 * 候选空间无限而 taken 有限，循环必然终止，不需要额外上限。
 */
function uniqueValue(base: string, suffix: string, taken: readonly string[], numbered: (n: number) => string): string {
  const used = new Set(taken);
  const first = `${base}${suffix}`;
  if (!used.has(first)) return first;
  for (let n = 2; ; n += 1) {
    const candidate = numbered(n);
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * 生成复制后的命令配置。
 *
 * @param source      `commands.get` 拿到的原始命令（YAML 字段，含 UI 不暴露的键）
 * @param takenIds    现有命令 id，用来避开重复
 * @param takenNames  现有显示名，让副本名字一眼能区分
 */
export function buildDuplicateCommand(
  source: Record<string, unknown>,
  takenIds: readonly string[],
  takenNames: readonly string[],
): Record<string, unknown> {
  const sourceId = str(source.id, "command");
  const sourceName = str(source.name, sourceId);
  return {
    ...source,
    // 先展开 source 再覆盖：source 里的 id/name 是旧值，必须被替换掉
    id: uniqueValue(sourceId, ID_SUFFIX, takenIds, (n) => `${sourceId}${ID_SUFFIX}-${n}`),
    name: uniqueValue(sourceName, NAME_SUFFIX, takenNames, (n) => `${sourceName}${NAME_SUFFIX} ${n}`),
  };
}
