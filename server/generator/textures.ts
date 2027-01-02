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

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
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
 * Generates a 512x512 seamless isotropic 4-channel procedural asphalt multilayer mask (asphalt_mask.dds, DXT5).
 * Guarantees R + G + B + A === 255 at EVERY pixel (fixing ksMultilayer_fresnel_nm 2.0x washed-out bug!),
 * with zero directional N-S bias so world-space planar road UVs `(x/24, z/24)` join invisibly at every junction:
 *   - R: primary fine aggregate (~50–65% average)
 *   - G: coarser weathered / cracked patches (~15–30% average, organic multi-scale FBM blobs)
 *   - B: darker tar-rich / worn patches (~10–20% average)
 *   - A: subtle light dusty aggregate (~5–15% average)
 */
function generateAsphaltMaskTexture(size = 512): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Gentle isotropic domain warp so patch boundaries read organically at 24 m world UV scale
      const wu = (u + (fbmTileable(u, v, 3, 3, 401) - 0.5) * 0.14 + 1) % 1;
      const wv = (v + (fbmTileable(u, v, 3, 3, 402) - 0.5) * 0.14 + 1) % 1;

      const nG = fbmTileable(wu, wv, 4, 4, 411) * 0.78 + fbmTileable(u, v, 10, 2, 412) * 0.22;
      const nB = fbmTileable(wu, wv, 5, 4, 422) * 0.78 + fbmTileable(u, v, 12, 2, 423) * 0.22;
      const nA = fbmTileable(wu, wv, 6, 4, 433) * 0.75 + fbmTileable(u, v, 14, 2, 434) * 0.25;
      const nR = fbmTileable(wu, wv, 3, 3, 444);

      const wG = 0.05 + 0.44 * smoothstep(0.32, 0.70, nG);
      const wB = 0.03 + 0.29 * smoothstep(0.36, 0.72, nB);
      const wA = 0.02 + 0.18 * smoothstep(0.38, 0.74, nA);
      const wR = 0.48 + 0.24 * nR;
      const sum = wR + wG + wB + wA;

      const gByte = Math.max(0, Math.min(255, Math.round((wG / sum) * 255)));
      const bByte = Math.max(0, Math.min(255, Math.round((wB / sum) * 255)));
      const aByte = Math.max(0, Math.min(255, Math.round((wA / sum) * 255)));
      const rByte = Math.max(0, 255 - gByte - bByte - aByte);

      const idx = (y * size + x) * 4;
      rgba[idx] = rByte;
      rgba[idx + 1] = gByte;
      rgba[idx + 2] = bByte;
      rgba[idx + 3] = aByte;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Produces an isotropic seamless asphalt diffuse base (DXT5) with spatially varying low-frequency alpha
 * controlling ksMultilayer_fresnel_nm Fresnel specular reflectance (matching WorldLaps [77..87] range)
 * and ZERO directional wheel ruts so world-space planar road UVs never clash at junctions!
 */
function makeIsotropicAsphaltBase(
  src: RawImage,
  alphaMin: number,
  alphaMax: number,
  seed: number
): RawImage {
  const w = src.width;
  const h = src.height;
  const out = new Uint8Array(src.rgba.length);
  for (let y = 0; y < h; y++) {
    const v = y / h;
    for (let x = 0; x < w; x++) {
      const u = x / w;
      // Subtle isotropic organic macro weathering (±5% luminance, zero directional stripes)
      const macro = fbmTileable(u, v, 4, 3, seed);
      const mult = 0.95 + macro * 0.10;

      // Spatially varying low-frequency alpha in [alphaMin..alphaMax] -> eliminates plastic-sheet Fresnel glare
      const specNoise =
        fbmTileable(u, v, 4, 3, seed + 17) * 0.72 +
        fbmTileable(u, v, 10, 2, seed + 31) * 0.28;
      const specT = Math.max(0, Math.min(1, (specNoise - 0.22) / 0.56));
      const alpha = clampByte(alphaMin + specT * (alphaMax - alphaMin));

      const i = (y * w + x) * 4;
      out[i] = clampByte(src.rgba[i] * mult);
      out[i + 1] = clampByte(src.rgba[i + 1] * mult);
      out[i + 2] = clampByte(src.rgba[i + 2] * mult);
      out[i + 3] = alpha;
    }
  }
  return { width: w, height: h, rgba: out };
}

/**
 * Generates 4 distinct, decorrelated 512x512 seamless asphalt detail textures for ksMultilayer_fresnel_nm:
 *   - fine   (slot R -> asphalt_grain.dds):        clean fine mineral aggregate
 *   - coarse (slot G -> asphalt_grain_coarse.dds): coarser weathered aggregate with subtle stone & fissure contrast
 *   - dark   (slot B -> asphalt_grain_dark.dds):   darker tar-rich / bitumen-worn aggregate
 *   - dust   (slot A -> asphalt_grain_dust.dds):   lighter warm dusty grit aggregate
 */
