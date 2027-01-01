import fs from 'node:fs';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { encodeDdsDXT1, encodeDdsDXT5, encodeDdsRGBA8888 } from './ddsEncoder.js';
import { SatelliteTexture } from '../services/satellite.js';
import { BiomeProfile } from './biomes.js';
import { getAppPaths } from '../paths.js';

function getPbrDir(): string {
  return getAppPaths().pbrDir;
}

interface RawImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

const pbrImageCache = new Map<string, RawImage | null>();

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function hash2d(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise2d(x: number, y: number, period: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const x0 = ((xi % period) + period) % period;
  const x1 = (x0 + 1) % period;
  const y0 = ((yi % period) + period) % period;
  const y1 = (y0 + 1) % period;
  const n00 = hash2d(x0, y0, seed);
  const n10 = hash2d(x1, y0, seed);
  const n01 = hash2d(x0, y1, seed);
  const n11 = hash2d(x1, y1, seed);
  return (n00 * (1 - u) + n10 * u) * (1 - v) + (n01 * (1 - u) + n11 * u) * v;
}

function fbmTileable(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let total = 0, amp = 0.5, freq = baseFreq, norm = 0;
  for (let o = 0; o < octaves; o++) {
    total += amp * valueNoise2d(u * freq, v * freq, freq, seed + o * 31);
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return total / norm;
}

function resizeRgba(src: RawImage, targetW: number, targetH: number): RawImage {
  if (src.width === targetW && src.height === targetH) {
    return { width: targetW, height: targetH, rgba: new Uint8Array(src.rgba) };
  }
  const out = new Uint8Array(targetW * targetH * 4);
  for (let y = 0; y < targetH; y++) {
    const sy = (y / targetH) * src.height;
    const y0 = Math.min(src.height - 1, Math.floor(sy));
    const y1 = Math.min(src.height - 1, y0 + 1);
    const dy = sy - y0;
    for (let x = 0; x < targetW; x++) {
      const sx = (x / targetW) * src.width;
      const x0 = Math.min(src.width - 1, Math.floor(sx));
      const x1 = Math.min(src.width - 1, x0 + 1);
      const dx = sx - x0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;
      const o = (y * targetW + x) * 4;

      const w00 = (1 - dx) * (1 - dy);
      const w10 = dx * (1 - dy);
      const w01 = (1 - dx) * dy;
      const w11 = dx * dy;

      out[o] = clampByte(src.rgba[i00] * w00 + src.rgba[i10] * w10 + src.rgba[i01] * w01 + src.rgba[i11] * w11);
      out[o + 1] = clampByte(src.rgba[i00 + 1] * w00 + src.rgba[i10 + 1] * w10 + src.rgba[i01 + 1] * w01 + src.rgba[i11 + 1] * w11);
      out[o + 2] = clampByte(src.rgba[i00 + 2] * w00 + src.rgba[i10 + 2] * w10 + src.rgba[i01 + 2] * w01 + src.rgba[i11 + 2] * w11);
      out[o + 3] = clampByte(src.rgba[i00 + 3] * w00 + src.rgba[i10 + 3] * w10 + src.rgba[i01 + 3] * w01 + src.rgba[i11 + 3] * w11);
    }
  }
  return { width: targetW, height: targetH, rgba: out };
}

function loadPbrFile(baseName: string, targetSize: number): RawImage | null {
  const cacheKey = `${baseName}_${targetSize}`;
  if (pbrImageCache.has(cacheKey)) return pbrImageCache.get(cacheKey)!;

  for (const ext of ['jpg', 'png']) {
    const filePath = path.join(getPbrDir(), `${baseName}.${ext}`);
    if (!fs.existsSync(filePath)) continue;
    try {
      const buf = fs.readFileSync(filePath);
      let raw: RawImage;
      if (ext === 'jpg') {
        const dec = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
        raw = { width: dec.width, height: dec.height, rgba: dec.data };
      } else {
        const png = PNG.sync.read(buf);
        raw = { width: png.width, height: png.height, rgba: new Uint8Array(png.data) };
      }
      const resized = resizeRgba(raw, targetSize, targetSize);
      pbrImageCache.set(cacheKey, resized);
      return resized;
    } catch {
      // ignore corrupted asset
    }
  }
  pbrImageCache.set(cacheKey, null);
  return null;
}

function tintCopy(src: RawImage, rMult: number, gMult: number, bMult: number, desat = 0): RawImage {
  const out = new Uint8Array(src.rgba.length);
  for (let i = 0; i < src.rgba.length; i += 4) {
    let r = src.rgba[i] * rMult;
    let g = src.rgba[i + 1] * gMult;
    let b = src.rgba[i + 2] * bMult;
    if (desat > 0) {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      r = r + (lum - r) * desat;
      g = g + (lum - g) * desat;
      b = b + (lum - b) * desat;
    }
    out[i] = clampByte(r);
    out[i + 1] = clampByte(g);
    out[i + 2] = clampByte(b);
    out[i + 3] = src.rgba[i + 3];
  }
  return { width: src.width, height: src.height, rgba: out };
}

function flatNormalImage(size: number): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = 128;
    rgba[i * 4 + 1] = 128;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = 255;
  }
  return { width: size, height: size, rgba };
}

function solidColorImage(size: number, r: number, g: number, b: number, a = 255): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = a;
  }
  return { width: size, height: size, rgba };
}

function rgbaToJpegDataUrl(img: RawImage, maxSize = 512, quality = 80): string {
  const target = Math.min(maxSize, img.width);
  const small = img.width > target ? resizeRgba(img, target, Math.round((img.height * target) / img.width)) : img;
  const encoded = jpeg.encode({ data: Buffer.from(small.rgba), width: small.width, height: small.height }, quality);
  return `data:image/jpeg;base64,${encoded.data.toString('base64')}`;
}

