// Generates the extension icons as PNGs without any dependency.
// Style: "Ну, погоди!" cartoon — a pink hare in side profile, face looking
// RIGHT, ears up, sitting inside a warm sun disc. The disc's black outline is
// the ring of a power symbol (a gap at the top), so the icon doubles as a
// power/on button.
// Run: node tools/make-icons.mjs

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'icons');

// --- PNG writer ------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;   // bit depth
  header[9] = 6;   // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1);
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- palette ---------------------------------------------------------------

const INK = [36, 28, 34];        // #241c22 — outlines, ring, eye
const SUN = [242, 169, 59];      // warm orange disc
const SUN_ALT = [255, 205, 102]; // lighter sunburst wedge
const FUR = [233, 121, 168];     // hare pink
const CREAM = [255, 244, 236];   // muzzle / inner ear
const RED = [214, 69, 65];       // nose / blush

function mix(a, b, t) {
  return [
    a[0] * (1 - t) + b[0] * t,
    a[1] * (1 - t) + b[1] * t,
    a[2] * (1 - t) + b[2] * t,
  ];
}

// --- geometry (all in units of the icon, origin top-left, y grows down) -----
// Everything is laid out around the centre (0.5, 0.5) at ONE scale, so the
// proportions never distort and nothing is clipped by the disc.

const DISC_R = 0.45;   // sun disc radius
const RING_OUT = 0.49; // outer edge of the black power-ring
const OUTLINE = 0.018; // dark outline width around the hare

// Ears (drawn back-to-front), long ellipses pointing up.
const EAR_BACK = { cx: 0.415, cy: 0.275, rx: 0.058, ry: 0.150, rot: -0.12 };
const EAR_FRONT = { cx: 0.525, cy: 0.255, rx: 0.052, ry: 0.140, rot: 0.10 };
// Head, muzzle (to the right = facing right), nose, eye.
const HEAD = { cx: 0.475, cy: 0.565, rx: 0.185, ry: 0.160, rot: 0 };
const MUZZLE = { cx: 0.635, cy: 0.605, rx: 0.115, ry: 0.092, rot: 0 };
const NOSE = { cx: 0.735, cy: 0.585, rx: 0.030, ry: 0.024, rot: 0 };
const EYE = { cx: 0.560, cy: 0.505, rx: 0.032, ry: 0.038, rot: 0 };
const EYE_SPARK = { cx: 0.569, cy: 0.493, rx: 0.011, ry: 0.013, rot: 0 };
const CHEEK = { cx: 0.645, cy: 0.648, rx: 0.046, ry: 0.028, rot: 0 };

function inEllipse(x, y, e, grow = 0) {
  const dx = x - e.cx;
  const dy = y - e.cy;
  const c = Math.cos(e.rot);
  const s = Math.sin(e.rot);
  const xr = dx * c + dy * s;
  const yr = -dx * s + dy * c;
  const rx = e.rx + grow;
  const ry = e.ry + grow;
  return (xr * xr) / (rx * rx) + (yr * yr) / (ry * ry) <= 1;
}

function makeIcon(size) {
  const samples = 4;
  const total = samples * samples;
  const data = Buffer.alloc(size * size * 4);

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const x = (px + (sx + 0.5) / samples) / size;
          const y = (py + (sy + 0.5) / samples) / size;

          const dx = x - 0.5;
          const dy = y - 0.5;
          const dist = Math.hypot(dx, dy);

          let color = null;
          let alpha = 1;

          // 1) Transparent everywhere outside the ring.
          if (dist > RING_OUT) {
            alpha = 0;
          } else if (dist > DISC_R) {
            // 2) Black power-ring, with a gap at the top (12 o'clock).
            const ang = Math.atan2(dy, dx); // -PI..PI, top = -PI/2
            const inGap = Math.abs(ang + Math.PI / 2) < 0.30;
            if (inGap) alpha = 0;
            else color = INK;
          } else {
            // 3) Sun disc with a subtle 12-wedge sunburst.
            const ang = Math.atan2(dy, dx) + Math.PI;
            const step = (Math.PI * 2) / 12;
            color = (ang % step) < step * 0.5 ? SUN : SUN_ALT;
          }

          // 4) Hare, back to front. Outline first, then fill.
          // Back ear.
          if (inEllipse(x, y, EAR_BACK, OUTLINE)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, EAR_BACK)) { color = FUR; alpha = 1; }
          if (inEllipse(x, y, { ...EAR_BACK, rx: EAR_BACK.rx * 0.5, ry: EAR_BACK.ry * 0.72 })) {
            color = CREAM; alpha = 1;
          }
          // Front ear.
          if (inEllipse(x, y, EAR_FRONT, OUTLINE)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, EAR_FRONT)) { color = FUR; alpha = 1; }
          if (inEllipse(x, y, { ...EAR_FRONT, rx: EAR_FRONT.rx * 0.5, ry: EAR_FRONT.ry * 0.72 })) {
            color = CREAM; alpha = 1;
          }
          // Head.
          if (inEllipse(x, y, HEAD, OUTLINE)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, HEAD)) { color = FUR; alpha = 1; }
          // Muzzle.
          if (inEllipse(x, y, MUZZLE, OUTLINE)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, MUZZLE)) { color = CREAM; alpha = 1; }
          // Cheek blush.
          if (inEllipse(x, y, CHEEK)) { color = mix(FUR, RED, 0.45); alpha = 1; }
          // Nose.
          if (inEllipse(x, y, NOSE, OUTLINE * 0.6)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, NOSE)) { color = RED; alpha = 1; }
          // Philtrum (short line down from the nose).
          if (Math.abs(x - 0.725) < 0.008 && y > 0.605 && y < 0.655) { color = INK; alpha = 1; }
          // Eye + spark.
          if (inEllipse(x, y, EYE)) { color = INK; alpha = 1; }
          if (inEllipse(x, y, EYE_SPARK)) { color = CREAM; alpha = 1; }

          if (alpha > 0 && color) {
            r += color[0] * alpha;
            g += color[1] * alpha;
            b += color[2] * alpha;
          }
          a += alpha;
        }
      }

      const offset = (py * size + px) * 4;
      if (a > 0) {
        const weight = a / total;
        data[offset] = Math.round(r / a);
        data[offset + 1] = Math.round(g / a);
        data[offset + 2] = Math.round(b / a);
        data[offset + 3] = Math.round(weight * 255);
      }
    }
  }

  return png(size, size, data);
}

mkdirSync(OUT, { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const file = join(OUT, `${size}.png`);
  writeFileSync(file, makeIcon(size));
  console.log(`wrote ${file}`);
}