function generateAsphaltDetailVariants(
  cleanRaw: RawImage,
  agedRaw: RawImage,
  size = 512
): { fine: RawImage; coarse: RawImage; dark: RawImage; dust: RawImage } {
  const cleanSrc = resizeRgba(cleanRaw, size, size);
  const agedSrc = resizeRgba(agedRaw, size, size);

  const fineOut = new Uint8Array(size * size * 4);
  const coarseOut = new Uint8Array(size * size * 4);
  const darkOut = new Uint8Array(size * size * 4);
  const dustOut = new Uint8Array(size * size * 4);

  const sampleWrap = (img: RawImage, sx: number, sy: number): [number, number, number] => {
    const ix = ((sx % size) + size) % size;
    const iy = ((sy % size) + size) % size;
    const idx = (iy * size + ix) * 4;
    return [img.rgba[idx], img.rgba[idx + 1], img.rgba[idx + 2]];
  };

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = (y * size + x) * 4;

      // 1. Slot R: asphalt_grain.dds — clean fine aggregate with crisp subtle mineral fleck contrast
      {
        const r0 = cleanSrc.rgba[idx];
        const g0 = cleanSrc.rgba[idx + 1];
        const b0 = cleanSrc.rgba[idx + 2];
        const fleck = (hash2d(x, y, 501) - 0.5) * 14;
        const fineGrain = (fbmTileable(u, v, 32, 2, 502) - 0.5) * 10;
        const d = fleck + fineGrain;
        fineOut[idx] = clampByte(r0 * 1.05 + d);
        fineOut[idx + 1] = clampByte(g0 * 1.05 + d);
        fineOut[idx + 2] = clampByte(b0 * 1.05 + d * 0.96);
        fineOut[idx + 3] = 255;
      }

      // 2. Slot G: asphalt_grain_coarse.dds — coarser weathered aggregate (phase-shifted aged photo + stone pits)
      {
        const [r0, g0, b0] = sampleWrap(agedSrc, x + Math.floor(size * 0.37), y + Math.floor(size * 0.61));
        const coarsePebble = (fbmTileable(u, v, 20, 3, 511) - 0.5) * 28;
        const crackField = Math.abs(fbmTileable(u, v, 8, 3, 512) - 0.5);
        const microCrack = crackField < 0.022 ? -24 * (1 - crackField / 0.022) : 0;
        const grit = (hash2d(x, y, 513) - 0.5) * 18;
        const d = coarsePebble + microCrack + grit;
        coarseOut[idx] = clampByte(r0 * 0.90 + d);
        coarseOut[idx + 1] = clampByte(g0 * 0.90 + d);
        coarseOut[idx + 2] = clampByte(b0 * 0.89 + d * 0.95);
        coarseOut[idx + 3] = 255;
      }

      // 3. Slot B: asphalt_grain_dark.dds — darker tar-rich aggregate (transposed & shifted clean photo + bitumen tone)
      {
        const [r0, g0, b0] = sampleWrap(cleanSrc, y + Math.floor(size * 0.53), x + Math.floor(size * 0.29));
        const tarMottle = 0.90 + fbmTileable(u, v, 10, 3, 521) * 0.20;
        const micro = (hash2d(x, y, 522) - 0.5) * 9;
        darkOut[idx] = clampByte(r0 * 0.72 * tarMottle + micro);
        darkOut[idx + 1] = clampByte(g0 * 0.73 * tarMottle + micro);
        darkOut[idx + 2] = clampByte(b0 * 0.76 * tarMottle + micro);
        darkOut[idx + 3] = 255;
      }

      // 4. Slot A: asphalt_grain_dust.dds — lighter warm dusty grit aggregate (rotated & shifted aged photo + sand grit)
      {
        const [r0, g0, b0] = sampleWrap(agedSrc, size - 1 - y + Math.floor(size * 0.19), x + Math.floor(size * 0.77));
        const dustCloud = fbmTileable(u, v, 12, 3, 531);
        const sandGrit = (hash2d(x, y, 532) - 0.5) * 16;
        const blend = 0.16 + dustCloud * 0.16;
        dustOut[idx] = clampByte(r0 * (1 - blend) + 156 * blend + sandGrit);
        dustOut[idx + 1] = clampByte(g0 * (1 - blend) + 150 * blend + sandGrit * 0.96);
        dustOut[idx + 2] = clampByte(b0 * (1 - blend) + 136 * blend + sandGrit * 0.90);
        dustOut[idx + 3] = 255;
      }
    }
  }

  return {
    fine: { width: size, height: size, rgba: fineOut },
    coarse: { width: size, height: size, rgba: coarseOut },
    dark: { width: size, height: size, rgba: darkOut },
    dust: { width: size, height: size, rgba: dustOut },
  };
}

/**
 * Generates crisp 512x512 dark weathered tarmac crumbled edge strip (asphalt_edge.dds, DXT5).
 * Calibrated strictly to dark weathered tarmac (RGB [52..76]) crumbling organically into dark dusty
 * earth/pebbles with ragged alpha decay (255 -> 0) so it matches world-space multilayer asphalt seamlessly
 * with ZERO bright white/grey curb-strip artifacts!
 */