function rgbaToPngDataUrl(img: RawImage, maxSize = 256): string {
  const target = Math.min(maxSize, img.width);
  const small = img.width > target ? resizeRgba(img, target, Math.round((img.height * target) / img.width)) : img;
  const png = new PNG({ width: small.width, height: small.height });
  png.data = Buffer.from(small.rgba);
  const buf = PNG.sync.write(png);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

/**
 * Generates a realistic botanical alpha-tested leafy branch cluster (nt_leaves) for WorldLaps-style ksTree trees!
 * Has woody twig stems radiating dozens of individual organic leaves with real daylight gaps so sunlight
 * casts lacy dappled shadows onto the road!
 */
function generateBotanicalLeavesTexture(
  size: number,
  isPine: boolean,
  tint: [number, number, number],
  seed: number
): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  const plotPixel = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const ix = Math.round(x);
    const iy = Math.round(y);
    if (ix < 0 || ix >= size || iy < 0 || iy >= size) return;
    const idx = (iy * size + ix) * 4;
    if (a > rgba[idx + 3]) {
      rgba[idx] = clampByte(r * tint[0]);
      rgba[idx + 1] = clampByte(g * tint[1]);
      rgba[idx + 2] = clampByte(b * tint[2]);
      rgba[idx + 3] = clampByte(a);
    }
  };

  let rng = seed * 9973 + 12345;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  const drawSegment = (x0: number, y0: number, x1: number, y1: number, thick: number, rgb: [number, number, number]) => {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist * 1.4));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const cx = x0 + (x1 - x0) * t;
      const cy = y0 + (y1 - y0) * t;
      const rad = thick * (1 - t * 0.45);
      for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
        for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
          if (dx * dx + dy * dy <= rad * rad) {
            plotPixel(cx + dx, cy + dy, rgb[0], rgb[1], rgb[2], 255);
          }
        }
      }
    }
  };

  if (isPine) {
    // Radiating pine boughs covered with hundreds of crisp dark-green needle sprays
    const cx = size * 0.5;
    const cy = size * 0.88;
    const branches = 11;
    for (let b = 0; b < branches; b++) {
      const frac = b / (branches - 1);
      const angle = -Math.PI * 0.88 + frac * Math.PI * 0.76 + (rand() - 0.5) * 0.14;
      const len = size * (0.45 + Math.sin(frac * Math.PI) * 0.36);
      const ex = cx + Math.cos(angle) * len;
      const ey = cy + Math.sin(angle) * len;
      drawSegment(cx, cy, ex, ey, size * 0.011, [74, 56, 38]);

      // Sub-twigs & dense pine needles along each branch
      const needleCount = 58;
      for (let k = 0; k < needleCount; k++) {
        const t = 0.12 + (k / needleCount) * 0.88;
        const bx = cx + (ex - cx) * t;
        const by = cy + (ey - cy) * t;
        for (const side of [-1, 1]) {
          const nAng = angle + side * (0.45 + rand() * 0.55);
          const nLen = size * (0.045 + (1 - t * 0.5) * 0.055) * (0.7 + rand() * 0.5);
          const shade = 0.55 + t * 0.45 + (rand() - 0.5) * 0.25;
          drawSegment(
            bx,
            by,
            bx + Math.cos(nAng) * nLen,
            by + Math.sin(nAng) * nLen,
            size * 0.0085,
            [30 * shade, 64 * shade, 32 * shade]
          );
        }
      }
    }
  } else {
    // Deciduous oak/beech twig cluster with 180+ individual pointed leaves + real open sky gaps
    const cx = size * 0.5;
    const cy = size * 0.92;
    const twigs = 9;
    const leafSpots: Array<{ x: number; y: number; ang: number; sz: number; shade: number }> = [];

    for (let b = 0; b < twigs; b++) {
      const frac = b / (twigs - 1);
      const angle = -Math.PI * 0.85 + frac * Math.PI * 0.70 + (rand() - 0.5) * 0.18;
      const len = size * (0.46 + Math.sin(frac * Math.PI) * 0.34);
      const ex = cx + Math.cos(angle) * len;
      const ey = cy + Math.sin(angle) * len;
      drawSegment(cx, cy, ex, ey, size * 0.01, [78, 60, 40]);

      for (let k = 0; k < 24; k++) {
        const t = 0.18 + rand() * 0.86;
        const spread = (rand() - 0.5) * size * 0.14;
        const px = cx + (ex - cx) * t - Math.sin(angle) * spread;
        const py = cy + (ey - cy) * t + Math.cos(angle) * spread;
        leafSpots.push({
          x: px,
          y: py,
          ang: angle + (rand() - 0.5) * 2.2,
          sz: size * (0.042 + rand() * 0.038),
          shade: 0.55 + t * 0.45 + (rand() - 0.5) * 0.3,
        });
      }
    }

    // Draw pointed almond-shaped botanical leaves with central vein highlight
    for (const lf of leafSpots) {
      const cosA = Math.cos(lf.ang);
      const sinA = Math.sin(lf.ang);
      const rx = lf.sz;
      const ry = lf.sz * 0.54;
      const rInt = Math.ceil(rx + 2);
      const warmShift = rand() > 0.72 ? 16 : 0;

      for (let dy = -rInt; dy <= rInt; dy++) {
        for (let dx = -rInt; dx <= rInt; dx++) {
          const lx = (dx * cosA + dy * sinA) / rx;
          const ly = (-dx * sinA + dy * cosA) / ry;
          // Pointed oval leaf equation
          const d = lx * lx + (ly * ly) / Math.max(0.2, 1 - Math.abs(lx) * 0.55);
          if (d <= 1.0) {
            const vein = Math.abs(ly) < 0.1 ? 1.12 : 1.0;
            const edgeDark = 0.82 + (1 - d) * 0.25;
            const m = lf.shade * vein * edgeDark;
            plotPixel(
              lf.x + dx,
              lf.y + dy,
              (48 + warmShift) * m,
              (96 + warmShift * 0.5) * m,
              34 * m,
              255
            );
          }
        }
      }
    }
  }

  // Fill transparent RGB pixels with dark foliage color so mipmaps never bleed white/black halos!
  for (let i = 0; i < size * size; i++) {
    if (rgba[i * 4 + 3] === 0) {
      rgba[i * 4] = clampByte(38 * tint[0]);
      rgba[i * 4 + 1] = clampByte(66 * tint[1]);
      rgba[i * 4 + 2] = clampByte(28 * tint[2]);
    }
  }

  return { width: size, height: size, rgba };
}

/**
 * Generates ragged organic alpha-tested asphalt edge strip (asphalt_edge.dds) so road edges
 * blend organically into gravel/grass without artificial straight lines!
 */
function generateAsphaltEdgeTexture(asphaltBase: RawImage, size = 256): RawImage {
  const src = resizeRgba(asphaltBase, size, size);
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size; // u=0 is inner asphalt side, u=1 is outer grass side
      const noise = fbmTileable(u, v, 8, 4, 333);
      const fine = hash2d(x, y, 334);
      const threshold = 0.18 + noise * 0.62 + (fine - 0.5) * 0.15;
      const alpha = u < threshold ? 255 : 0;
      const i = (y * size + x) * 4;
      // Dustier/gravelly toward outer edge
      const dust = Math.min(1, u * 0.9);
      rgba[i] = clampByte(src.rgba[i] * (1 - dust * 0.35) + 115 * dust * 0.35);
      rgba[i + 1] = clampByte(src.rgba[i + 1] * (1 - dust * 0.35) + 106 * dust * 0.35);
      rgba[i + 2] = clampByte(src.rgba[i + 2] * (1 - dust * 0.35) + 92 * dust * 0.35);
      rgba[i + 3] = alpha;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates alpha-tested roadside grass & weed tuft (verge_tuft.dds).
 */
function generateVergeTuftTexture(size: number, tint: [number, number, number]): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  let rng = 8821;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  for (let b = 0; b < 46; b++) {
    const startX = size * (0.14 + rand() * 0.72);
    const lean = (rand() - 0.5) * size * 0.36;
    const h = size * (0.35 + rand() * 0.56);
    const dry = rand() > 0.65;
    const baseR = dry ? 132 : 52 + rand() * 28;
    const baseG = dry ? 124 : 92 + rand() * 44;
    const baseB = dry ? 62 : 34 + rand() * 20;

    for (let s = 0; s <= 40; s++) {
      const t = s / 40;
      const x = startX + lean * t * t;
      const y = size - 1 - h * t;
      const w = Math.max(1, (1 - t) * (size * 0.018));
      const shade = 0.55 + t * 0.55;
      for (let dx = -Math.ceil(w); dx <= Math.ceil(w); dx++) {
        const ix = Math.round(x + dx);
        const iy = Math.round(y);
        if (ix >= 0 && ix < size && iy >= 0 && iy < size) {
          const idx = (iy * size + ix) * 4;
          rgba[idx] = clampByte(baseR * shade * tint[0]);
          rgba[idx + 1] = clampByte(baseG * shade * tint[1]);
          rgba[idx + 2] = clampByte(baseB * shade * tint[2]);
          rgba[idx + 3] = 255;
        }
      }
    }
  }
  for (let i = 0; i < size * size; i++) {
    if (rgba[i * 4 + 3] === 0) {
      rgba[i * 4] = 56;
      rgba[i * 4 + 1] = 84;
      rgba[i * 4 + 2] = 38;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates wooden/metal garden fence texture with alpha cutouts (fence.dds).
 */
function generateFenceTexture(size = 256): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const picket = (x % 32) < 18 && v > 0.08;
      const rail = Math.abs(v - 0.30) < 0.055 || Math.abs(v - 0.74) < 0.055;
      const idx = (y * size + x) * 4;
      if (picket || rail) {
        const wood = fbmTileable(u * 4, v, 8, 3, 555);
        rgba[idx] = clampByte(108 + (wood - 0.5) * 32);
        rgba[idx + 1] = clampByte(84 + (wood - 0.5) * 24);
        rgba[idx + 2] = clampByte(60 + (wood - 0.5) * 18);
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 90;
        rgba[idx + 1] = 72;
        rgba[idx + 2] = 54;
        rgba[idx + 3] = 0;
      }
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates a clean, realistic Central European pastel mineral-stucco plaster texture (mapped in real meters!).
 * Fine mineral grain + subtle trowel micro-variation — ZERO blotchy stains and ZERO baked wallpaper windows!
 */
function generateCleanPastelPlaster(
  baseRGB: [number, number, number],
  size: number,
  seed: number
): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Gentle large-scale sunlight warmth variation (±2.5) + fine stucco sand grain (±4.5)
      const trowel = (fbmTileable(u, v, 4, 3, seed) - 0.5) * 7.5;
      const micro = (fbmTileable(u, v, 24, 2, seed + 19) - 0.5) * 5.0;
      const grain = (hash2d(x, y, seed + 37) - 0.5) * 6.5;
      const delta = trowel + micro + grain;
      const idx = (y * size + x) * 4;
      rgba[idx] = clampByte(baseRGB[0] + delta);
      rgba[idx + 1] = clampByte(baseRGB[1] + delta * 0.98);
      rgba[idx + 2] = clampByte(baseRGB[2] + delta * 0.95);
      rgba[idx + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates a subtle fine-stucco normal map so pastel plaster catches crisp raking sunlight without looking concrete-pitted.
 */
function generateCleanPlasterNormal(size: number, seed: number): RawImage {
  const hField = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      hField[y * size + x] =
        fbmTileable(u, v, 16, 3, seed) * 0.55 + hash2d(x, y, seed + 5) * 0.45;
    }
  }
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size;
      const xr = (x + 1) % size;
      const yd = (y - 1 + size) % size;
      const yu = (y + 1) % size;
      const dx = (hField[y * size + xr] - hField[y * size + xl]) * 0.95;
      const dy = (hField[yu * size + x] - hField[yd * size + x]) * 0.95;
      const nz = 1.0;
      const len = Math.hypot(dx, dy, nz) || 1;
      const idx = (y * size + x) * 4;
      rgba[idx] = clampByte(((-dx / len) * 0.5 + 0.5) * 255);
      rgba[idx + 1] = clampByte(((-dy / len) * 0.5 + 0.5) * 255);
      rgba[idx + 2] = clampByte(((nz / len) * 0.5 + 0.5) * 255);
      rgba[idx + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates a realistic architectural plinth / sokl texture (dressed stone / textured grey-warm base render, mapped in meters).
 */
function generateBuildingPlinthTexture(size: number): { diff: RawImage; nm: RawImage } {
  const diff = new Uint8Array(size * size * 4);
  const hField = new Float32Array(size * size);
  const rows = 4;
  const cols = 4;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rowIdx = Math.floor(v * rows);
    const rowFrac = (v * rows) % 1;
    const rowOffset = (rowIdx % 2) * 0.5;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const colPos = (u * cols + rowOffset) % cols;
      const colIdx = Math.floor(colPos);
      const colFrac = colPos % 1;

      const isMortar = rowFrac < 0.06 || colFrac < 0.035;
      const blockTone = (hash2d(colIdx, rowIdx, 821) - 0.5) * 16;
      const stoneNoise = (fbmTileable(u, v, 14, 3, 822) - 0.5) * 18;
      const fine = (hash2d(x, y, 823) - 0.5) * 9;
      const idx = (y * size + x) * 4;

      if (isMortar) {
        const m = 122 + fine * 0.5;
        diff[idx] = clampByte(m);
        diff[idx + 1] = clampByte(m - 1);
        diff[idx + 2] = clampByte(m - 3);
        diff[idx + 3] = 255;
        hField[y * size + x] = 0.25;
      } else {
        const base = 154 + blockTone + stoneNoise + fine;
        diff[idx] = clampByte(base + 3);
        diff[idx + 1] = clampByte(base + 1);
        diff[idx + 2] = clampByte(base - 4);
        diff[idx + 3] = 255;
        hField[y * size + x] = 0.72 + stoneNoise * 0.006;
      }
    }
  }

  const nm = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size;
      const xr = (x + 1) % size;
      const yd = (y - 1 + size) % size;
      const yu = (y + 1) % size;
      const dx = (hField[y * size + xr] - hField[y * size + xl]) * 2.4;
      const dy = (hField[yu * size + x] - hField[yd * size + x]) * 2.4;
      const nz = 1.0;
      const len = Math.hypot(dx, dy, nz) || 1;
      const idx = (y * size + x) * 4;
      nm[idx] = clampByte(((-dx / len) * 0.5 + 0.5) * 255);
      nm[idx + 1] = clampByte(((-dy / len) * 0.5 + 0.5) * 255);
      nm[idx + 2] = clampByte(((nz / len) * 0.5 + 0.5) * 255);
      nm[idx + 3] = 255;
    }
  }
  return { diff: { width: size, height: size, rgba: diff }, nm: { width: size, height: size, rgba: nm } };
}

