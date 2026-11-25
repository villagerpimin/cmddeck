/**
 * 输入校验的纯函数：对话框里就地报错，不等 IPC 回来才告诉用户哪里填错。
 * 时间返回 null 表示通过，返回字符串就是给用户看的错误文案。
 */

/** 分组 id：字母开头，其后允许字母、数字、下划线与短横线 */
const GROUP_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

/** 分组 id 的校验；空值单独报，避免提示「格式不对」而误导 */
export function validateGroupId(value: string): string | null {
  const id = value.trim();
  if (id === "") return "分组 id 不能为空";
  if (!GROUP_ID.test(id)) return "只能用字母、数字、下划线、短横线，且以字母开头";
  return null;
}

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

/** 在 validateConfigPath 之上再查一遍字面重复，避免同一路径被登记两次 */
export function validateNewConfigPath(value: string, taken: readonly string[]): string | null {
  const base = validateConfigPath(value);
  if (base !== null) return base;
  return taken.includes(value.trim()) ? "这个路径已经登记过了" : null;
}
