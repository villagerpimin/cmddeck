/** 展示用的格式化：只关心人眼能不能快速比较量级，不追求精确到字节 */

/**
 * 字节数 → 「12 KB / 1.4 GB」这种可读文本。
 * null / 0 / 负数一律给「—」：0 B 与「没在跑」在界面上是两回事，别让它们长得一样。
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