function generateAsphaltEdgeTexture(asphaltBase: RawImage, size = 512): RawImage {
  const src = resizeRgba(asphaltBase, size, size);
  // Compute source mean luminance so we preserve authentic CC0 aggregate contrast while anchoring to dark tarmac [52..76]
  let lumSum = 0;
  const pxCount = size * size;
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    lumSum += (src.rgba[o] + src.rgba[o + 1] + src.rgba[o + 2]) / 3;
  }
  const srcMean = lumSum / Math.max(1, pxCount);

  const rgba = new Uint8Array(pxCount * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    // Macro erosion scallops & medium crumbled tarmac chunks along the road edge (seamless in v)
    const macro = fbmTileable(0.25, v, 4, 3, 331);
    for (let x = 0; x < size; x++) {
      const u = x / size; // u=0 is inner asphalt side, u=1 is outer grass side
      const chunks = fbmTileable(u, v, 12, 4, 332);
      const teeth = fbmTileable(u, v, 40, 3, 333);
      const grit = hash2d(x, y, 334);

      const edgeU = 0.16 + macro * 0.24 + chunks * 0.28 + (teeth - 0.5) * 0.14 + (grit - 0.5) * 0.05;
      const distPastEdge = u - edgeU;

      // Crisp crumbled fracture rim (solid inner dark tarmac -> ragged organic decay -> dark dusty earth)
      let alphaF = 1.0 - smoothstep(-0.025, 0.038, distPastEdge);
      // Subtle feathered dark earth/pebble dust skirt extending softly past the fractured asphalt edge
      const dustSkirt = (1.0 - smoothstep(0.01, 0.14, distPastEdge)) * (0.26 + teeth * 0.20);
      alphaF = Math.max(alphaF, dustSkirt * 0.55);

      // Tiny detached crumbled dark asphalt / gravel pebbles scattered just outside the broken rim
      if (distPastEdge > 0.015 && distPastEdge < 0.11) {
        const pebble = fbmTileable(u, v, 64, 2, 335) * 0.72 + grit * 0.28;
        if (pebble > 0.75) {
          alphaF = Math.max(alphaF, smoothstep(0.75, 0.85, pebble) * 0.88);
        }
      }
      // Guarantee clean inner lock and clean outer fade to 0
      if (u < 0.06) alphaF = 1.0;
      if (u > 0.90) alphaF *= 1.0 - smoothstep(0.90, 0.98, u);

      const i = (y * size + x) * 4;
      const sr = src.rgba[i], sg = src.rgba[i + 1], sb = src.rgba[i + 2];
      const sLum = (sr + sg + sb) / 3;
      const microTone = (sLum - srcMean) * 0.30 + (grit - 0.5) * 7.0;
      // Dark weathered tarmac core anchored tightly inside RGB [52..76]
      const tarmacLum = Math.max(52, Math.min(76, 63 + microTone));
      const fractureDark = Math.exp(-Math.pow((distPastEdge + 0.012) / 0.032, 2)) * 8.0;
      const tarmacR = Math.max(46, Math.min(76, tarmacLum + (sr - sLum) * 0.35 - fractureDark));
      const tarmacG = Math.max(46, Math.min(76, tarmacLum + (sg - sLum) * 0.35 - fractureDark));
      const tarmacB = Math.max(45, Math.min(75, tarmacLum + (sb - sLum) * 0.35 - fractureDark));

      // Dark dusty earth / roadside grit pebbles (RGB ~[52..66], warm earthy — NEVER bright grey!)
      const earthMix = Math.min(0.85, smoothstep(0.10, 0.70, u) * 0.45 + smoothstep(-0.01, 0.09, distPastEdge) * 0.48);
      const earthGrain = (grit - 0.5) * 10 + (teeth - 0.5) * 8;
      const earthR = Math.max(48, Math.min(70, 60 + earthGrain));
      const earthG = Math.max(46, Math.min(66, 56 + earthGrain * 0.95));
      const earthB = Math.max(40, Math.min(58, 49 + earthGrain * 0.88));

      rgba[i] = clampByte(tarmacR * (1 - earthMix) + earthR * earthMix);
      rgba[i + 1] = clampByte(tarmacG * (1 - earthMix) + earthG * earthMix);
      rgba[i + 2] = clampByte(tarmacB * (1 - earthMix) + earthB * earthMix);
      rgba[i + 3] = clampByte(alphaF * 255);
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates subtle dark rubbered dual wheel-track roadwear decal (roadwear_tracks.dds, 512x512 DXT5).
 * Centered at u ≈ 0.25 and u ≈ 0.75 (RGB [24..38], alpha [0..115]) with organic longitudinal wear breakup
 * and asphalt-aggregate speckling — subtle & photorealistic, seamless along v!
 */
function generateRoadwearTracksTexture(size = 512): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    // Gentle organic longitudinal wander (±1.4% road width) so tire tracks never look ruler-straight
    const meanderL = (fbmTileable(0.25, v, 3, 2, 851) - 0.5) * 0.028;
    const meanderR = (fbmTileable(0.75, v, 3, 2, 852) - 0.5) * 0.028;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const dL = (u - (0.25 + meanderL)) / 0.088;
      const dR = (u - (0.75 + meanderR)) / 0.088;
      const trackL = Math.exp(-dL * dL);
      const trackR = Math.exp(-dR * dR);
      const dualBand = Math.max(trackL, trackR);

      // Organic longitudinal wear breakup + subtle tire tread micro-striations + aggregate stone grain
      const longBreakup = 0.56 + 0.44 * fbmTileable(u, v, 4, 3, 862);
      const treadStreak = 0.76 + 0.24 * fbmTileable(u * 4, v, 16, 3, 861);
      const stoneSpeck = 0.80 + 0.20 * hash2d(x, y, 863);
      const edgeFade = smoothstep(0.04, 0.14, u) * (1.0 - smoothstep(0.86, 0.96, u));

      const alphaNorm = Math.min(1, dualBand * longBreakup * treadStreak * stoneSpeck * edgeFade);
      const alphaByte = Math.min(115, clampByte(alphaNorm * 115));

      const tone = 24 + (0.45 + 0.55 * fbmTileable(u, v, 18, 2, 864)) * 11 + (hash2d(x, y, 865) - 0.5) * 4;
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.max(24, Math.min(38, clampByte(tone)));
      rgba[idx + 1] = Math.max(24, Math.min(38, clampByte(tone)));
      rgba[idx + 2] = Math.max(24, Math.min(38, clampByte(tone + 1)));
      rgba[idx + 3] = alphaByte;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates subtle dark braking / corner-entry rubber skidmark decal (roadwear_skid.dds, 512x512 DXT5).
 * Features feathered entry/exit fade along v, realistic dual-tire lockup streaks with subtle secondary
 * trail-braking lines, RGB [18..30], alpha [0..135]!
 */
function generateRoadwearSkidTexture(size = 512): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size; // 0 = braking initiation, 1 = corner entry / brake release
    // Smooth feathered entry & exit fade so skid decals never have harsh start/end cuts
    const fadeV = smoothstep(0.0, 0.24, v) * (1.0 - smoothstep(0.72, 1.0, v));
    // Slight arc drift into corner entry
    const drift = (v - 0.5) * 0.045;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Primary locked/scrubbing left & right wheel tracks + fainter offset secondary line
      const pL = Math.exp(-Math.pow((u - (0.26 + drift)) / 0.042, 2));
      const pR = Math.exp(-Math.pow((u - (0.74 + drift)) / 0.042, 2));
      const sL = Math.exp(-Math.pow((u - (0.34 + drift * 0.8)) / 0.036, 2)) * 0.52;
      const sR = Math.exp(-Math.pow((u - (0.66 + drift * 0.8)) / 0.036, 2)) * 0.52;
      const streaks = Math.min(1.0, Math.max(pL, pR, sL, sR));

      // Fine longitudinal rubber scrub ribs + subtle ABS/chatter pulse + aggregate micro-grain
      const scrubRibs = 0.64 + 0.36 * fbmTileable(u * 8, v, 16, 3, 871);
      const chatter = 0.80 + 0.20 * Math.sin(v * Math.PI * 14 + fbmTileable(u, v, 6, 2, 872) * 3.0);
      const grit = 0.78 + 0.22 * hash2d(x, y, 873);
      const edgeFadeU = smoothstep(0.05, 0.14, u) * (1.0 - smoothstep(0.86, 0.95, u));

      const alphaNorm = Math.min(1, streaks * fadeV * scrubRibs * chatter * grit * edgeFadeU);
      const alphaByte = Math.min(135, clampByte(alphaNorm * 135));

      const tone = 18 + (0.4 + 0.6 * fbmTileable(u, v, 20, 2, 874)) * 9 + (hash2d(x, y, 875) - 0.5) * 4;
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.max(18, Math.min(30, clampByte(tone)));
      rgba[idx + 1] = Math.max(18, Math.min(30, clampByte(tone)));
      rgba[idx + 2] = Math.max(18, Math.min(30, clampByte(tone + 1)));
      rgba[idx + 3] = alphaByte;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Re-grades pale CC0 slate photo into genuine dark anthracite charcoal slate (RGB [50..68])
 * while preserving crisp slate tile joints, bevels, and subtle mineral nuance.
 */
function generateDarkAnthraciteSlate(slateRaw: RawImage, size = 512): RawImage {
  const src = resizeRgba(slateRaw, size, size);
  const pxCount = size * size;
  let lumSum = 0;
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    lumSum += (src.rgba[o] + src.rgba[o + 1] + src.rgba[o + 2]) / 3;
  }
  const srcMean = lumSum / Math.max(1, pxCount);
  const out = new Uint8Array(pxCount * 4);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const o = (y * size + x) * 4;
      const r = src.rgba[o], g = src.rgba[o + 1], b = src.rgba[o + 2];
      const lum = (r + g + b) / 3;
      const weather = (fbmTileable(u, v, 6, 3, 781) - 0.5) * 7.0;
      const base = Math.max(46, Math.min(72, 58 + (lum - srcMean) * 0.28 + weather));
      // Subtle cool charcoal tint with mild natural slate mineral variation
      out[o] = Math.max(44, Math.min(72, clampByte(base * 0.96 + (r - lum) * 0.22)));
      out[o + 1] = Math.max(46, Math.min(72, clampByte(base * 0.99 + (g - lum) * 0.22)));
      out[o + 2] = Math.max(48, Math.min(74, clampByte(base * 1.04 + (b - lum) * 0.22)));
      out[o + 3] = 255;
    }
  }
  return { width: size, height: size, rgba: out };
}

/**
 * Generates dark weathered brown-red Czech clay tiles (roof_clay_aged_diff.dds, RGB [105..135, 58..76, 44..56])
 * derived from CC0 clay tile geometry with aged patina & subtle dark moss/soot roof weathering.
 */