/**
 * Generates realistic architectural window glazing with sky reflection gradient & subtle sheer interior curtain depth.
 */
function generateWindowGlassTexture(size = 256): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size; // 0 = top, 1 = bottom
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = (y * size + x) * 4;
      // Soft diagonal daylight sky reflection over deep shadowed room interior
      const skyRefl = Math.max(0, 1 - v * 1.15) * 0.42 + Math.sin((u * 1.6 - v * 0.9) * Math.PI) * 0.08;
      // Subtle translucent white lace curtain hints at top/left/right interior edges
      const curtain =
        (u < 0.24 || u > 0.76 ? (0.24 - Math.min(u, 1 - u)) * 2.2 : 0) *
        (0.55 + 0.45 * Math.sin(u * Math.PI * 18)) *
        (1 - v * 0.35);
      const r = 24 + skyRefl * 68 + curtain * 95;
      const g = 36 + skyRefl * 84 + curtain * 96;
      const b = 50 + skyRefl * 102 + curtain * 92;
      rgba[idx] = clampByte(r);
      rgba[idx + 1] = clampByte(g);
      rgba[idx + 2] = clampByte(b);
      rgba[idx + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates a realistic Central European timber entrance door (mapped 1:1 to 0.90m x 2.10m door leaf!).
 */
function generateEntranceDoorTexture(size = 256): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size; // 0 = top, 1 = bottom
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = (y * size + x) * 4;
      const grain = (fbmTileable(u * 4, v, 8, 3, 951) - 0.5) * 18;
      // Rich warm oak/walnut timber door base
      let r = 104 + grain;
      let g = 74 + grain * 0.8;
      let b = 52 + grain * 0.6;

      // Upper small frosted glass window inset (u: 0.22..0.78, v: 0.12..0.38)
      const inGlass = u > 0.22 && u < 0.78 && v > 0.12 && v < 0.38;
      const inGlassBead = !inGlass && u > 0.18 && u < 0.82 && v > 0.09 && v < 0.41;
      // Lower recessed wood panel (u: 0.20..0.80, v: 0.50..0.86)
      const inPanel = u > 0.22 && u < 0.78 && v > 0.52 && v < 0.84;
      const inPanelBead = !inPanel && u > 0.18 && u < 0.82 && v > 0.49 && v < 0.87;
      // Metallic door handle & escutcheon on right lock stile (u: 0.82..0.90, v: 0.46..0.54)
      const inHandle = u > 0.81 && u < 0.91 && v > 0.47 && v < 0.53;

      if (inGlass) {
        const gGrad = 0.5 + (1 - (v - 0.12) / 0.26) * 0.35;
        r = 72 * gGrad;
        g = 90 * gGrad;
        b = 106 * gGrad;
      } else if (inGlassBead || inPanelBead) {
        r -= 20; g -= 16; b -= 12;
      } else if (inPanel) {
        r -= 9; g -= 7; b -= 5;
      }
      if (inHandle) {
        r = 198; g = 186; b = 150;
      }
      // Subtle kickplate at bottom 5%
      if (v > 0.95) {
        r = 74; g = 76; b = 80;
      }

      rgba[idx] = clampByte(r);
      rgba[idx + 1] = clampByte(g);
      rgba[idx + 2] = clampByte(b);
      rgba[idx + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates a scenic 360-degree distant mountain/forest horizon ring (horizon.dds).
 */
function generateHorizonTexture(biome: BiomeProfile): RawImage {
  const w = 1024, h = 256;
  const rgba = new Uint8Array(w * h * 4);
  for (let x = 0; x < w; x++) {
    const u = x / w;
    const ridge1 = 0.46 + 0.16 * Math.sin(u * Math.PI * 6) + 0.10 * fbmTileable(u, 0.2, 8, 4, 711);
    const ridge2 = 0.58 + 0.12 * Math.cos(u * Math.PI * 10 + 1.2) + 0.08 * fbmTileable(u, 0.7, 12, 3, 712);

    for (let y = 0; y < h; y++) {
      const v = y / h; // 0 = top sky, 1 = bottom ground
      const idx = (y * w + x) * 4;
      if (v > ridge2) {
        // Near forested hills
        const haze = Math.max(0, 1 - (v - ridge2) * 3.5);
        rgba[idx] = clampByte(68 * (1 - haze * 0.5) + 155 * haze * 0.5);
        rgba[idx + 1] = clampByte(92 * (1 - haze * 0.5) + 178 * haze * 0.5);
        rgba[idx + 2] = clampByte(64 * (1 - haze * 0.5) + 195 * haze * 0.5);
        rgba[idx + 3] = 255;
      } else if (v > ridge1) {
        // Distant hazy blue-green mountain range
        const haze = 0.65;
        rgba[idx] = clampByte(96 * (1 - haze) + 172 * haze);
        rgba[idx + 1] = clampByte(116 * (1 - haze) + 194 * haze);
        rgba[idx + 2] = clampByte(124 * (1 - haze) + 216 * haze);
        rgba[idx + 3] = 255;
      } else {
        rgba[idx] = 185;
        rgba[idx + 1] = 208;
        rgba[idx + 2] = 228;
        rgba[idx + 3] = 0;
      }
    }
  }
  return { width: w, height: h, rgba };
}

const SIGN_FONT_5X7: Record<string, string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

const DIACRITIC_MAP: Record<string, { base: string; mark: 'acute' | 'caron' | 'ring' | 'umlaut' }> = {
  'Á': { base: 'A', mark: 'acute' },
  'Č': { base: 'C', mark: 'caron' },
  'Ď': { base: 'D', mark: 'caron' },
  'É': { base: 'E', mark: 'acute' },
  'Ě': { base: 'E', mark: 'caron' },
  'Í': { base: 'I', mark: 'acute' },
  'Ň': { base: 'N', mark: 'caron' },
  'Ó': { base: 'O', mark: 'acute' },
  'Ř': { base: 'R', mark: 'caron' },
  'Š': { base: 'S', mark: 'caron' },
  'Ť': { base: 'T', mark: 'caron' },
  'Ú': { base: 'U', mark: 'acute' },
  'Ů': { base: 'U', mark: 'ring' },
  'Ý': { base: 'Y', mark: 'acute' },
  'Ž': { base: 'Z', mark: 'caron' },
  'Ä': { base: 'A', mark: 'umlaut' },
  'Ö': { base: 'O', mark: 'umlaut' },
  'Ü': { base: 'U', mark: 'umlaut' },
};

function drawSignText(
  rgba: Uint8Array,
  w: number,
  h: number,
  text: string,
  centerX: number,
  centerY: number,
  maxWidth: number,
  scaleY: number,
  rgb: [number, number, number]
): void {
  const upper = text.trim().toUpperCase().slice(0, 18);
  if (!upper) return;
  const charUnits = upper.length * 6 - 1;
  const scaleX = Math.max(2, Math.min(scaleY, Math.floor(maxWidth / Math.max(1, charUnits))));
  const totalW = charUnits * scaleX;
  const startX = Math.round(centerX - totalW * 0.5);
  const startY = Math.round(centerY - (7 * scaleY) * 0.46);

  const fillRect = (rx: number, ry: number, rw: number, rh: number) => {
    const x0 = Math.max(0, Math.floor(rx));
    const x1 = Math.min(w - 1, Math.ceil(rx + rw));
    const y0 = Math.max(0, Math.floor(ry));
    const y1 = Math.min(h - 1, Math.ceil(ry + rh));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = rgb[0];
        rgba[i + 1] = rgb[1];
        rgba[i + 2] = rgb[2];
        rgba[i + 3] = 255;
      }
    }
  };

  for (let ci = 0; ci < upper.length; ci++) {
    const ch = upper[ci];
    const diac = DIACRITIC_MAP[ch];
    const baseChar = diac ? diac.base : ch;
    const glyph = SIGN_FONT_5X7[baseChar] ?? SIGN_FONT_5X7[' '];
    const ox = startX + ci * 6 * scaleX;

    // Draw bold character pixels
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy];
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] === '1') {
          fillRect(ox + gx * scaleX, startY + gy * scaleY, scaleX * 1.12, scaleY * 1.08);
        }
      }
    }

    // Draw authentic Czech diacritics cleanly above the letter!
    if (diac) {
      const ay = startY - Math.round(scaleY * 2.1);
      if (diac.mark === 'acute') {
        for (let k = 0; k < 3; k++) {
          fillRect(ox + (2.8 - k * 0.45) * scaleX, ay + k * scaleY * 0.52, scaleX * 0.95, scaleY * 0.65);
        }
      } else if (diac.mark === 'caron') {
        fillRect(ox + 1.0 * scaleX, ay + 0.1 * scaleY, scaleX * 0.95, scaleY * 0.75);
        fillRect(ox + 2.0 * scaleX, ay + 0.75 * scaleY, scaleX * 1.05, scaleY * 0.80);
        fillRect(ox + 3.0 * scaleX, ay + 0.1 * scaleY, scaleX * 0.95, scaleY * 0.75);
      } else if (diac.mark === 'ring') {
        fillRect(ox + 1.6 * scaleX, ay + 0.0 * scaleY, scaleX * 1.8, scaleY * 0.45);
        fillRect(ox + 1.6 * scaleX, ay + 1.05 * scaleY, scaleX * 1.8, scaleY * 0.45);
        fillRect(ox + 1.6 * scaleX, ay + 0.0 * scaleY, scaleX * 0.5, scaleY * 1.5);
        fillRect(ox + 2.9 * scaleX, ay + 0.0 * scaleY, scaleX * 0.5, scaleY * 1.5);
      } else if (diac.mark === 'umlaut') {
        fillRect(ox + 1.1 * scaleX, ay + 0.4 * scaleY, scaleX * 0.85, scaleY * 0.85);
        fillRect(ox + 3.0 * scaleX, ay + 0.4 * scaleY, scaleX * 0.85, scaleY * 0.85);
      }
    }
  }
}

