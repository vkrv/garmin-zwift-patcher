// Generates crisp PNG icons (16/32/48/128) with no dependencies: a rounded blue tile,
// a white watch face and a small green check mark.
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(new URL('..', import.meta.url).pathname);
const outDir = join(root, 'icons');
mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c;
  const table = crc32.table ?? (crc32.table = Array.from({ length: 256 }, (_, n) => {
    c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  }));
  let crc = 0xffffffff;
  for (const b of buf) crc = table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Signed distance helpers in unit coordinates (0..1)
const sdRoundRect = (x, y, cx, cy, hw, hh, r) => {
  const qx = Math.abs(x - cx) - hw + r;
  const qy = Math.abs(y - cy) - hh + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};
const sdCircle = (x, y, cx, cy, r) => Math.hypot(x - cx, y - cy) - r;
function sdSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay, wx = px - ax, wy = py - ay;
  const t = Math.max(0, Math.min(1, (wx * vx + wy * vy) / (vx * vx + vy * vy)));
  return Math.hypot(wx - t * vx, wy - t * vy);
}

function render(size) {
  const SS = 4; // supersampling
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let acc = [0, 0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / size;
          const v = (y + (sy + 0.5) / SS) / size;
          let col = [0, 0, 0, 0];
          if (sdRoundRect(u, v, 0.5, 0.5, 0.48, 0.48, 0.2) <= 0) col = [11, 60, 120, 255];
          // watch strap
          if (sdRoundRect(u, v, 0.5, 0.5, 0.13, 0.44, 0.05) <= 0 && sdRoundRect(u, v, 0.5, 0.5, 0.48, 0.48, 0.2) <= 0) col = [30, 100, 180, 255];
          // watch body
          if (sdCircle(u, v, 0.5, 0.5, 0.31) <= 0) col = [235, 240, 248, 255];
          if (sdCircle(u, v, 0.5, 0.5, 0.25) <= 0) col = [16, 32, 56, 255];
          // check mark
          const d = Math.min(sdSegment(u, v, 0.38, 0.51, 0.47, 0.60), sdSegment(u, v, 0.47, 0.60, 0.63, 0.41));
          if (d <= 0.04) col = [52, 211, 120, 255];
          for (let i = 0; i < 4; i++) acc[i] += col[i];
        }
      }
      const n = SS * SS;
      const a = acc[3] / n;
      const o = (y * size + x) * 4;
      // un-premultiply not needed: colors are opaque or transparent black
      px[o] = Math.round(acc[0] / n / (a ? a / 255 : 1) * (a ? 1 : 0));
      px[o + 1] = Math.round(acc[1] / n / (a ? a / 255 : 1) * (a ? 1 : 0));
      px[o + 2] = Math.round(acc[2] / n / (a ? a / 255 : 1) * (a ? 1 : 0));
      px[o + 3] = Math.round(a);
    }
  }
  return encodePng(size, px);
}

for (const s of [16, 32, 48, 128]) {
  writeFileSync(join(outDir, `icon-${s}.png`), render(s));
}
console.log('icons written to', outDir);
