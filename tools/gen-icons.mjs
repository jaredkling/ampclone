// Generates the PWA icons without native image libraries.
// Usage: node tools/gen-icons.mjs
//
// The mark matches web/public/icon.svg: a lowercase k on the safety-orange
// palette. PNGs are full-bleed (square background) so they also work as
// maskable icons; the SVG keeps the rounded-square silhouette for favicons.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const outDir = path.resolve(import.meta.dirname, '../web/public');

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function png(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Point-to-segment capsule test; used for the rounded k strokes. */
function inCapsule(x, y, x1, y1, x2, y2, radius) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lengthSq = dx * dx + dy * dy;
  let t = lengthSq === 0 ? 0 : ((x - x1) * dx + (y - y1) * dy) / lengthSq;
  t = Math.max(0, Math.min(1, t));
  const px = x1 + t * dx;
  const py = y1 + t * dy;
  const ox = x - px;
  const oy = y - py;
  return ox * ox + oy * oy <= radius * radius;
}

function render(size) {
  const ss = 4;
  const S = size * ss;
  const scale = S / 512;
  const bg = [11, 12, 14];
  const fg = [255, 122, 69];

  // Geometry mirrors web/public/icon.svg (512x512 viewBox).
  const stem = [187, 143, 187, 369, 31];
  const upper = [212, 268, 340, 150, 30];
  const lower = [212, 268, 340, 382, 30];
  const strokes = [stem, upper, lower].map(([x1, y1, x2, y2, r]) => [
    x1 * scale,
    y1 * scale,
    x2 * scale,
    y2 * scale,
    r * scale,
  ]);

  const big = Buffer.alloc(S * S * 3);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const idx = (y * S + x) * 3;
      const mark = strokes.some(([x1, y1, x2, y2, r]) => inCapsule(x, y, x1, y1, x2, y2, r));
      const color = mark ? fg : bg;
      big[idx] = color[0];
      big[idx + 1] = color[1];
      big[idx + 2] = color[2];
    }
  }

  const out = Buffer.alloc(size * size * 4);
  const count = ss * ss;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const idx = ((y * ss + sy) * S + (x * ss + sx)) * 3;
          r += big[idx];
          g += big[idx + 1];
          b += big[idx + 2];
        }
      }
      const idx = (y * size + x) * 4;
      out[idx] = Math.round(r / count);
      out[idx + 1] = Math.round(g / count);
      out[idx + 2] = Math.round(b / count);
      out[idx + 3] = 255;
    }
  }
  return png(size, size, out);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon-192.png'), render(192));
fs.writeFileSync(path.join(outDir, 'icon-512.png'), render(512));
console.log('Generated PWA icons in', outDir);