/**
 * Generates an authentic Czech/Central European Village Entry & Exit Sign Atlas (IS 12a / IS 12b, 1024x512 DXT1):
 *   - 4 rows (up to 4 real OSM village names on the map)
 *   - Left column (u: 0..0.5): White village entry sign with bold black border + real village name
 *   - Right column (u: 0.5..1.0): Village exit sign with bold crimson diagonal slash!
 */
function generateVillageSignsTexture(villageNames: string[]): RawImage {
  const w = 1024, h = 512;
  const rgba = new Uint8Array(w * h * 4);
  const slotW = 512, slotH = 128;

  const cleanNames: string[] = [];
  for (const raw of villageNames) {
    const trimmed = raw.trim();
    if (trimmed && !cleanNames.some((n) => n.toUpperCase() === trimmed.toUpperCase())) {
      cleanNames.push(trimmed);
    }
    if (cleanNames.length >= 4) break;
  }
  while (cleanNames.length < 4) {
    cleanNames.push(cleanNames[0] ?? 'OBEC');
  }

  for (let row = 0; row < 4; row++) {
    const name = cleanNames[row];
    for (let col = 0; col < 2; col++) {
      const bx = col * slotW;
      const by = row * slotH;
      const isExit = col === 1;

      // White reflective enamel background + crisp black inner border frame (authentic IS 12a/12b!)
      for (let ly = 0; ly < slotH; ly++) {
        for (let lx = 0; lx < slotW; lx++) {
          const i = ((by + ly) * w + (bx + lx)) * 4;
          const borderOuter = lx < 6 || lx >= slotW - 6 || ly < 6 || ly >= slotH - 6;
          const blackFrame = !borderOuter && (lx < 15 || lx >= slotW - 15 || ly < 14 || ly >= slotH - 14);
          const subtleWeather = (hash2d(lx, ly, 910 + row * 7 + col) - 0.5) * 6;
          if (blackFrame) {
            rgba[i] = clampByte(24 + subtleWeather);
            rgba[i + 1] = clampByte(26 + subtleWeather);
            rgba[i + 2] = clampByte(28 + subtleWeather);
          } else {
            rgba[i] = clampByte(226 + subtleWeather);
            rgba[i + 1] = clampByte(226 + subtleWeather);
            rgba[i + 2] = clampByte(222 + subtleWeather);
          }
          rgba[i + 3] = 255;
        }
      }

      drawSignText(rgba, w, h, name, bx + slotW * 0.5, by + slotH * 0.56, slotW - 68, 8, [22, 24, 28]);

      // Bold crimson diagonal exit stripe across IS 12b (bottom-left to top-right!)
      if (isExit) {
        for (let ly = 14; ly < slotH - 14; ly++) {
          for (let lx = 15; lx < slotW - 15; lx++) {
            const nx = (lx - 15) / (slotW - 30);
            const ny = (ly - 14) / (slotH - 28);
            const distToDiag = Math.abs(nx + ny - 1.0);
            if (distToDiag < 0.085) {
              const i = ((by + ly) * w + (bx + lx)) * 4;
              rgba[i] = 198;
              rgba[i + 1] = 28;
              rgba[i + 2] = 26;
              rgba[i + 3] = 255;
            }
          }
        }
      }
    }
  }
  return { width: w, height: h, rgba };
}

/**
 * Generates an authentic 2x2 Czech / Central European Roadside Traffic Sign Atlas (512x512 DXT5 alpha-tested):
 *   Q0 (TL): P 2 — Hlavní pozemní komunikace (yellow diamond, white & black borders)
 *   Q1 (TR): P 4 — Dej přednost v jízdě (inverted white triangle with thick red border)
 *   Q2 (BL): A 1 — Pozor zatáčka (upright white triangle, red border, crisp black curve arrow)
 *   Q3 (BR): B 20a — Omezení rychlosti 50 (white circle, red ring, bold black "50")
 */
