// Generates the PWA icons without native image libraries.
// Usage: node tools/gen-icons.mjs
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

function insideRoundedRect(x, y, size, radius, inset) {
  const min = inset;
  const max = size - inset;
  if (x < min || y < min || x >= max || y >= max) return false;
  const cx = Math.min(Math.max(x, min + radius), max - radius);
  const cy = Math.min(Math.max(y, min + radius), max - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function render(size, padRatio) {
  const ss = 4;
  const S = size * ss;
  const big = Buffer.alloc(S * S * 4);
  const bg = [11, 12, 14, 255];
  const fg = [255, 122, 69, 255];
  const inset = S * padRatio;
  const radius = S * 0.215;
  const cx = S * 0.43;
  const cy = S * 0.5;
  const outer = S * 0.2;
  const inner = S * 0.11;
  const stemX0 = S * 0.625;
  const stemX1 = S * 0.723;
  const stemY0 = S * 0.295;
  const stemY1 = S * 0.705;

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const idx = (y * S + x) * 4;
      if (!insideRoundedRect(x, y, S, radius, inset)) {
        big[idx + 3] = 0;
        continue;
      }
      big[idx] = bg[0];
      big[idx + 1] = bg[1];
      big[idx + 2] = bg[2];
      big[idx + 3] = 255;
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const ring = dist <= outer && dist >= inner;
      const stem = x >= stemX0 && x <= stemX1 && y >= stemY0 && y <= stemY1;
      if (ring || stem) {
        big[idx] = fg[0];
        big[idx + 1] = fg[1];
        big[idx + 2] = fg[2];
      }
    }
  }

  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const idx = ((y * ss + sy) * S + (x * ss + sx)) * 4;
          const alpha = big[idx + 3] / 255;
          r += big[idx] * alpha;
          g += big[idx + 1] * alpha;
          b += big[idx + 2] * alpha;
          a += big[idx + 3];
        }
      }
      const count = ss * ss;
      const alpha = a / count;
      const idx = (y * size + x) * 4;
      if (alpha === 0) {
        out[idx + 3] = 0;
        continue;
      }
      const weight = a / 255;
      out[idx] = Math.round(r / weight);
      out[idx + 1] = Math.round(g / weight);
      out[idx + 2] = Math.round(b / weight);
      out[idx + 3] = Math.round(alpha);
    }
  }
  return png(size, size, out);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'icon-192.png'), render(192, 0.06));
fs.writeFileSync(path.join(outDir, 'icon-512.png'), render(512, 0.06));
console.log('Generated PWA icons in', outDir);
