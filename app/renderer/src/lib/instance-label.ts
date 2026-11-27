/**
 * 实例标签的统一规则（侧栏 / 概览 / Cmd+K 面板共用）。
 *
 * 单 profile 且名叫 default 时不显示 profile：配置文件通常已经写进 `cmd` 里，
 * 这个后缀恒为 default，只会白占一行。
 * 但**多 profile** 与**单条自定义 profile**（`profiles: worker`）仍然要显示，
 * 否则用户分不清当前状态、内存属于哪一份参数。
 */
export function showProfile(profileIds: readonly string[]): boolean {
  if (profileIds.length > 1) return true;
  return profileIds.length === 1 && profileIds[0] !== "default";
}

/**
 * 实例 id 的展示形式：不该显示 profile 时省掉 `/<profile>` 后缀。
 * 只影响展示——真正传给 supervisor 的 instanceId 始终是完整的 `cmd/profile`。
 */
export function instanceLabel(
  commandId: string,
  profileId: string | null,
  profileIds: readonly string[],
): string {
  if (profileId === null || profileId === "" || !showProfile(profileIds)) return commandId;
  return `${commandId}/${profileId}`;
}