function generateRoadSignsTexture(): RawImage {
  const S = 512, Q = 256;
  const rgba = new Uint8Array(S * S * 4);

  const setPx = (x: number, y: number, r: number, g: number, b: number, a = 255) => {
    if (x < 0 || x >= S || y < 0 || y >= S) return;
    const i = (y * S + x) * 4;
    rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = a;
  };

  // Q0: P 2 Priority Road Diamond
  for (let ly = 0; ly < Q; ly++) {
    const ny = (ly / Q) * 2 - 1;
    for (let lx = 0; lx < Q; lx++) {
      const nx = (lx / Q) * 2 - 1;
      const manh = Math.abs(nx) + Math.abs(ny);
      if (manh <= 0.88) {
        if (manh > 0.82) setPx(lx, ly, 28, 30, 32, 255);
        else if (manh > 0.62) setPx(lx, ly, 234, 234, 230, 255);
        else if (manh > 0.57) setPx(lx, ly, 26, 28, 30, 255);
        else setPx(lx, ly, 236, 186, 24, 255);
      } else {
        setPx(lx, ly, 160, 155, 140, 0);
      }
    }
  }

  // Q1: P 4 Give Way (inverted equilateral triangle)
  for (let ly = 0; ly < Q; ly++) {
    const v = (ly - 18) / (Q - 36); // 0 top .. 1 bottom tip
    for (let lx = 0; lx < Q; lx++) {
      const u = (lx - Q * 0.5) / (Q * 0.44);
      const halfSpan = Math.max(0, 1 - v);
      const inside = v >= 0 && v <= 1 && Math.abs(u) <= halfSpan;
      if (inside) {
        const edgeDist = Math.min(v, (halfSpan - Math.abs(u)) * 0.86);
        if (edgeDist < 0.16) setPx(Q + lx, ly, 202, 28, 26, 255);
        else setPx(Q + lx, ly, 234, 234, 230, 255);
      } else {
        setPx(Q + lx, ly, 180, 40, 38, 0);
      }
    }
  }

  // Q2: A 1 Danger Curve Warning (upright triangle + crisp black bend arrow)
  for (let ly = 0; ly < Q; ly++) {
    const v = (ly - 18) / (Q - 36); // 0 top tip .. 1 bottom
    for (let lx = 0; lx < Q; lx++) {
      const u = (lx - Q * 0.5) / (Q * 0.44);
      const halfSpan = Math.max(0, v);
      const inside = v >= 0 && v <= 1 && Math.abs(u) <= halfSpan;
      if (inside) {
        const edgeDist = Math.min(1 - v, (halfSpan - Math.abs(u)) * 0.86);
        if (edgeDist < 0.16) setPx(lx, Q + ly, 202, 28, 26, 255);
        else {
          // Crisp curved bend symbol inside triangle
          const isStem = v > 0.62 && v < 0.82 && Math.abs(u + 0.12) < 0.08;
          const isBend = v >= 0.40 && v <= 0.64 && Math.abs(u - ((0.64 - v) * 0.95 - 0.12)) < 0.085;
          const isArrowHead = v >= 0.34 && v <= 0.50 && u >= 0.02 && u <= 0.24 && (v - 0.34) + (0.24 - u) < 0.22;
          if (isStem || isBend || isArrowHead) setPx(lx, Q + ly, 24, 26, 28, 255);
          else setPx(lx, Q + ly, 234, 234, 230, 255);
        }
      } else {
        setPx(lx, Q + ly, 180, 40, 38, 0);
      }
    }
  }

  // Q3: B 20a Speed Limit "50" circle
  for (let ly = 0; ly < Q; ly++) {
    const ny = (ly / Q) * 2 - 1;
    for (let lx = 0; lx < Q; lx++) {
      const nx = (lx / Q) * 2 - 1;
      const r = Math.hypot(nx, ny);
      if (r <= 0.88) {
        if (r > 0.68) setPx(Q + lx, Q + ly, 202, 28, 26, 255);
        else setPx(Q + lx, Q + ly, 234, 234, 230, 255);
      } else {
        setPx(Q + lx, Q + ly, 180, 40, 38, 0);
      }
    }
  }
  drawSignText(rgba, S, S, '50', Q + Q * 0.5, Q + Q * 0.5, 130, 12, [22, 24, 28]);

  return { width: S, height: S, rgba };
}

export interface GeneratedTextureSet {
  textures: Map<string, Buffer>;
  previewTextures: Record<string, string>;
}

/**
 * Generates the full WorldLaps-grade texture set combining real CC0 Poly Haven photo textures,
 * biome-calibrated shading, alpha-tested foliage & road edges, dynamic Czech village name signs,
 * traffic signs, and a landuse/slope RGBA terrain mask!
 */
