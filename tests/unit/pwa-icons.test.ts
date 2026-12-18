import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';

const publicRoot = new URL('../../web/public/', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, publicRoot));

type Icon = { src: string; sizes: string; type: string; purpose?: string };
const manifest = JSON.parse(read('manifest.webmanifest').toString()) as {
  icons: Icon[];
  shortcuts: { icons: Icon[] }[];
};
const worker = read('sw.js').toString();
const index = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');

function readGeneratedPng(src: string, size: number) {
  const buffer = read(new URL(src, 'http://localhost').pathname.slice(1));
  assert.equal(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(buffer.readUInt32BE(16), size);
  assert.equal(buffer.readUInt32BE(20), size);
  assert.equal(buffer[24], 8);
  assert.equal(buffer[25], 6); // RGBA
  const idat = [];
  for (let offset = 8; offset < buffer.length; ) {
    const length = buffer.readUInt32BE(offset);
    if (buffer.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      idat.push(buffer.subarray(offset + 8, offset + 8 + length));
    }
    offset += length + 12;
  }
  const pixels = inflateSync(Buffer.concat(idat));
  const stride = size * 4 + 1;
  assert.equal(pixels.length, stride * size);
  const background = pixels.readUInt32BE(1);
  let markPixels = 0;
  let extent = 0;
  for (let y = 0; y < size; y++) {
    assert.equal(pixels[y * stride], 0); // The icon generator emits unfiltered rows.
    for (let x = 0; x < size; x++) {
      const pixel = pixels.readUInt32BE(y * stride + 1 + x * 4);
      assert.equal(pixel & 0xff, 255);
      if (pixel !== background) {
        markPixels++;
        extent = Math.max(extent, Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2));
      }
    }
  }
  assert.ok(markPixels > 0, 'icon contains a visible mark');
  return extent;
}

test('PWA icons and shortcuts resolve to the right-size, cached assets', () => {
  assert.deepEqual(
    manifest.icons.map(({ sizes, purpose }) => [sizes, purpose]),
    [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']],
  );
  for (const icon of [...manifest.icons, ...manifest.shortcuts.flatMap(({ icons }) => icons)]) {
    assert.ok(worker.includes(`'${icon.src}'`), `uncached icon: ${icon.src}`);
    readGeneratedPng(icon.src, Number(icon.sizes.split('x')[0]));
  }
  for (const icon of manifest.icons.filter(({ purpose }) => purpose === 'any')) {
    assert.ok(index.includes(`"${icon.src}"`));
  }
  assert.deepEqual(read('logo.svg'), read('icon.svg'));
});

test('maskable mark is smaller, opaque, and fully inside the safe circle', () => {
  const standard = manifest.icons.find(({ purpose, sizes }) => purpose === 'any' && sizes === '512x512')!;
  const maskable = manifest.icons.find(({ purpose }) => purpose === 'maskable')!;
  const normalExtent = readGeneratedPng(standard.src, 512);
  const maskableExtent = readGeneratedPng(maskable.src, 512);
  assert.ok(maskableExtent < 512 * 0.4);
  assert.ok(maskableExtent < normalExtent);
});
