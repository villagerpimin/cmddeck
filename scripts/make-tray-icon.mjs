/**
 * 生成菜单栏托盘图标（`>_` 提示符），输出 base64 PNG。
 *
 * 为什么要手写：菜单栏要的是 18pt 的 template image（纯黑 + alpha，系统自动着色），
 * AI 生成图在这个尺寸会糊成一团，彩色图也不符合 template 的用途。
 * 这里按「到线段的距离」算覆盖率，自带抗锯齿，形状可控。
 *
 * 用法：node scripts/make-tray-icon.mjs           → 黑白（template）
 *      node scripts/make-tray-icon.mjs alert      → 固定红色（异常态）
 */
import { deflateSync } from "node:zlib";

const SIZE = 36;          // 2x，按 scaleFactor 2 显示成 18pt
const STROKE = 3.4;
const mode = process.argv[2] ?? "normal";

/** 点到线段的距离 */
function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** 形状：`>` 两笔 + 右下角一条下划线。内容 bbox 19×16，在 36 里左右上下都居中 */
const SEGMENTS = [
  [8.5, 10, 16.5, 18],
  [16.5, 18, 8.5, 26],
  [19.5, 26, 27.5, 26],
];

/** 覆盖率 0..1，边缘按半步长做线性过渡（够用的抗锯齿） */
function coverage(x, y) {
  let d = Infinity;
  for (const [x1, y1, x2, y2] of SEGMENTS) d = Math.min(d, distToSegment(x, y, x1, y1, x2, y2));
  return Math.max(0, Math.min(1, STROKE / 2 + 0.5 - d));
}

function buildPixels() {
  // template image 用纯黑 + alpha；alert 用固定红（template 会把颜色压成黑白，红色告警就没了）
  const [r, g, b] = mode === "alert" ? [0xe5, 0x53, 0x4b] : [0, 0, 0];
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  let p = 0;
  for (let y = 0; y < SIZE; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < SIZE; x++) {
      // 像素中心采样
      raw[p++] = r;
      raw[p++] = g;
      raw[p++] = b;
      raw[p++] = Math.round(coverage(x + 0.5, y + 0.5) * 255);
    }
  }
  return raw;
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(raw) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

process.stdout.write(encodePng(buildPixels()).toString("base64"));
