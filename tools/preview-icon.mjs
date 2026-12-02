// Text-mode preview of a PNG, for verifying an icon without an image viewer.
// Usage: node tools/preview-icon.mjs icons/128.png [cols]

import { inflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const file = process.argv[2] || 'icons/128.png';
const wantCols = Number(process.argv[3]) || 46;
const buf = readFileSync(file);

let pos = 8;
let width = 0;
let height = 0;
let colorType = 0;
const idat = [];
while (pos < buf.length) {
  const len = buf.readUInt32BE(pos);
  const type = buf.toString('ascii', pos + 4, pos + 8);
  const data = buf.subarray(pos + 8, pos + 8 + len);
  if (type === 'IHDR') {
    width = data.readUInt32BE(0);
    height = data.readUInt32BE(4);
    colorType = data[9];
  } else if (type === 'IDAT') idat.push(data);
  else if (type === 'IEND') break;
  pos += 12 + len;
}

const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
const raw = inflateSync(Buffer.concat(idat));
const stride = width * bpp;
const out = Buffer.alloc(height * stride);
let rp = 0;
for (let y = 0; y < height; y += 1) {
  const filter = raw[rp++];
  const line = raw.subarray(rp, rp + stride);
  rp += stride;
  for (let i = 0; i < stride; i += 1) {
    const a = i >= bpp ? out[y * stride + i - bpp] : 0;
    const b = y > 0 ? out[(y - 1) * stride + i] : 0;
    const c = i >= bpp && y > 0 ? out[(y - 1) * stride + i - bpp] : 0;
    let v = line[i];
    if (filter === 1) v += a;
    else if (filter === 2) v += b;
    else if (filter === 3) v += (a + b) >> 1;
    else if (filter === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[y * stride + i] = v & 0xff;
  }
}

// Legend, ordered by the icon palette.
const LEGEND = [
  [' ', [0, 0, 0, 0], 'empty'],
  ['.', [242, 169, 59], 'sun'],
  [':', [255, 205, 102], 'ray'],
  ['#', [24, 20, 28], 'ink/ring'],
  ['H', [233, 121, 168], 'fur'],
  ['o', [255, 240, 235], 'cream'],
  ['!', [214, 69, 65], 'red'],
];

function classify(r, g, b, a) {
  if (a < 40) return 0;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 1; i < LEGEND.length; i += 1) {
    const [r2, g2, b2] = LEGEND[i][1];
    const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}

// Downsample with aspect correction (terminal cells are ~2x taller than wide).
const cols = Math.min(wantCols, width);
const stepX = width / cols;
const rows = Math.max(1, Math.round((height / stepX) / 2));
const grid = [];
for (let ry = 0; ry < rows; ry += 1) {
  const line = [];
  for (let rx = 0; rx < cols; rx += 1) {
    const counts = new Array(LEGEND.length).fill(0);
    const x0 = Math.floor(rx * stepX);
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil((rx + 1) * stepX)));
    const y0 = Math.floor(ry * stepX * 2);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil((ry + 1) * stepX * 2)));
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const o = (y * width + x) * bpp;
        counts[classify(out[o], out[o + 1], out[o + 2], bpp === 4 ? out[o + 3] : 255)] += 1;
      }
    }
    let best = 0;
    for (let i = 1; i < counts.length; i += 1) if (counts[i] > counts[best]) best = i;
    line.push(LEGEND[best][0]);
  }
  grid.push(line.join(''));
}

console.log(grid.join('\n'));
console.log('');
console.log(LEGEND.map(([ch, , name]) => `${ch}=${name}`).join('  '));
console.log(`# ${width}x${height} type=${colorType}`);