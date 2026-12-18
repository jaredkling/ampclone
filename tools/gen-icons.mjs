// Generates the PWA icons by rasterising web/public/icon.svg.
// Usage: node tools/gen-icons.mjs
//
// The vector tile and mark in web/public/icon.svg are the single source of
// truth. The first rect supplies the full-bleed PNG background; only the
// foreground is scaled for the maskable safe circle.
//
// Outputs (SVG app logo and full-bleed square PNGs):
//   web/public/logo.svg
//   web/public/icon-192.png
//   web/public/icon-512.png
//   web/public/icon-maskable.png   (mark inside the 80% maskable safe zone)
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const outDir = path.resolve(import.meta.dirname, '../web/public');
const svgPath = path.join(outDir, 'icon.svg');

// --- parse the SVG into flat draw ops -------------------------------------
function parseSvg(text) {
  const viewBox = text.match(/viewBox="([^"]+)"/)[1].split(/[\s,]+/).map(Number);
  const ops = [];
  for (const [, tag, attrs] of text.matchAll(/<(rect|path)\b([^>]*)\/>/g)) {
    const a = Object.fromEntries(
      [...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    );
    if (tag === 'rect') {
      const x = Number(a.x ?? 0);
      const y = Number(a.y ?? 0);
      const w = Number(a.width);
      const h = Number(a.height);
      const r = Math.min(Number(a.rx ?? 0), w / 2, h / 2);
      ops.push({ fill: a.fill ?? '#000', polys: [roundedRect(x, y, w, h, r)] });
    } else {
      ops.push({ fill: a.fill ?? '#000', polys: flatten(a.d) });
    }
  }
  return { viewBox, ops };
}

function roundedRect(x, y, w, h, r) {
  const pts = [];
  const arc = (cx, cy, from, to) => {
    const steps = 16;
    for (let i = 0; i <= steps; i++) {
      const t = from + ((to - from) * i) / steps;
      pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
    }
  };
  arc(x + w - r, y + r, -Math.PI / 2, 0);
  arc(x + w - r, y + h - r, 0, Math.PI / 2);
  arc(x + r, y + h - r, Math.PI / 2, Math.PI);
  arc(x + r, y + r, Math.PI,Math.PI * 1.5);
  return pts;
}

const ARITY = { M: 2, m: 2, L: 2, l: 2, C: 6, c: 6, Z: 0, z: 0 };