function generateAgedClayRoof(clayRaw: RawImage, size = 512): RawImage {
  const src = resizeRgba(clayRaw, size, size);
  const pxCount = size * size;
  let lumSum = 0;
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    lumSum += (src.rgba[o] + src.rgba[o + 1] + src.rgba[o + 2]) / 3;
  }
  const srcMean = Math.max(1, lumSum / pxCount);
  const out = new Uint8Array(pxCount * 4);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const o = (y * size + x) * 4;
      const lum = (src.rgba[o] + src.rgba[o + 1] + src.rgba[o + 2]) / 3;
      const rel = Math.max(0.62, Math.min(1.32, 1.0 + ((lum - srcMean) / srcMean) * 0.55));
      const patina = 0.88 + 0.24 * fbmTileable(u, v, 6, 3, 782);
      const grit = (hash2d(x, y, 783) - 0.5) * 6;
      const m = rel * patina;
      out[o] = Math.max(76, Math.min(142, clampByte(118 * m + grit)));
      out[o + 1] = Math.max(42, Math.min(80, clampByte(66 * m + grit * 0.6)));
      out[o + 2] = Math.max(32, Math.min(60, clampByte(49 * m + grit * 0.5)));
      out[o + 3] = 255;
    }
  }
  return { width: size, height: size, rgba: out };
}

/**
 * Generates seamless 512x512 dark grey-green/charcoal standing-seam metal roof (roof_metal_dark_diff.dds,
 * RGB [56..72, 62..76, 60..72]) — classic Central European falcovaný plech!
 */
function generateDarkMetalRoof(size = 512): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  const sheets = 8;
  const sheetW = size / sheets; // 64 px per standing-seam sheet

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const sheetIdx = Math.floor(x / sheetW);
      const lx = x - sheetIdx * sheetW;

      // Subtle per-sheet coating tone variation + smooth vertical brushed patina + gentle weather mottling
      const sheetTone = (hash2d(sheetIdx, 7, 790) - 0.5) * 5.0;
      const patina = (fbmTileable(u, v, 6, 3, 791) - 0.5) * 8.0;
      const verticalBrush = (fbmTileable(u * 4, v * 0.5, 16, 2, 792) - 0.5) * 4.5;
      const fine = (hash2d(x, y, 793) - 0.5) * 3.0;

      // Crisp raised standing-seam rib (falc) along lx = 0..5 with subtle sun highlight + narrow crease shadow
      let ribDelta = 0;
      if (lx === 0 || lx === 1) ribDelta = 10;
      else if (lx === 2) ribDelta = 4;
      else if (lx === 3 || lx === 4) ribDelta = -12;
      else if (lx === 5) ribDelta = -5;
      else if (lx === sheetW - 1) ribDelta = -4;

      // Subtle gentle horizontal lock-joint seam halfway down sheet
      const crossSeam = Math.abs(y - (size >> 1)) <= 1 ? -5 : 0;

      const d = sheetTone + patina + verticalBrush + fine + ribDelta + crossSeam;
      const o = (y * size + x) * 4;
      rgba[o] = Math.max(46, Math.min(82, clampByte(63 + d)));
      rgba[o + 1] = Math.max(50, Math.min(86, clampByte(68 + d)));
      rgba[o + 2] = Math.max(48, Math.min(82, clampByte(65 + d)));
      rgba[o + 3] = 255;
    }
  }
  return { width: size, height: size, rgba };
}

/**
 * Generates dark natural slate-olive creek/pond water diffuse (RGB [16..26, 26..38, 24..34]) and
 * smooth organic multi-octave NON-GRIDDY wave normal map (512x512) for native AC ksPerPixelReflection!
 */
function generateWaterTextures(size = 512): { diff: RawImage; nm: RawImage } {
  const diff = new Uint8Array(size * size * 4);
  const nm = new Uint8Array(size * size * 4);
  const hField = new Float32Array(size * size);

  // 10 rotated non-axis-aligned integer-period wave vectors -> 100% seamless tileable with ZERO checkerboard grid!
  const waves: Array<[number, number, number, number]> = [
    [2, 3, 0.24, 0.4],
    [-3, 2, 0.21, 1.7],
    [5, -3, 0.14, 2.9],
    [-4, -6, 0.12, 4.1],
    [7, 5, 0.085, 0.8],
    [-8, 6, 0.070, 3.3],
    [11, -7, 0.048, 5.2],
    [-9, -12, 0.042, 2.1],
    [15, 11, 0.026, 4.6],
    [-16, 13, 0.022, 1.1],
  ];
  const TWO_PI = Math.PI * 2;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Gentle seamless organic domain warp curves wave crests naturally like wind ripples on a creek/pond
      const wu = u + 0.022 * Math.sin(TWO_PI * (2 * v + u) + 0.7) + 0.014 * Math.cos(TWO_PI * (3 * u - 2 * v));
      const wv = v + 0.022 * Math.cos(TWO_PI * (2 * u - v) + 1.3) + 0.014 * Math.sin(TWO_PI * (2 * u + 3 * v));

      let h = 0;
      for (let k = 0; k < waves.length; k++) {
        const [kx, ky, amp, phase] = waves[k];
        h += amp * Math.sin(TWO_PI * (kx * wu + ky * wv) + phase);
      }
      // Subtle organic multi-octave FBM micro-swell (low weight so zero lattice bias)
      const swell = (fbmTileable((wu % 1 + 1) % 1, (wv % 1 + 1) % 1, 6, 3, 811) - 0.5) * 0.22;
      h += swell;
      hField[y * size + x] = h;

      // Map wave height smoothly to [0..1] for subtle slate-olive depth modulation strictly in RGB [16..26, 26..38, 24..34]
      const t = Math.max(0, Math.min(1, h * 0.52 + 0.5));
      const i = (y * size + x) * 4;
      diff[i] = clampByte(16 + t * 10);
      diff[i + 1] = clampByte(26 + t * 12);
      diff[i + 2] = clampByte(24 + t * 10);
      diff[i + 3] = 255;
    }
  }

  // Smooth central-difference tangent-space normal map (gentle natural ripples for ksPerPixelReflection)
  const slopeScale = 0.85;
  for (let y = 0; y < size; y++) {
    const yd = (y - 1 + size) % size;
    const yu = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xl = (x - 1 + size) % size;
      const xr = (x + 1) % size;
      const dx = (hField[y * size + xr] - hField[y * size + xl]) * slopeScale;
      const dy = (hField[yu * size + x] - hField[yd * size + x]) * slopeScale;
      const nz = 1.0;
      const len = Math.hypot(dx, dy, nz) || 1;
      const i = (y * size + x) * 4;
      nm[i] = clampByte(((-dx / len) * 0.5 + 0.5) * 255);
      nm[i + 1] = clampByte(((-dy / len) * 0.5 + 0.5) * 255);
      nm[i + 2] = clampByte(((nz / len) * 0.5 + 0.5) * 255);
      nm[i + 3] = 255;
    }
  }

  return {
    diff: { width: size, height: size, rgba: diff },
    nm: { width: size, height: size, rgba: nm },
  };
}

/**
 * Generates weathered road lane marking texture (marking.dds, 256x256 DXT5) with subtly chipped/feathered
 * paint edges along u=0/u=1 and fine asphalt-grain micro-wear so painted stripes blend naturally into tarmac!
 */
