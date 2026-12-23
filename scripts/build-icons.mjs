// Renders ui/icon.svg into the icons a desktop shortcut needs (`web-latex-mcp shortcut`) and the
// iOS app icons: ui/icons/icon-256.png (Linux), icon.ico (Windows), icon.icns (macOS),
// ios/WebLatexMCP/Assets.xcassets/AppIcon.appiconset/icon.png (1024×1024, opaque square), and
// Logo.imageset/logo.png (264×264, opaque square). Run `npm run build:icons` after changing
// ui/icon.svg, and commit the results: the canvas backend is a dev dependency here.
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'ui', 'icons');
const svg = await readFile(path.join(root, 'ui', 'icon.svg'));

async function png(size, { square = false } = {}) {
  // Sized in the SVG itself: without it, the image is drawn at its viewBox size and scaled up.
  let source = svg.toString('utf8').replace('<svg ', `<svg width="${size}" height="${size}" `);
  if (square) source = source.replace('rx="11"', 'rx="0"');
  const image = await loadImage(Buffer.from(source));
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  if (square) {
    ctx.fillStyle = '#1A1A2E';
    ctx.fillRect(0, 0, size, size);
  }
  ctx.drawImage(image, 0, 0, size, size);
  return canvas.encode('png');
}

/** An ICO whose entries are PNGs: a 6-byte header, a 16-byte directory entry each, then the data. */
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const dir = images.map(({ size, data }) => {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([header, ...dir, ...images.map((i) => i.data)]);
}

/** An ICNS of PNG entries: `icns` + total length, then type + length + data for each. */
function icns(entries) {
  const parts = entries.map(({ type, data }) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, 'ascii');
    h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8);
  h.write('icns', 0, 'ascii');
  h.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([h, body]);
}

await mkdir(out, { recursive: true });
const sizes = Object.fromEntries(
  await Promise.all([16, 32, 48, 128, 180, 192, 256, 512].map(async (s) => [s, await png(s)])),
);
await writeFile(path.join(out, 'icon-180.png'), await png(180, { square: true }));
await writeFile(path.join(out, 'icon-192.png'), sizes[192]);
await writeFile(path.join(out, 'icon-256.png'), sizes[256]);
await writeFile(path.join(out, 'icon-512.png'), sizes[512]);
await writeFile(path.join(out, 'icon-maskable-512.png'), await png(512, { square: true }));
await writeFile(
  path.join(out, 'icon.ico'),
  ico([16, 32, 48, 256].map((size) => ({ size, data: sizes[size] }))),
);
await writeFile(
  path.join(out, 'icon.icns'),
  icns([
    { type: 'icp4', data: sizes[16] },
    { type: 'icp5', data: sizes[32] },
    { type: 'ic07', data: sizes[128] },
    { type: 'ic08', data: sizes[256] },
    { type: 'ic09', data: sizes[512] },
  ]),
);
const iosAssets = path.join(root, 'ios', 'WebLatexMCP', 'Assets.xcassets');
await writeFile(
  path.join(iosAssets, 'AppIcon.appiconset', 'icon.png'),
  await png(1024, { square: true }),
);
await writeFile(
  path.join(iosAssets, 'Logo.imageset', 'logo.png'),
  await png(264, { square: true }),
);
console.log(
  `Wrote ${path.relative(root, out)}/icon-256.png, icon.ico, icon.icns, ` +
    'and iOS AppIcon/Logo PNGs',
);
