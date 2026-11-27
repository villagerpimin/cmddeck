/**
 * 输入校验的纯函数：对话框里就地报错，不等 IPC 回来才告诉用户哪里填错。
 * 时间返回 null 表示通过，返回字符串就是给用户看的错误文案。
 */

/** 显示名只要求非空：中文、空格都允许 */
export function validateGroupName(value: string): string | null {
  return value.trim() === "" ? "显示名不能为空" : null;
}

/** 配置文件路径：非空、无换行；具体能不能读到由后端判断 */
export function validateConfigPath(value: string): string | null {
  const path = value.trim();
  if (path === "") return "路径不能为空";
  if (/[\n\r\0]/.test(path)) return "路径里不能有换行符";
  return null;
}

/** 新建分组时的显示名校验：除空值外还挡掉重名，避免侧栏出现两个分不清的组 */
export function validateNewGroupName(value: string, taken: readonly string[]): string | null {
  const base = validateGroupName(value);
  if (base !== null) return base;
  return taken.includes(value.trim()) ? "已经有同名分组了" : null;
}

/** 在 validateConfigPath 之上再查一遍字面重复，避免同一路径被登记两次 */
export function validateNewConfigPath(value: string, taken: readonly string[]): string | null {
  const base = validateConfigPath(value);
  if (base !== null) return base;
  return taken.includes(value.trim()) ? "这个路径已经登记过了" : null;
}

/** 命令显示名：非空；换行会把侧栏排版撑坏，一起挡掉 */
export function validateCommandName(value: string): string | null {
  const name = value.trim();
  if (name === "") return "显示名不能为空";
  if (/[\n\r\0]/.test(name)) return "显示名里不能有换行符";
  return null;
}