function generateMarkingTexture(isYellow: boolean, size = 256): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  const paintR = isYellow ? 230 : 224;
  const paintG = isYellow ? 182 : 222;
  const paintB = isYellow ? 42 : 214;

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const dEdge = Math.min(u, 1 - u);

      // Seamless jagged paint-spray edge along left/right stripe boundaries (seamless along v!)
      const edgeNoise =
        (fbmTileable(u, v, 8, 3, 441) - 0.5) * 0.065 +
        (fbmTileable(u, v, 24, 2, 442) - 0.5) * 0.04;
      const edgeCut = 0.085 + edgeNoise;
      let alphaF = smoothstep(edgeCut - 0.035, edgeCut + 0.055, dEdge);

      // Subtle interior asphalt-grain paint wear / micro-chips (keeps stripe crisp & legible)
      const grainChip = fbmTileable(u, v, 28, 3, 443) * 0.68 + hash2d(x, y, 444) * 0.32;
      if (grainChip > 0.74) {
        alphaF *= 1.0 - smoothstep(0.74, 0.92, grainChip) * 0.42;
      }

      // Subtle tire-scuff tonal modulation across paint surface
      const wear = 0.88 + 0.12 * fbmTileable(u, v, 10, 3, 445) + (hash2d(x, y, 446) - 0.5) * 0.07;
      const edgeDust = (1.0 - smoothstep(0.06, 0.22, dEdge)) * 0.12;
      const idx = (y * size + x) * 4;
      rgba[idx] = clampByte(paintR * wear * (1 - edgeDust) + 120 * edgeDust);
      rgba[idx + 1] = clampByte(paintG * wear * (1 - edgeDust) + 118 * edgeDust);
      rgba[idx + 2] = clampByte(paintB * wear * (1 - edgeDust) + 112 * edgeDust);
      rgba[idx + 3] = clampByte(alphaF * 255);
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
 * Generates a clean, midday-calibrated Central European pastel mineral-stucco plaster texture (mapped in real meters!).
 * Fine organic stucco sand grain + subtle trowel micro-variation + optional gentle periodic lower-edge rain-splash
 * weathering — clean Czech pastel plaster, ZERO blotchy stains and ZERO baked wallpaper windows!
 */