export function generateTrackTextures(
  satellite: SatelliteTexture | null,
  terrainMaskRgba: Uint8Array | null,
  terrainMaskSize: number,
  biome: BiomeProfile,
  villageNames: string[] = []
): GeneratedTextureSet {
  const textures = new Map<string, Buffer>();
  const previewTextures: Record<string, string> = {};

  const loadOrFallback = (name: string, size: number, fallbackRGB: [number, number, number]): RawImage => {
    const loaded = loadPbrFile(name, size);
    if (loaded) return loaded;
    return name.endsWith('_nm') ? flatNormalImage(size) : solidColorImage(size, ...fallbackRGB);
  };

  // 1. REAL CC0 ASPHALT (Clean + Aged for narrow Czech/rally stages, NO hardcoded fake stripes!)
  const asphaltCleanRaw = loadOrFallback('asphalt_clean_diff', 1024, [72, 74, 78]);
  const asphaltClean = tintCopy(asphaltCleanRaw, biome.asphaltBrightness, biome.asphaltBrightness, biome.asphaltBrightness);
  const asphaltCleanNm = loadOrFallback('asphalt_clean_nm', 512, [128, 128, 255]);

  const asphaltAgedRaw = loadOrFallback('asphalt_aged_diff', 1024, [82, 82, 84]);
  const asphaltAged = tintCopy(asphaltAgedRaw, biome.asphaltBrightness * 0.96, biome.asphaltBrightness * 0.96, biome.asphaltBrightness * 0.95);
  const asphaltAgedNm = loadOrFallback('asphalt_aged_nm', 512, [128, 128, 255]);

  // Realistic wheel-rut darkening + subtle longitudinal tar/weathering variation!
  const addSubtleWheelRuts = (img: RawImage): RawImage => {
    const out = new Uint8Array(img.rgba);
    for (let y = 0; y < img.height; y++) {
      const v = y / img.height;
      const patch = fbmTileable(0.35, v * 2, 6, 3, 912);
      for (let x = 0; x < img.width; x++) {
        const u = x / img.width;
        const rut =
          Math.exp(-Math.pow((u - 0.25) / 0.10, 2)) + Math.exp(-Math.pow((u - 0.75) / 0.10, 2));
        const edgeDust = Math.pow(Math.max(0, Math.abs(u - 0.5) * 2 - 0.74) / 0.26, 2) * 0.12;
        const mult = (1 - rut * 0.14) * (0.94 + patch * 0.12);
        const i = (y * img.width + x) * 4;
        out[i] = clampByte(out[i] * mult + 118 * edgeDust);
        out[i + 1] = clampByte(out[i + 1] * mult + 112 * edgeDust);
        out[i + 2] = clampByte(out[i + 2] * mult + 98 * edgeDust);
      }
    }
    return { width: img.width, height: img.height, rgba: out };
  };

  const asphaltBase = addSubtleWheelRuts(asphaltClean);
  const asphaltAgedBase = addSubtleWheelRuts(asphaltAged);
  const asphaltGrain = resizeRgba(asphaltCleanRaw, 512, 512);
  const asphaltMask = solidColorImage(16, 255, 0, 0, 255); // R=1 for ksMultilayer_fresnel_nm!

  textures.set('asphalt_base.dds', encodeDdsDXT1(asphaltBase.rgba, asphaltBase.width, asphaltBase.height));
  textures.set('asphalt_aged.dds', encodeDdsDXT1(asphaltAgedBase.rgba, asphaltAgedBase.width, asphaltAgedBase.height));
  textures.set('asphalt_grain.dds', encodeDdsDXT1(asphaltGrain.rgba, asphaltGrain.width, asphaltGrain.height));
  textures.set('asphalt_mask.dds', encodeDdsDXT1(asphaltMask.rgba, asphaltMask.width, asphaltMask.height));
  textures.set('asphalt_nm.dds', encodeDdsRGBA8888(asphaltCleanNm.rgba, asphaltCleanNm.width, asphaltCleanNm.height));
  textures.set('asphalt_aged_nm.dds', encodeDdsRGBA8888(asphaltAgedNm.rgba, asphaltAgedNm.width, asphaltAgedNm.height));

  previewTextures['road'] = rgbaToJpegDataUrl(asphaltBase, 512, 84);
  previewTextures['road_aged'] = rgbaToJpegDataUrl(asphaltAgedBase, 512, 84);

  // Ragged alpha-tested asphalt verge edge (exact WorldLaps asphalt_edge trick!)
  const asphaltEdge = generateAsphaltEdgeTexture(asphaltAgedBase, 256);
  textures.set('asphalt_edge.dds', encodeDdsDXT5(asphaltEdge.rgba, asphaltEdge.width, asphaltEdge.height));
  previewTextures['asphalt_edge'] = rgbaToPngDataUrl(asphaltEdge, 256);

  // Separate crisp lane marking texture (white or yellow for Japan Touge!)
  {
    const size = 128;
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const wear = 0.85 + 0.15 * hash2d(x, y, 444);
        const idx = (y * size + x) * 4;
        rgba[idx] = clampByte((biome.centerLineYellow ? 235 : 228) * wear);
        rgba[idx + 1] = clampByte((biome.centerLineYellow ? 185 : 226) * wear);
        rgba[idx + 2] = clampByte((biome.centerLineYellow ? 42 : 218) * wear);
        rgba[idx + 3] = 255;
      }
    }
    textures.set('marking.dds', encodeDdsDXT1(rgba, size, size));
    previewTextures['markings'] = rgbaToJpegDataUrl({ width: size, height: size, rgba }, 128, 85);
  }

  // 2. CC0 GRAVEL, KERB, RETAINING WALL, VERGE STONES
  const gravelDiff = loadOrFallback('gravel_road_diff', 512, [122, 112, 96]);
  const gravelNm = loadOrFallback('gravel_road_nm', 512, [128, 128, 255]);
  textures.set('gravel_diff.dds', encodeDdsDXT1(gravelDiff.rgba, gravelDiff.width, gravelDiff.height));
  textures.set('gravel_nm.dds', encodeDdsRGBA8888(gravelNm.rgba, gravelNm.width, gravelNm.height));
  previewTextures['gravel'] = rgbaToJpegDataUrl(gravelDiff, 512, 78);

  const kerbDiff = loadOrFallback('plaster_modern_diff', 256, [158, 158, 154]);
  const kerbNm = loadOrFallback('plaster_modern_nm', 256, [128, 128, 255]);
  textures.set('kerb_diff.dds', encodeDdsDXT1(kerbDiff.rgba, kerbDiff.width, kerbDiff.height));
  textures.set('kerb_nm.dds', encodeDdsRGBA8888(kerbNm.rgba, kerbNm.width, kerbNm.height));
  previewTextures['kerb'] = rgbaToJpegDataUrl(kerbDiff, 256, 76);

  const retainDiff = loadOrFallback('retaining_stone_diff', 512, [132, 126, 118]);
  const retainNm = loadOrFallback('retaining_stone_nm', 512, [128, 128, 255]);
  textures.set('retaining_diff.dds', encodeDdsDXT1(retainDiff.rgba, retainDiff.width, retainDiff.height));
  textures.set('retaining_nm.dds', encodeDdsRGBA8888(retainNm.rgba, retainNm.width, retainNm.height));
  previewTextures['retaining'] = rgbaToJpegDataUrl(retainDiff, 256, 78);

  // 3. TERRAIN MULTILAYER (ČÚZK Ortofoto / Esri + RGBA Landuse/Slope Mask + 4 CC0 Photo Detail Layers!)
  const grassLush = tintCopy(loadOrFallback('grass_lush_diff', 512, [74, 102, 52]), ...biome.foliageTint);
  const grassLushNm = loadOrFallback('grass_lush_nm', 512, [128, 128, 255]);
  const forestFloor = loadOrFallback('forest_floor_diff', 512, [82, 70, 52]);
  const soilDry = loadOrFallback('soil_dry_diff', 512, [124, 104, 78]);
  const rockCliff = loadOrFallback('rock_cliff_diff', 512, [104, 102, 98]);
  const rockCliffNm = loadOrFallback('rock_cliff_nm', 512, [128, 128, 255]);

  if (satellite) {
    textures.set('terrain_diff.dds', encodeDdsDXT1(satellite.rgba, satellite.width, satellite.height));
  } else {
    textures.set('terrain_diff.dds', encodeDdsDXT1(grassLush.rgba, grassLush.width, grassLush.height));
    previewTextures['terrain'] = rgbaToJpegDataUrl(grassLush, 512, 80);
  }

  if (terrainMaskRgba) {
    textures.set('terrain_mask.dds', encodeDdsDXT5(terrainMaskRgba, terrainMaskSize, terrainMaskSize));
  } else {
    const defMask = solidColorImage(64, 255, 0, 0, 0);
    textures.set('terrain_mask.dds', encodeDdsDXT5(defMask.rgba, 64, 64));
  }

  textures.set('gl_grass_lush.dds', encodeDdsDXT1(grassLush.rgba, grassLush.width, grassLush.height));
  textures.set('gl_forest_floor.dds', encodeDdsDXT1(forestFloor.rgba, forestFloor.width, forestFloor.height));
  textures.set('gl_soil_dry.dds', encodeDdsDXT1(soilDry.rgba, soilDry.width, soilDry.height));
  textures.set('gl_rock_cliff.dds', encodeDdsDXT1(rockCliff.rgba, rockCliff.width, rockCliff.height));
  textures.set('gl_terrain_nm.dds', encodeDdsRGBA8888(grassLushNm.rgba, grassLushNm.width, grassLushNm.height));

  // Verge stones reuse CC0 cliff rock texture
  textures.set('verge_stone_diff.dds', encodeDdsDXT1(rockCliff.rgba, rockCliff.width, rockCliff.height));
  textures.set('verge_stone_nm.dds', encodeDdsRGBA8888(rockCliffNm.rgba, rockCliffNm.width, rockCliffNm.height));
  previewTextures['verge_stone'] = rgbaToJpegDataUrl(rockCliff, 256, 78);

  // 4. CLEAN PASTEL EUROPEAN PLASTERS (metric UV, zero baked wallpaper windows!) + 3D ARCHITECTURAL DETAIL TEXTURES
  const plasterCleanNm = generateCleanPlasterNormal(512, 700);
  const brickPhoto = loadOrFallback('brick_wall_diff', 512, [166, 102, 82]);
  const brickNm = loadOrFallback('brick_wall_nm', 512, [128, 128, 255]);

  // 5 clean, bright, realistic Central European pastel plasters (warm ivory, alabaster white, soft ochre, pale sage, warm peach)
  const facadeWarm = generateCleanPastelPlaster([234, 224, 206], 512, 701);
  const facadeMod = generateCleanPastelPlaster([238, 239, 235], 512, 711);
  const facadeOchre = generateCleanPastelPlaster([234, 212, 158], 512, 731);
  const facadeSage = generateCleanPastelPlaster([206, 219, 200], 512, 741);
  const facadePeach = generateCleanPastelPlaster([232, 204, 184], 512, 751);
  // Clean un-windowed brick (used ONLY rarely ~4% or when explicitly tagged in OSM!)
  const facadeBrick = tintCopy(brickPhoto, 1.02, 0.96, 0.92);

  textures.set('facade_warm_diff.dds', encodeDdsDXT1(facadeWarm.rgba, 512, 512));
  textures.set('facade_modern_diff.dds', encodeDdsDXT1(facadeMod.rgba, 512, 512));
  textures.set('facade_ochre_diff.dds', encodeDdsDXT1(facadeOchre.rgba, 512, 512));
  textures.set('facade_sage_diff.dds', encodeDdsDXT1(facadeSage.rgba, 512, 512));
  textures.set('facade_peach_diff.dds', encodeDdsDXT1(facadePeach.rgba, 512, 512));
  textures.set('facade_brick_diff.dds', encodeDdsDXT1(facadeBrick.rgba, 512, 512));
  textures.set('plaster_clean_nm.dds', encodeDdsRGBA8888(plasterCleanNm.rgba, 512, 512));
  textures.set('facade_brick_nm.dds', encodeDdsRGBA8888(brickNm.rgba, 512, 512));

  // Dedicated 3D architectural detail textures (plinth/sokl, reflective window glass, white trim/sills, timber door, zinc gutters, brick chimney)
  const plinthTex = generateBuildingPlinthTexture(256);
  const windowGlassTex = generateWindowGlassTexture(256);
  const trimTex = generateCleanPastelPlaster([240, 238, 232], 128, 761);
  const doorTex = generateEntranceDoorTexture(256);
  const metalTex = generateCleanPastelPlaster([74, 78, 84], 128, 771);

  textures.set('bldg_plinth_diff.dds', encodeDdsDXT1(plinthTex.diff.rgba, 256, 256));
  textures.set('bldg_plinth_nm.dds', encodeDdsRGBA8888(plinthTex.nm.rgba, 256, 256));
  textures.set('bldg_window_glass.dds', encodeDdsDXT1(windowGlassTex.rgba, 256, 256));
  textures.set('bldg_trim_diff.dds', encodeDdsDXT1(trimTex.rgba, 128, 128));
  textures.set('bldg_door_diff.dds', encodeDdsDXT1(doorTex.rgba, 256, 256));
  textures.set('bldg_metal_diff.dds', encodeDdsDXT1(metalTex.rgba, 128, 128));

  previewTextures['building_warm'] = rgbaToJpegDataUrl(facadeWarm, 256, 82);
  previewTextures['building_modern'] = rgbaToJpegDataUrl(facadeMod, 256, 82);
  previewTextures['building_brick'] = rgbaToJpegDataUrl(facadeBrick, 256, 80);
  previewTextures['building_ochre'] = rgbaToJpegDataUrl(facadeOchre, 256, 82);
  previewTextures['building_sage'] = rgbaToJpegDataUrl(facadeSage, 256, 82);
  previewTextures['building_peach'] = rgbaToJpegDataUrl(facadePeach, 256, 82);
  previewTextures['building_plinth'] = rgbaToJpegDataUrl(plinthTex.diff, 256, 80);
  previewTextures['building_window'] = rgbaToJpegDataUrl(windowGlassTex, 256, 84);
  previewTextures['building_trim'] = rgbaToJpegDataUrl(trimTex, 128, 84);
  previewTextures['building_door'] = rgbaToJpegDataUrl(doorTex, 256, 84);
  previewTextures['building_metal'] = rgbaToJpegDataUrl(metalTex, 128, 82);
  previewTextures['building_chimney'] = rgbaToJpegDataUrl(facadeBrick, 256, 80);

  // Realistic weathered bridge concrete (deck beams, parapets & piers)
  {
    const baseConcrete = loadOrFallback('plaster_modern_diff', 512, [148, 148, 144]);
    const concreteNm = loadOrFallback('plaster_modern_nm', 512, [128, 128, 255]);
    const out = new Uint8Array(baseConcrete.rgba.length);
    for (let y = 0; y < 512; y++) {
      const v = y / 512;
      const stain = Math.pow(v, 2.2) * 34 + (v < 0.08 ? 22 : 0);
      for (let x = 0; x < 512; x++) {
        const u = x / 512;
        const seam = x % 128 < 2 ? -24 : 0;
        const mottle = (fbmTileable(u, v, 8, 3, 641) - 0.5) * 26;
        const i = (y * 512 + x) * 4;
        out[i] = clampByte(baseConcrete.rgba[i] * 0.78 + mottle + seam - stain);
        out[i + 1] = clampByte(baseConcrete.rgba[i + 1] * 0.78 + mottle + seam - stain);
        out[i + 2] = clampByte(baseConcrete.rgba[i + 2] * 0.76 + mottle + seam - stain);
        out[i + 3] = 255;
      }
    }
    const bridgeConcrete: RawImage = { width: 512, height: 512, rgba: out };
    textures.set('bridge_concrete_diff.dds', encodeDdsDXT1(bridgeConcrete.rgba, 512, 512));
    textures.set('bridge_concrete_nm.dds', encodeDdsRGBA8888(concreteNm.rgba, 512, 512));
    previewTextures['bridge_concrete'] = rgbaToJpegDataUrl(bridgeConcrete, 256, 80);
  }

  // Natural reflective river/pond water diffuse + subtle wave ripple normal map
  {
    const size = 256;
    const diff = new Uint8Array(size * size * 4);
    const nm = new Uint8Array(size * size * 4);
    const hField = new Float32Array(size * size);
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const wave =
          fbmTileable(u * 2, v * 4, 8, 4, 811) * 0.65 +
          Math.sin((u * 12 + v * 6) * Math.PI * 2) * 0.12 +
          Math.cos((v * 18 - u * 4) * Math.PI * 2) * 0.08;
        hField[y * size + x] = wave;
        const i = (y * size + x) * 4;
        diff[i] = clampByte(24 + wave * 24);
        diff[i + 1] = clampByte(56 + wave * 34);
        diff[i + 2] = clampByte(66 + wave * 38);
        diff[i + 3] = 255;
      }
    }
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const xl = (x - 1 + size) % size;
        const xr = (x + 1) % size;
        const yd = (y - 1 + size) % size;
        const yu = (y + 1) % size;
        const dx = (hField[y * size + xr] - hField[y * size + xl]) * 2.8;
        const dy = (hField[yu * size + x] - hField[yd * size + x]) * 2.8;
        const nz = 1.0;
        const len = Math.hypot(dx, dy, nz) || 1;
        const i = (y * size + x) * 4;
        nm[i] = clampByte((-dx / len * 0.5 + 0.5) * 255);
        nm[i + 1] = clampByte((-dy / len * 0.5 + 0.5) * 255);
        nm[i + 2] = clampByte((nz / len * 0.5 + 0.5) * 255);
        nm[i + 3] = 255;
      }
    }
    textures.set('water_diff.dds', encodeDdsDXT1(diff, size, size));
    textures.set('water_nm.dds', encodeDdsRGBA8888(nm, size, size));
    previewTextures['water'] = rgbaToJpegDataUrl({ width: size, height: size, rgba: diff }, 256, 82);
  }

  const roofClay = loadOrFallback('roof_clay_diff', 512, [152, 76, 54]);
  const roofClayNm = loadOrFallback('roof_clay_nm', 512, [128, 128, 255]);
  const roofSlate = loadOrFallback('roof_slate_diff', 512, [70, 74, 80]);
  const roofSlateNm = loadOrFallback('roof_slate_nm', 512, [128, 128, 255]);

  textures.set('roof_tile_diff.dds', encodeDdsDXT1(roofClay.rgba, 512, 512));
  textures.set('roof_tile_nm.dds', encodeDdsRGBA8888(roofClayNm.rgba, 512, 512));
  textures.set('roof_slate_diff.dds', encodeDdsDXT1(roofSlate.rgba, 512, 512));
  textures.set('roof_slate_nm.dds', encodeDdsRGBA8888(roofSlateNm.rgba, 512, 512));
  previewTextures['roof_tile'] = rgbaToJpegDataUrl(roofClay, 512, 80);
  previewTextures['roof_slate'] = rgbaToJpegDataUrl(roofSlate, 512, 80);

  // 5. PHOTOREALISTIC 5-SPECIES CC0 WHOLE-CROWN TREES, SILVER BIRCH BARK & FOREST UNDERGROWTH (PODROST)
  //    Encoded with alpha-coverage-preserving DXT5 mipmaps (alphaRef = 102 ~ ksAlphaRef 0.40) and muted natural greens!
  const barkDiff = loadOrFallback('tree_bark_diff', 512, [92, 72, 52]);
  const barkNm = loadOrFallback('tree_bark_nm', 512, [128, 128, 255]);
  const birchBarkDiff = loadOrFallback('birch_bark', 512, [196, 192, 184]);
  textures.set('nt_bark.dds', encodeDdsDXT1(barkDiff.rgba, 512, 512));
  textures.set('nt_bark_nm.dds', encodeDdsRGBA8888(barkNm.rgba, 512, 512));
  textures.set('nt_bark_birch.dds', encodeDdsDXT1(birchBarkDiff.rgba, 512, 512));
  previewTextures['trunk'] = rgbaToJpegDataUrl(barkDiff, 256, 78);
  previewTextures['trunk_birch'] = rgbaToJpegDataUrl(birchBarkDiff, 256, 80);

  const loadedBroadleaf = loadPbrFile('tree_crowns_broadleaf', 1024) ?? loadPbrFile('foliage_decid', 1024);
  const loadedConifer = loadPbrFile('tree_crowns_conifer', 1024) ?? loadPbrFile('foliage_pine', 1024);
  const loadedBush = loadPbrFile('foliage_bush', 1024);

  const [btR, btG, btB] = biome.foliageTint;
  // Muted natural daylight tint (zero neon glow under AC / CSP!) + second deeper/warmer tonal variant for tree-to-tree variety
  const leavesDecid = loadedBroadleaf
    ? tintCopy(loadedBroadleaf, btR * 0.94, btG * 0.92, btB * 0.92, 0.08)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.85, btG * 0.82, btB * 0.82], 101);
  const leavesDecidDark = loadedBroadleaf
    ? tintCopy(loadedBroadleaf, btR * 0.86, btG * 0.80, btB * 0.72, 0.14)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.76, btG * 0.72, btB * 0.66], 151);
  const leavesPine = loadedConifer
    ? tintCopy(loadedConifer, btR * 0.90, btG * 0.90, btB * 0.90, 0.08)
    : generateBotanicalLeavesTexture(512, true, [btR * 0.80, btG * 0.82, btB * 0.80], 202);
  const leavesBush = loadedBush
    ? tintCopy(loadedBush, btR * 0.90, btG * 0.88, btB * 0.86, 0.10)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.80, btG * 0.80, btB * 0.76], 303);

  const FOLIAGE_ALPHA_REF = 102; // Matches ksAlphaRef = 0.40 for crisp coverage-preserved mipmaps!
  textures.set('nt_leaves_decid.dds', encodeDdsDXT5(leavesDecid.rgba, leavesDecid.width, leavesDecid.height, FOLIAGE_ALPHA_REF));
  textures.set('nt_leaves_decid_dark.dds', encodeDdsDXT5(leavesDecidDark.rgba, leavesDecidDark.width, leavesDecidDark.height, FOLIAGE_ALPHA_REF));
  textures.set('nt_leaves_pine.dds', encodeDdsDXT5(leavesPine.rgba, leavesPine.width, leavesPine.height, FOLIAGE_ALPHA_REF));
  textures.set('nt_leaves_bush.dds', encodeDdsDXT5(leavesBush.rgba, leavesBush.width, leavesBush.height, FOLIAGE_ALPHA_REF));
  previewTextures['foliage_deciduous'] = rgbaToPngDataUrl(leavesDecid, 512);
  previewTextures['foliage_deciduous_dark'] = rgbaToPngDataUrl(leavesDecidDark, 512);
  previewTextures['foliage_pine'] = rgbaToPngDataUrl(leavesPine, 512);
  previewTextures['foliage_bush'] = rgbaToPngDataUrl(leavesBush, 512);

  const vergeTuft = generateVergeTuftTexture(256, biome.foliageTint);
  textures.set('verge_tuft.dds', encodeDdsDXT5(vergeTuft.rgba, 256, 256, FOLIAGE_ALPHA_REF));
  previewTextures['verge_tuft'] = rgbaToPngDataUrl(vergeTuft, 256);

  const fenceImg = generateFenceTexture(256);
  textures.set('fence.dds', encodeDdsDXT5(fenceImg.rgba, 256, 256, 110));
  previewTextures['fence'] = rgbaToPngDataUrl(fenceImg, 256);

  // 6. GUARDRAIL, BALCONY METAL, POSTS, CHEVRONS, BARRIERS, GANTRY, HORIZON
  {
    const w = 256, h = 128;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const v = y / h;
      const wave = Math.sin(v * Math.PI * 4) * 32;
      for (let x = 0; x < w; x++) {
        const u = x / w;
        const rust = fbmTileable(u, v, 8, 3, 1001);
        const bolt = x % 64 < 5 && Math.abs(v - 0.5) < 0.08 ? -45 : 0;
        const base = (biome.id === 'japan_touge' ? 210 : 172) + wave + (rust - 0.5) * 20 + bolt;
        const idx = (y * w + x) * 4;
        rgba[idx] = clampByte(base);
        rgba[idx + 1] = clampByte(base + 2);
        rgba[idx + 2] = clampByte(base + 5);
        rgba[idx + 3] = 255;
      }
    }
    textures.set('guardrail_diff.dds', encodeDdsDXT1(rgba, w, h));
    previewTextures['guardrail'] = rgbaToJpegDataUrl({ width: w, height: h, rgba }, 256, 78);
  }

  {
    const w = 64, h = 256;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        let r = 236, g = 236, b = 234;
        if (v < 0.07) { r = 30; g = 32; b = 36; }
        else if (v > 0.16 && v < 0.34) {
          if (x > 16 && x < 48 && v > 0.21 && v < 0.29) { r = 245; g = 65; b = 28; }
          else { r = 28; g = 30; b = 34; }
        } else if (v > 0.85) { r = 128; g = 124; b = 114; }
        rgba[idx] = r; rgba[idx + 1] = g; rgba[idx + 2] = b; rgba[idx + 3] = 255;
      }
    }
    textures.set('post_diff.dds', encodeDdsDXT1(rgba, w, h));
    previewTextures['post'] = rgbaToJpegDataUrl({ width: w, height: h, rgba }, 128, 80);
  }

  {
    const w = 128, h = 128;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const ny = Math.abs(y / h - 0.5) * 2;
      for (let x = 0; x < w; x++) {
        const nx = x / w;
        const idx = (y * w + x) * 4;
        const border = x < 6 || x > w - 7 || y < 6 || y > h - 7;
        const arrow = Math.abs(nx - (0.72 - ny * 0.42)) < 0.17;
        if (border) { rgba[idx] = 240; rgba[idx + 1] = 240; rgba[idx + 2] = 240; rgba[idx + 3] = 255; }
        else if (arrow) { rgba[idx] = 225; rgba[idx + 1] = 36; rgba[idx + 2] = 32; rgba[idx + 3] = 255; }
        else { rgba[idx] = 245; rgba[idx + 1] = 245; rgba[idx + 2] = 240; rgba[idx + 3] = 255; }
      }
    }
    textures.set('chevron_diff.dds', encodeDdsDXT1(rgba, w, h));
    previewTextures['chevron'] = rgbaToJpegDataUrl({ width: w, height: h, rgba }, 128, 82);
  }

  {
    const w = 256, h = 128;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const stripe = Math.floor((x + y * 0.6) / 32) % 2 === 0;
        const idx = (y * w + x) * 4;
        if (stripe) { rgba[idx] = 216; rgba[idx + 1] = 36; rgba[idx + 2] = 32; rgba[idx + 3] = 255; }
        else { rgba[idx] = 236; rgba[idx + 1] = 236; rgba[idx + 2] = 232; rgba[idx + 3] = 255; }
      }
    }
    textures.set('barrier_diff.dds', encodeDdsDXT1(rgba, w, h));
    previewTextures['barrier'] = rgbaToJpegDataUrl({ width: w, height: h, rgba }, 256, 80);
  }

  {
    const w = 256, h = 128;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const isBorder = y < 12 || y > h - 12;
        const isChecker = x < 48 || x > w - 48;
        if (isBorder) { rgba[idx] = 235; rgba[idx + 1] = 62; rgba[idx + 2] = 24; rgba[idx + 3] = 255; }
        else if (isChecker) {
          const c = (((x >> 4) + (y >> 4)) & 1) === 0 ? 240 : 22;
          rgba[idx] = c; rgba[idx + 1] = c; rgba[idx + 2] = c; rgba[idx + 3] = 255;
        } else { rgba[idx] = 24; rgba[idx + 1] = 28; rgba[idx + 2] = 38; rgba[idx + 3] = 255; }
      }
    }
    textures.set('gantry_diff.dds', encodeDdsDXT1(rgba, w, h));
    previewTextures['gantry'] = rgbaToJpegDataUrl({ width: w, height: h, rgba }, 256, 80);
  }

  const villageSigns = generateVillageSignsTexture(villageNames);
  textures.set('village_signs.dds', encodeDdsDXT1(villageSigns.rgba, villageSigns.width, villageSigns.height));
  previewTextures['village_sign'] = rgbaToJpegDataUrl(villageSigns, 512, 88);

  const roadSigns = generateRoadSignsTexture();
  textures.set('road_signs.dds', encodeDdsDXT5(roadSigns.rgba, roadSigns.width, roadSigns.height, 110));
  previewTextures['road_sign'] = rgbaToPngDataUrl(roadSigns, 512);

  const horizon = generateHorizonTexture(biome);
  textures.set('horizon.dds', encodeDdsDXT5(horizon.rgba, horizon.width, horizon.height));
  previewTextures['horizon'] = rgbaToPngDataUrl(horizon, 512);

  return { textures, previewTextures };
}