/** Flatten SVG path data into polylines (cubics subdivided into segments). */
function flatten(d, steps = 10) {
  const toks = d.match(/[MmLlCcZz]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const polys = [];
  let poly = [];
  let cmd = null;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  for (let i = 0; i < toks.length; ) {
    if (typeof toks[i] === 'string' && /[A-Za-z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === 'Z' || cmd === 'z') {
      if (poly.length) polys.push(poly);
      poly = [];
      cx = sx;
      cy = sy;
      cmd = null;
      continue;
    }
    const v = toks.slice(i, i + ARITY[cmd]).map(Number);
    i += ARITY[cmd];
    if (cmd === 'M' || cmd === 'm') {
      let x = v[0];
      let y = v[1];
      if (cmd === 'm') {
        x += cx;
        y += cy;
      }
      if (poly.length) polys.push(poly);
      poly = [[x, y]];
      cx = sx = x;
      cy = sy = y;
      cmd = cmd === 'M' ? 'L' : 'l';
    } else if (cmd === 'L' || cmd === 'l') {
      let x = v[0];
      let y = v[1];
      if (cmd === 'l') {
        x += cx;
        y += cy;
      }
      poly.push([x, y]);
      cx = x;
      cy = y;
    } else if (cmd === 'C' || cmd === 'c') {
      const abs = cmd === 'C';
      const x1 = abs ? v[0] : cx + v[0];
      const y1 = abs ? v[1] : cy + v[1];
      const x2 = abs ? v[2] : cx + v[2];
      const y2 = abs ? v[3] : cy + v[3];
      const x3 = abs ? v[4] : cx + v[4];
      const y3 = abs ? v[5] : cy + v[5];
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        poly.push([
          u * u * u * cx + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
          u * u * u * cy + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3,
        ]);
      }
      cx = x3;
      cy = y3;
    }
  }
  if (poly.length) polys.push(poly);
  return polys;
}

// --- rasterise -------------------------------------------------------------
const SS = 4; // supersampling factor

/** Paint the mark over a solid, full-bleed tile. */
function rasterise(ops, viewBox, size, markScale, background) {
  const [, , VW, VH] = viewBox;
  const W = size * SS;
  const H = size * SS;
  const px = new Uint8Array(W * H * 3);
  const { r: red, g: green, b: blue } = hex(background);
  for (let i = 0; i < W * H; i++) {
    px[i * 3] = red;
    px[i * 3 + 1] = green;
    px[i * 3 + 2] = blue;
  }
  const mapX = (x) => (0.5 + (x / VW - 0.5) * markScale) * W;
  const mapY = (y) => (0.5 + (y / VH - 0.5) * markScale) * H;

  for (const op of ops) {
    const { r, g, b } = hex(op.fill);
    const polys = op.polys.map((poly) => poly.map(([x, y]) => [mapX(x), mapY(y)]));

    let minY = Infinity;
    let maxY = -Infinity;
    for (const poly of polys) {
      for (const [, y] of poly) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(H - 1, Math.ceil(maxY));
    for (let row = y0; row <= y1; row++) {
      const yc = row + 0.5;
      const xs = [];
      for (const poly of polys) {
        for (let k = 0, m = poly.length; k < m; k++) {
          const [ax, ay] = poly[k];
          const [bx, by] = poly[(k + 1) % m];
          if (ay === by) continue;
          if (yc >= Math.min(ay, by) && yc < Math.max(ay, by)) {
            xs.push(ax + ((yc - ay) / (by - ay)) * (bx - ax));
          }
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k] - 0.5));
        const xb = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5));
        for (let x = xa; x <= xb; x++) {
          const i = (row * W + x) * 3;
          px[i] = r;
          px[i + 1] = g;
          px[i + 2] = b;
        }
      }
    }
  }

  // box-downsample to the requested size
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * W + (x * SS + dx)) * 3;
          r += px[i];
          g += px[i + 1];
          b += px[i + 2];
        }
      }
      const n = SS * SS;
      const o = (y * size + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return out;
}

function hex(s) {
  const v = s.replace('#', '');
  const full = v.length === 3 ? [...v].map((c) => c + c).join('') : v;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

// --- PNG encoding ---------------------------------------------------------
function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function png(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- main -----------------------------------------------------------------
const svgText = fs.readFileSync(svgPath, 'utf8');
const { viewBox, ops: [tile, ...mark] } = parseSvg(svgText);
const [x, y, width, height] = viewBox;
if (x !== 0 || y !== 0 || width <= 0 || width !== height || !tile || mark.length === 0) {
  throw new Error('Expected a square, zero-origin icon with a background and mark');
}

const maskScale = 0.94;
const safeRadius = width * 0.4;
for (const { polys } of mark) {
  for (const poly of polys) {
    for (const [x, y] of poly) {
      if (Math.hypot(x - width / 2, y - height / 2) * maskScale >= safeRadius - width / 512) {
        throw new Error('Maskable icon mark exceeds the 40% safe radius');
      }
    }
  }
}

fs.writeFileSync(path.join(outDir, 'logo.svg'), svgText);

const jobs = [
  ['icon-192.png', 192, 1],
  ['icon-512.png', 512, 1],
  ['icon-maskable.png', 512, maskScale],
];
for (const [name, size, scale] of jobs) {
  const rgba = rasterise(mark, viewBox, size, scale, tile.fill);
  fs.writeFileSync(path.join(outDir, name), png(size, size, rgba));
}
console.log('Generated Klamp logo and PWA icons in', outDir);