function generateCleanPastelPlaster(
  baseRGB: [number, number, number],
  size: number,
  seed: number,
  withLowerWeathering = false
): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Gentle large-scale sunlight warmth variation + medium lime-plaster texture + fine stucco sand grain
      const trowel = (fbmTileable(u, v, 4, 3, seed) - 0.5) * 8.0;
      const plasterBody = (fbmTileable(u, v, 14, 3, seed + 13) - 0.5) * 5.5;
      const micro = (fbmTileable(u, v, 36, 2, seed + 25) - 0.5) * 4.5;
      const grain = (hash2d(x, y, seed + 37) - 0.5) * 5.5;
      let deltaR = trowel + plasterBody + micro + grain;
      let deltaG = deltaR * 0.98;
      let deltaB = deltaR * 0.95;

      // Gentle periodic lower-edge splash/weathering band (smoothly seamless across v=0/v=1 for multi-story walls!)
      if (withLowerWeathering) {
        let dv = v - 0.92;
        if (dv < -0.5) dv += 1;
        if (dv > 0.5) dv -= 1;
        const splashWave = (fbmTileable(u, 0.25, 6, 3, seed + 53) - 0.5) * 0.08;
        const splashBand = Math.exp(-Math.pow((dv - splashWave) / 0.10, 2));
        const splashSpeckle = 0.72 + 0.56 * fbmTileable(u, v, 24, 2, seed + 67);
        const splashAmt = splashBand * splashSpeckle;
        deltaR -= splashAmt * 8.5;
        deltaG -= splashAmt * 9.5;
        deltaB -= splashAmt * 11.5;
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = clampByte(baseRGB[0] + deltaR);
      rgba[idx + 1] = clampByte(baseRGB[1] + deltaG);
      rgba[idx + 2] = clampByte(baseRGB[2] + deltaB);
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
 * Generates a crisp 512x512 2x2 architectural window reflection & interior-curtain/blind atlas (bldg_window_glass.dds):
 *   Q0 (TL: u 0..0.5, v 0..0.5): Classic Czech sheer lace curtain (záclona) parted softly at center
 *   Q1 (TR: u 0.5..1, v 0..0.5): Half-lowered horizontal Venetian blinds (žaluzie) with pull cords
 *   Q2 (BL: u 0..0.5, v 0.5..1): Heavy pleated side drapes over shadowy warm room interior
 *   Q3 (BR: u 0.5..1, v 0.5..1): Dark reflective glass with top roller shade & clean interior depth
 * Calibrated dark-to-mid so both lit (`bldg_window_glass`) and dark (`bldg_window_glass_dark`) materials
 * look glossy under daytime Fresnel reflections while reading cleanly with warm night glow.
 */
function generateWindowGlassTexture(size = 512): RawImage {
  const rgba = new Uint8Array(size * size * 4);
  const half = size >> 1;

  for (let y = 0; y < size; y++) {
    const qy = y < half ? 0 : 1;
    const ly = y - qy * half;
    const lv = ly / half; // 0 = top of pane, 1 = bottom of pane

    for (let x = 0; x < size; x++) {
      const qx = x < half ? 0 : 1;
      const lx = x - qx * half;
      const lu = lx / half; // 0 = left of pane, 1 = right of pane
      const idx = (y * size + x) * 4;

      // Uniform dark rubber window-gasket perimeter around each quadrant prevents mipmap bleed between panes!
      const borderDist = Math.min(lu, 1 - lu, lv, 1 - lv);
      if (borderDist < 0.032) {
        rgba[idx] = 17;
        rgba[idx + 1] = 21;
        rgba[idx + 2] = 26;
        rgba[idx + 3] = 255;
        continue;
      }

      // Base deep shadowed room interior + angled subtle sky reflection sheen on exterior glass
      const diag = Math.sin((lu * 1.35 - lv * 0.85 + qx * 0.35 + qy * 0.22) * Math.PI);
      const skySheen = Math.max(0, 1 - lv * 1.18) * 0.34 + Math.max(0, diag) * 0.12;
      const roomVignette = 0.72 + 0.28 * Math.sin(lu * Math.PI) * (1 - lv * 0.25);

      let r = 17 * roomVignette + skySheen * 46;
      let g = 24 * roomVignette + skySheen * 58;
      let b = 34 * roomVignette + skySheen * 72;

      const quad = qy * 2 + qx;
      if (quad === 0) {
        // Q0 (TL): Classic Czech sheer lace curtain (záclona) parted smoothly toward center
        const distSide = Math.min(lu, 1 - lu);
        const drapeCurve = 0.28 + (1 - lv) * 0.16 - Math.pow(lv, 1.4) * 0.08;
        const inCurtain = 1.0 - smoothstep(drapeCurve - 0.12, drapeCurve + 0.08, distSide);
        const pleats = 0.65 + 0.35 * Math.sin(lu * Math.PI * 26);
        const laceMesh = 0.88 + 0.12 * Math.sin(lv * Math.PI * 38);
        const sheerTop = (1.0 - smoothstep(0.06, 0.24, lv)) * 0.55;
        const curtainAlpha = Math.min(0.68, (inCurtain * 0.58 + sheerTop) * pleats * laceMesh);
        r = r * (1 - curtainAlpha) + 144 * curtainAlpha;
        g = g * (1 - curtainAlpha) + 140 * curtainAlpha;
        b = b * (1 - curtainAlpha) + 132 * curtainAlpha;
      } else if (quad === 1) {
        // Q1 (TR): Half-lowered horizontal Venetian blinds (žaluzie) across upper 50%
        if (lv < 0.50) {
          const slatPhase = (lv * 26) % 1;
          const slatShade = 0.62 + 0.38 * Math.sin(slatPhase * Math.PI);
          const isGap = slatPhase > 0.84;
          const isBottomBar = lv > 0.465;
          const isCord = Math.abs(lu - 0.22) < 0.014 || Math.abs(lu - 0.78) < 0.014;
          const blindA = isGap ? 0.12 : isBottomBar ? 0.82 : 0.68;
          const tone = isBottomBar ? 132 : isCord ? 78 : 118 * slatShade;
          r = r * (1 - blindA) + (tone + 4) * blindA;
          g = g * (1 - blindA) + (tone + 2) * blindA;
          b = b * (1 - blindA) + (tone - 4) * blindA;
        } else if (lv < 0.54) {
          // Soft drop shadow cast just below the blind bottom rail
          const sh = 1.0 - (lv - 0.50) / 0.04;
          r *= 1 - sh * 0.30;
          g *= 1 - sh * 0.30;
          b *= 1 - sh * 0.30;
        }
      } else if (quad === 2) {
        // Q2 (BL): Heavy pleated side drapes + subtle warm living-room depth in center
        const distSide = Math.min(lu, 1 - lu);
        const drapeFold = 0.72 + 0.28 * Math.sin(lu * Math.PI * 18);
        const drapeMask = 1.0 - smoothstep(0.18, 0.27, distSide);
        const centerWarmth = (1 - drapeMask) * smoothstep(0.15, 0.65, lv) * (1 - smoothstep(0.75, 0.96, lv));
        // Subtle dimly lit interior wall hint
        r += centerWarmth * 16;
        g += centerWarmth * 12;
        b += centerWarmth * 6;
        if (drapeMask > 0.01) {
          const dA = drapeMask * 0.82;
          r = r * (1 - dA) + (78 * drapeFold) * dA;
          g = g * (1 - dA) + (70 * drapeFold) * dA;
          b = b * (1 - dA) + (64 * drapeFold) * dA;
        }
      } else {
        // Q3 (BR): Clean dark reflective glass with subtle top roller shade + faint room ceiling silhouette
        if (lv < 0.22) {
          const hem = lv > 0.195 ? 0.78 : 1.0;
          const fabric = (0.94 + 0.06 * Math.sin(lv * Math.PI * 40)) * hem;
          const shadeA = 0.66;
          r = r * (1 - shadeA) + (122 * fabric) * shadeA;
          g = g * (1 - shadeA) + (119 * fabric) * shadeA;
          b = b * (1 - shadeA) + (112 * fabric) * shadeA;
        } else {
          // Crisp architectural glass reflection streak + subtle deeper room shadow band
          const streak = Math.exp(-Math.pow((lu * 0.8 - lv * 0.6 + 0.12) / 0.18, 2)) * 18;
          r += streak * 0.75;
          g += streak * 0.90;
          b += streak * 1.05;
        }
      }

      // Subtle inner sash recess ambient occlusion along top/sides
      const topShadow = (1.0 - smoothstep(0.03, 0.12, lv)) * 0.28;
      const sideShadow = (1.0 - smoothstep(0.03, 0.09, Math.min(lu, 1 - lu))) * 0.18;
      const ao = 1.0 - topShadow - sideShadow;

      rgba[idx] = clampByte(r * ao);
      rgba[idx + 1] = clampByte(g * ao);
      rgba[idx + 2] = clampByte(b * ao);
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

  // 1. REAL CC0 ASPHALT (Isotropic DXT5 bases with WorldLaps Fresnel alpha + 512x512 DXT5 4-channel mask + 4 distinct detail slots!)
  const asphaltCleanRaw = loadOrFallback('asphalt_clean_diff', 1024, [72, 74, 78]);
  const asphaltClean = tintCopy(asphaltCleanRaw, biome.asphaltBrightness, biome.asphaltBrightness, biome.asphaltBrightness);
  const asphaltCleanNm = loadOrFallback('asphalt_clean_nm', 512, [128, 128, 255]);

  const asphaltAgedRaw = loadOrFallback('asphalt_aged_diff', 1024, [82, 82, 84]);
  const asphaltAged = tintCopy(asphaltAgedRaw, biome.asphaltBrightness * 0.96, biome.asphaltBrightness * 0.96, biome.asphaltBrightness * 0.95);
  const asphaltAgedNm = loadOrFallback('asphalt_aged_nm', 512, [128, 128, 255]);

  // Isotropic bases (no directional wheel ruts!) with spatially varying Fresnel alpha in [72..98] clean / [64..92] aged
  const asphaltBase = makeIsotropicAsphaltBase(asphaltClean, 72, 98, 912);
  const asphaltAgedBase = makeIsotropicAsphaltBase(asphaltAged, 64, 92, 947);
  const asphaltDetails = generateAsphaltDetailVariants(asphaltCleanRaw, asphaltAgedRaw, 512);
  const asphaltMask = generateAsphaltMaskTexture(512);

  textures.set('asphalt_base.dds', encodeDdsDXT5(asphaltBase.rgba, asphaltBase.width, asphaltBase.height));
  textures.set('asphalt_aged.dds', encodeDdsDXT5(asphaltAgedBase.rgba, asphaltAgedBase.width, asphaltAgedBase.height));
  textures.set('asphalt_grain.dds', encodeDdsDXT1(asphaltDetails.fine.rgba, 512, 512));
  textures.set('asphalt_grain_coarse.dds', encodeDdsDXT1(asphaltDetails.coarse.rgba, 512, 512));
  textures.set('asphalt_grain_dark.dds', encodeDdsDXT1(asphaltDetails.dark.rgba, 512, 512));
  textures.set('asphalt_grain_dust.dds', encodeDdsDXT1(asphaltDetails.dust.rgba, 512, 512));
  textures.set('asphalt_mask.dds', encodeDdsDXT5(asphaltMask.rgba, asphaltMask.width, asphaltMask.height));
  textures.set('asphalt_nm.dds', encodeDdsRGBA8888(asphaltCleanNm.rgba, asphaltCleanNm.width, asphaltCleanNm.height, { isNormalMap: true }));
  textures.set('asphalt_aged_nm.dds', encodeDdsRGBA8888(asphaltAgedNm.rgba, asphaltAgedNm.width, asphaltAgedNm.height, { isNormalMap: true }));

  previewTextures['road'] = rgbaToJpegDataUrl(asphaltBase, 512, 84);
  previewTextures['road_aged'] = rgbaToJpegDataUrl(asphaltAgedBase, 512, 84);

  // Crisp 512x512 dark weathered tarmac crumbled edge (DXT5, RGB [52..76] -> matches dark world-space asphalt!)
  const asphaltEdge = generateAsphaltEdgeTexture(asphaltBase, 512);
  textures.set('asphalt_edge.dds', encodeDdsDXT5(asphaltEdge.rgba, asphaltEdge.width, asphaltEdge.height, 115));
  previewTextures['asphalt_edge'] = rgbaToPngDataUrl(asphaltEdge, 256);

  // Phase 2 alpha-blended roadwear wheel tracks & braking skidmark decals (512x512 DXT5)
  const roadwearTracks = generateRoadwearTracksTexture(512);
  const roadwearSkid = generateRoadwearSkidTexture(512);
  textures.set('roadwear_tracks.dds', encodeDdsDXT5(roadwearTracks.rgba, 512, 512));
  textures.set('roadwear_skid.dds', encodeDdsDXT5(roadwearSkid.rgba, 512, 512));
  previewTextures['roadwear_tracks'] = rgbaToPngDataUrl(roadwearTracks, 256);
  previewTextures['roadwear_skid'] = rgbaToPngDataUrl(roadwearSkid, 256);

  // Separate crisp lane marking texture (256x256 DXT5 with subtly chipped/weathered paint alpha edges)
  {
    const markingImg = generateMarkingTexture(biome.centerLineYellow, 256);
    textures.set('marking.dds', encodeDdsDXT5(markingImg.rgba, markingImg.width, markingImg.height));
    previewTextures['markings'] = rgbaToPngDataUrl(markingImg, 128);
  }

  // 2. CC0 GRAVEL, KERB, RETAINING WALL, VERGE STONES
  const gravelDiff = loadOrFallback('gravel_road_diff', 512, [122, 112, 96]);
  const gravelNm = loadOrFallback('gravel_road_nm', 512, [128, 128, 255]);
  textures.set('gravel_diff.dds', encodeDdsDXT1(gravelDiff.rgba, gravelDiff.width, gravelDiff.height));
  textures.set('gravel_nm.dds', encodeDdsRGBA8888(gravelNm.rgba, gravelNm.width, gravelNm.height, { isNormalMap: true }));
  previewTextures['gravel'] = rgbaToJpegDataUrl(gravelDiff, 512, 78);

  const kerbDiff = loadOrFallback('plaster_modern_diff', 256, [158, 158, 154]);
  const kerbNm = loadOrFallback('plaster_modern_nm', 256, [128, 128, 255]);
  textures.set('kerb_diff.dds', encodeDdsDXT1(kerbDiff.rgba, kerbDiff.width, kerbDiff.height));
  textures.set('kerb_nm.dds', encodeDdsRGBA8888(kerbNm.rgba, kerbNm.width, kerbNm.height, { isNormalMap: true }));
  previewTextures['kerb'] = rgbaToJpegDataUrl(kerbDiff, 256, 76);

  const retainDiff = loadOrFallback('retaining_stone_diff', 512, [132, 126, 118]);
  const retainNm = loadOrFallback('retaining_stone_nm', 512, [128, 128, 255]);
  textures.set('retaining_diff.dds', encodeDdsDXT1(retainDiff.rgba, retainDiff.width, retainDiff.height));
  textures.set('retaining_nm.dds', encodeDdsRGBA8888(retainNm.rgba, retainNm.width, retainNm.height, { isNormalMap: true }));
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
  textures.set('gl_terrain_nm.dds', encodeDdsRGBA8888(grassLushNm.rgba, grassLushNm.width, grassLushNm.height, { isNormalMap: true }));

  // Verge stones reuse CC0 cliff rock texture
  textures.set('verge_stone_diff.dds', encodeDdsDXT1(rockCliff.rgba, rockCliff.width, rockCliff.height));
  textures.set('verge_stone_nm.dds', encodeDdsRGBA8888(rockCliffNm.rgba, rockCliffNm.width, rockCliffNm.height, { isNormalMap: true }));
  previewTextures['verge_stone'] = rgbaToJpegDataUrl(rockCliff, 256, 78);

  // 4. CLEAN PASTEL EUROPEAN PLASTERS (midday-calibrated ~9% calmer peak albedo, metric UV, zero baked windows!)
  const plasterCleanNm = generateCleanPlasterNormal(512, 700);
  const brickPhoto = loadOrFallback('brick_wall_diff', 512, [166, 102, 82]);
  const brickNm = loadOrFallback('brick_wall_nm', 512, [128, 128, 255]);

  // 5 clean, midday-calibrated Central European pastel plasters (warm ivory, soft alabaster, golden ochre, pale sage, warm peach)
  const facadeWarm = generateCleanPastelPlaster([212, 202, 185], 512, 701, true);
  const facadeMod = generateCleanPastelPlaster([214, 215, 210], 512, 711, true);
  const facadeOchre = generateCleanPastelPlaster([214, 193, 144], 512, 731, true);
  const facadeSage = generateCleanPastelPlaster([188, 200, 182], 512, 741, true);
  const facadePeach = generateCleanPastelPlaster([212, 185, 166], 512, 751, true);
  // Clean un-windowed brick (used ONLY rarely ~4% or when explicitly tagged in OSM!)
  const facadeBrick = tintCopy(brickPhoto, 1.02, 0.96, 0.92);

  textures.set('facade_warm_diff.dds', encodeDdsDXT1(facadeWarm.rgba, 512, 512));
  textures.set('facade_modern_diff.dds', encodeDdsDXT1(facadeMod.rgba, 512, 512));
  textures.set('facade_ochre_diff.dds', encodeDdsDXT1(facadeOchre.rgba, 512, 512));
  textures.set('facade_sage_diff.dds', encodeDdsDXT1(facadeSage.rgba, 512, 512));
  textures.set('facade_peach_diff.dds', encodeDdsDXT1(facadePeach.rgba, 512, 512));
  textures.set('facade_brick_diff.dds', encodeDdsDXT1(facadeBrick.rgba, 512, 512));
  textures.set('plaster_clean_nm.dds', encodeDdsRGBA8888(plasterCleanNm.rgba, 512, 512, { isNormalMap: true }));
  textures.set('facade_brick_nm.dds', encodeDdsRGBA8888(brickNm.rgba, 512, 512, { isNormalMap: true }));

  // Dedicated 3D architectural detail textures (plinth/sokl, 2x2 curtain/blind window glass atlas, trim/sills, timber door, zinc gutters)
  const plinthTex = generateBuildingPlinthTexture(256);
  const windowGlassTex = generateWindowGlassTexture(512);
  const trimTex = generateCleanPastelPlaster([224, 222, 216], 128, 761, false);
  const doorTex = generateEntranceDoorTexture(256);
  const metalTex = generateCleanPastelPlaster([74, 78, 84], 128, 771, false);

  textures.set('bldg_plinth_diff.dds', encodeDdsDXT1(plinthTex.diff.rgba, 256, 256));
  textures.set('bldg_plinth_nm.dds', encodeDdsRGBA8888(plinthTex.nm.rgba, 256, 256, { isNormalMap: true }));
  textures.set('bldg_window_glass.dds', encodeDdsDXT1(windowGlassTex.rgba, 512, 512));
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

  // Dark weathered stone/concrete bridge texture (RGB [66..90], subtle vertical rain weathering & damp mossy base!)
  {
    const concreteNm = loadOrFallback('plaster_modern_nm', 512, [128, 128, 255]);
    const out = new Uint8Array(512 * 512 * 4);
    for (let y = 0; y < 512; y++) {
      const v = y / 512;
      const topShadow = v < 0.04 ? -4 : 0;
      const dampBase = smoothstep(0.66, 0.96, v);
      for (let x = 0; x < 512; x++) {
        const u = x / 512;
        const seam = x % 128 < 2 ? -10 : 0;
        const mottle = (fbmTileable(u, v, 8, 4, 641) - 0.5) * 14;
        const vertStreak = (fbmTileable(u, v * 0.25, 16, 3, 643) - 0.5) * 9;
        const grit = (hash2d(x, y, 642) - 0.5) * 6;
        const damp = dampBase * (0.65 + 0.35 * fbmTileable(u, v, 10, 3, 644));

        const base = 79 + mottle + vertStreak + grit + seam + topShadow;
        const i = (y * 512 + x) * 4;
        out[i] = Math.max(58, Math.min(92, clampByte(base - damp * 9)));
        out[i + 1] = Math.max(60, Math.min(92, clampByte(base - damp * 5)));
        out[i + 2] = Math.max(56, Math.min(88, clampByte(base - 2 - damp * 10)));
        out[i + 3] = 255;
      }
    }
    const bridgeConcrete: RawImage = { width: 512, height: 512, rgba: out };
    textures.set('bridge_concrete_diff.dds', encodeDdsDXT1(bridgeConcrete.rgba, 512, 512));
    textures.set('bridge_concrete_nm.dds', encodeDdsRGBA8888(concreteNm.rgba, 512, 512, { isNormalMap: true }));
    previewTextures['bridge_concrete'] = rgbaToJpegDataUrl(bridgeConcrete, 256, 80);
  }

  // Dark natural slate-olive creek/pond water (RGB [16..26, 26..38, 24..34]) + 512x512 smooth non-griddy wave normal map
  {
    const water = generateWaterTextures(512);
    textures.set('water_diff.dds', encodeDdsDXT1(water.diff.rgba, 512, 512));
    textures.set('water_nm.dds', encodeDdsRGBA8888(water.nm.rgba, 512, 512, { isNormalMap: true }));
    previewTextures['water'] = rgbaToJpegDataUrl(water.diff, 256, 82);
  }

  const roofClay = loadOrFallback('roof_clay_diff', 512, [152, 76, 54]);
  const roofClayNm = loadOrFallback('roof_clay_nm', 512, [128, 128, 255]);
  const roofSlateRaw = loadOrFallback('roof_slate_diff', 512, [70, 74, 80]);
  const roofSlateNm = loadOrFallback('roof_slate_nm', 512, [128, 128, 255]);

  // Calibrated genuine dark anthracite slate + dark weathered aged clay + standing-seam dark metal roof!
  const roofSlate = generateDarkAnthraciteSlate(roofSlateRaw, 512);
  const roofClayAged = generateAgedClayRoof(roofClay, 512);
  const roofMetalDark = generateDarkMetalRoof(512);

  textures.set('roof_tile_diff.dds', encodeDdsDXT1(roofClay.rgba, 512, 512));
  textures.set('roof_tile_nm.dds', encodeDdsRGBA8888(roofClayNm.rgba, 512, 512, { isNormalMap: true }));
  textures.set('roof_slate_diff.dds', encodeDdsDXT1(roofSlate.rgba, 512, 512));
  textures.set('roof_slate_nm.dds', encodeDdsRGBA8888(roofSlateNm.rgba, 512, 512, { isNormalMap: true }));
  textures.set('roof_clay_aged_diff.dds', encodeDdsDXT1(roofClayAged.rgba, 512, 512));
  textures.set('roof_metal_dark_diff.dds', encodeDdsDXT1(roofMetalDark.rgba, 512, 512));
  previewTextures['roof_tile'] = rgbaToJpegDataUrl(roofClay, 512, 80);
  previewTextures['roof_slate'] = rgbaToJpegDataUrl(roofSlate, 512, 80);
  previewTextures['roof_clay_aged'] = rgbaToJpegDataUrl(roofClayAged, 512, 80);
  previewTextures['roof_metal_dark'] = rgbaToJpegDataUrl(roofMetalDark, 512, 80);

  // 5. PHOTOREALISTIC 5-SPECIES CC0 WHOLE-CROWN TREES, SILVER BIRCH BARK & FOREST UNDERGROWTH (PODROST)
  //    Encoded with alpha-coverage-preserving DXT5 mipmaps (alphaRef = 102 ~ ksAlphaRef 0.40) and muted natural greens!
  const barkDiff = loadOrFallback('tree_bark_diff', 512, [92, 72, 52]);
  const barkNm = loadOrFallback('tree_bark_nm', 512, [128, 128, 255]);
  const birchBarkDiff = loadOrFallback('birch_bark', 512, [196, 192, 184]);
  textures.set('nt_bark.dds', encodeDdsDXT1(barkDiff.rgba, 512, 512));
  textures.set('nt_bark_nm.dds', encodeDdsRGBA8888(barkNm.rgba, 512, 512, { isNormalMap: true }));
  textures.set('nt_bark_birch.dds', encodeDdsDXT1(birchBarkDiff.rgba, 512, 512));
  previewTextures['trunk'] = rgbaToJpegDataUrl(barkDiff, 256, 78);
  previewTextures['trunk_birch'] = rgbaToJpegDataUrl(birchBarkDiff, 256, 80);

  const loadedBroadleaf = loadPbrFile('tree_crowns_broadleaf', 1024) ?? loadPbrFile('foliage_decid', 1024);
  const loadedConifer = loadPbrFile('tree_crowns_conifer', 1024) ?? loadPbrFile('foliage_pine', 1024);
  const loadedBush = loadPbrFile('foliage_bush', 1024);

  const [btR, btG, btB] = biome.foliageTint;
  // Balanced natural daylight tones matching WorldLaps ksTree (soft sunny depth, never crushed dark!)
  const leavesDecid = loadedBroadleaf
    ? tintCopy(loadedBroadleaf, btR * 0.98, btG * 0.98, btB * 0.95, 0.05)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.92, btG * 0.90, btB * 0.88], 101);
  const leavesDecidDark = loadedBroadleaf
    ? tintCopy(loadedBroadleaf, btR * 0.90, btG * 0.86, btB * 0.78, 0.10)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.84, btG * 0.80, btB * 0.74], 151);
  const leavesPine = loadedConifer
    ? tintCopy(loadedConifer, btR * 0.94, btG * 0.95, btB * 0.93, 0.05)
    : generateBotanicalLeavesTexture(512, true, [btR * 0.88, btG * 0.90, btB * 0.88], 202);
  const leavesBush = loadedBush
    ? tintCopy(loadedBush, btR * 0.95, btG * 0.94, btB * 0.90, 0.06)
    : generateBotanicalLeavesTexture(512, false, [btR * 0.88, btG * 0.88, btB * 0.84], 303);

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
