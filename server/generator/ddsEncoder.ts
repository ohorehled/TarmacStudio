/**
 * Pure TypeScript DirectDraw Surface (.dds) encoder with automatic mipmap generation.
 * Supports:
 *   - DXT1 (BC1) for opaque diffuse textures (8x smaller than RGBA, native DX11 GPU format)
 *   - DXT5 (BC3) for alpha-tested / transparent textures (trees, foliage)
 *   - RGBA8888 uncompressed for crisp normal maps without block artifacts
 */

const DDS_MAGIC = 0x20534444; // "DDS "
const DDSD_CAPS = 0x1;
const DDSD_HEIGHT = 0x2;
const DDSD_WIDTH = 0x4;
const DDSD_PITCH = 0x8;
const DDSD_PIXELFORMAT = 0x1000;
const DDSD_MIPMAPCOUNT = 0x20000;
const DDSD_LINEARSIZE = 0x80000;

const DDPF_ALPHAPIXELS = 0x1;
const DDPF_FOURCC = 0x4;
const DDPF_RGB = 0x40;

const DDSCAPS_COMPLEX = 0x8;
const DDSCAPS_TEXTURE = 0x1000;
const DDSCAPS_MIPMAP = 0x400000;

function fourCC(s: string): number {
  return (
    s.charCodeAt(0) |
    (s.charCodeAt(1) << 8) |
    (s.charCodeAt(2) << 16) |
    (s.charCodeAt(3) << 24)
  );
}

function downsample2x(src: Uint8Array, w: number, h: number): { width: number; height: number; data: Uint8Array } {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);

  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.min(w - 1, x * 2);
      const sx1 = Math.min(w - 1, x * 2 + 1);
      const i00 = (sy0 * w + sx0) * 4;
      const i10 = (sy0 * w + sx1) * 4;
      const i01 = (sy1 * w + sx0) * 4;
      const i11 = (sy1 * w + sx1) * 4;
      const o = (y * nw + x) * 4;
      dst[o] = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
      dst[o + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
      dst[o + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
      dst[o + 3] = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
    }
  }
  return { width: nw, height: nh, data: dst };
}

function downsample2xAlphaAware(src: Uint8Array, w: number, h: number): { width: number; height: number; data: Uint8Array } {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);

  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.min(w - 1, x * 2);
      const sx1 = Math.min(w - 1, x * 2 + 1);
      const i00 = (sy0 * w + sx0) * 4;
      const i10 = (sy0 * w + sx1) * 4;
      const i01 = (sy1 * w + sx0) * 4;
      const i11 = (sy1 * w + sx1) * 4;
      const o = (y * nw + x) * 4;

      const a00 = src[i00 + 3];
      const a10 = src[i10 + 3];
      const a01 = src[i01 + 3];
      const a11 = src[i11 + 3];
      const sumA = a00 + a10 + a01 + a11;

      if (sumA > 0) {
        dst[o] = Math.round((src[i00] * a00 + src[i10] * a10 + src[i01] * a01 + src[i11] * a11) / sumA);
        dst[o + 1] = Math.round((src[i00 + 1] * a00 + src[i10 + 1] * a10 + src[i01 + 1] * a01 + src[i11 + 1] * a11) / sumA);
        dst[o + 2] = Math.round((src[i00 + 2] * a00 + src[i10 + 2] * a10 + src[i01 + 2] * a01 + src[i11 + 2] * a11) / sumA);
      } else {
        dst[o] = (src[i00] + src[i10] + src[i01] + src[i11] + 2) >> 2;
        dst[o + 1] = (src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1] + 2) >> 2;
        dst[o + 2] = (src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2] + 2) >> 2;
      }
      dst[o + 3] = (sumA + 2) >> 2;
    }
  }
  return { width: nw, height: nh, data: dst };
}

function measureAlphaCoverage(rgba: Uint8Array, alphaRef: number, scale = 1): number {
  const pxCount = rgba.length >> 2;
  if (pxCount === 0) return 0;
  let passed = 0;
  for (let i = 0; i < pxCount; i++) {
    const a = rgba[i * 4 + 3] * scale;
    if (a >= alphaRef) passed++;
  }
  return passed / pxCount;
}

/**
 * Scales a mip level's alpha channel (via binary search) so the fraction of pixels passing
 * `alpha >= alphaRef` matches mip 0's exact coverage. Prevents distant trees/foliage from
 * thinning out or vanishing under ksTree / ksPerPixelAT alpha testing!
 */
function scaleAlphaToCoverage(rgba: Uint8Array, targetCoverage: number, alphaRef: number): Uint8Array {
  const out = new Uint8Array(rgba);
  if (targetCoverage <= 0.002 || targetCoverage >= 0.998) return out;

  let lo = 0.4;
  let hi = 4.0;
  for (let iter = 0; iter < 12; iter++) {
    const mid = (lo + hi) * 0.5;
    const cov = measureAlphaCoverage(rgba, alphaRef, mid);
    if (cov < targetCoverage) lo = mid;
    else hi = mid;
  }
  const bestScale = (lo + hi) * 0.5;
  const pxCount = out.length >> 2;
  for (let i = 0; i < pxCount; i++) {
    const a = Math.round(rgba[i * 4 + 3] * bestScale);
    out[i * 4 + 3] = a > 255 ? 255 : a < 0 ? 0 : a;
  }
  return out;
}

function downsample2xNormal(src: Uint8Array, w: number, h: number): { width: number; height: number; data: Uint8Array } {
  const nw = Math.max(1, w >> 1);
  const nh = Math.max(1, h >> 1);
  const dst = new Uint8Array(nw * nh * 4);

  for (let y = 0; y < nh; y++) {
    const sy0 = Math.min(h - 1, y * 2);
    const sy1 = Math.min(h - 1, y * 2 + 1);
    for (let x = 0; x < nw; x++) {
      const sx0 = Math.min(w - 1, x * 2);
      const sx1 = Math.min(w - 1, x * 2 + 1);
      const i00 = (sy0 * w + sx0) * 4;
      const i10 = (sy0 * w + sx1) * 4;
      const i01 = (sy1 * w + sx0) * 4;
      const i11 = (sy1 * w + sx1) * 4;
      const o = (y * nw + x) * 4;

      // Decode [0..255] -> [-1..1], average the 4 texel normals, and re-normalize to unit length
      let nx = (((src[i00] + src[i10] + src[i01] + src[i11]) * 0.25) / 255) * 2 - 1;
      let ny = (((src[i00 + 1] + src[i10 + 1] + src[i01 + 1] + src[i11 + 1]) * 0.25) / 255) * 2 - 1;
      let nz = (((src[i00 + 2] + src[i10 + 2] + src[i01 + 2] + src[i11 + 2]) * 0.25) / 255) * 2 - 1;

      if (nz < 0.01) nz = 0.01;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) {
        nx /= len;
        ny /= len;
        nz /= len;
      } else {
        nx = 0;
        ny = 0;
        nz = 1;
      }
      if (nz < 0.01) {
        nz = 0.01;
        const xyLen = Math.hypot(nx, ny);
        if (xyLen > 1e-6) {
          const scale = Math.sqrt(1 - nz * nz) / xyLen;
          nx *= scale;
          ny *= scale;
        }
      }

      const rx = Math.round((nx * 0.5 + 0.5) * 255);
      const ry = Math.round((ny * 0.5 + 0.5) * 255);
      const rz = Math.round((nz * 0.5 + 0.5) * 255);
      dst[o] = rx < 0 ? 0 : rx > 255 ? 255 : rx;
      dst[o + 1] = ry < 0 ? 0 : ry > 255 ? 255 : ry;
      dst[o + 2] = rz < 0 ? 0 : rz > 255 ? 255 : rz;
      dst[o + 3] = (src[i00 + 3] + src[i10 + 3] + src[i01 + 3] + src[i11 + 3] + 2) >> 2;
    }
  }
  return { width: nw, height: nh, data: dst };
}

function normalizeNormalMapMip0(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  const pxCount = src.length >> 2;
  for (let i = 0; i < pxCount; i++) {
    const o = i * 4;
    let nx = (src[o] / 255) * 2 - 1;
    let ny = (src[o + 1] / 255) * 2 - 1;
    let nz = (src[o + 2] / 255) * 2 - 1;

    if (nz < 0.01) nz = 0.01;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 1;
    }
    if (nz < 0.01) {
      nz = 0.01;
      const xyLen = Math.hypot(nx, ny);
      if (xyLen > 1e-6) {
        const scale = Math.sqrt(1 - nz * nz) / xyLen;
        nx *= scale;
        ny *= scale;
      }
    }

    const rx = Math.round((nx * 0.5 + 0.5) * 255);
    const ry = Math.round((ny * 0.5 + 0.5) * 255);
    const rz = Math.round((nz * 0.5 + 0.5) * 255);
    out[o] = rx < 0 ? 0 : rx > 255 ? 255 : rx;
    out[o + 1] = ry < 0 ? 0 : ry > 255 ? 255 : ry;
    out[o + 2] = rz < 0 ? 0 : rz > 255 ? 255 : rz;
    out[o + 3] = src[o + 3];
  }
  return out;
}

export interface DdsEncodeOptions {
  isNormalMap?: boolean;
  alphaTestRef?: number;
  dither?: boolean;
}

export function generateMipmaps(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaTestRef?: number,
  isNormalMap = false
): Array<{ width: number; height: number; data: Uint8Array }> {
  const mip0Data = isNormalMap ? normalizeNormalMapMip0(rgba) : rgba;
  const mips = [{ width, height, data: mip0Data }];
  const preserveCoverage = !isNormalMap && alphaTestRef !== undefined && alphaTestRef > 0 && alphaTestRef < 255;
  const targetCoverage = preserveCoverage ? measureAlphaCoverage(mip0Data, alphaTestRef, 1) : 0;

  let curW = width;
  let curH = height;
  let curRaw = mip0Data;
  while (curW > 1 || curH > 1) {
    const next = isNormalMap
      ? downsample2xNormal(curRaw, curW, curH)
      : preserveCoverage
        ? downsample2xAlphaAware(curRaw, curW, curH)
        : downsample2x(curRaw, curW, curH);
    curW = next.width;
    curH = next.height;
    curRaw = next.data;
    const encodedData =
      preserveCoverage && curW >= 4 && curH >= 4
        ? scaleAlphaToCoverage(curRaw, targetCoverage, alphaTestRef!)
        : curRaw;
    mips.push({ width: curW, height: curH, data: encodedData });
  }
  return mips;
}

// 4x4 Bayer ordered dithering threshold matrix normalized to [-1, +1]
// Eliminates DXT1/DXT5 RGB565 quantization banding on smooth grey asphalt and pastel plaster walls.
const BAYER_4X4_NORM = new Float32Array(
  [
     0,  8,  2, 10,
    12,  4, 14,  6,
     3, 11,  1,  9,
    15,  7, 13,  5,
  ].map((v) => (v - 7.5) / 7.5)
);

const _blockR = new Float32Array(16);
const _blockG = new Float32Array(16);
const _blockB = new Float32Array(16);
const _alphas = new Uint8Array(16);

function rgb888To565(r: number, g: number, b: number): number {
  const r5 = Math.max(0, Math.min(31, Math.round((r * 31) / 255)));
  const g6 = Math.max(0, Math.min(63, Math.round((g * 63) / 255)));
  const b5 = Math.max(0, Math.min(31, Math.round((b * 31) / 255)));
  return (r5 << 11) | (g6 << 5) | b5;
}

function unpack565(c: number): [number, number, number] {
  const r = ((c >> 11) & 31) * 255 / 31;
  const g = ((c >> 5) & 63) * 255 / 63;
  const b = (c & 31) * 255 / 31;
  return [r, g, b];
}

function encodeDxtColorBlock(
  rgba: Uint8Array,
  w: number,
  h: number,
  bx: number,
  by: number,
  out: Buffer,
  offset: number,
  enableDither = true
): void {
  let minR = 255, minG = 255, minB = 255;
  let maxR = 0, maxG = 0, maxB = 0;

  for (let py = 0; py < 4; py++) {
    const y = Math.min(h - 1, by + py);
    for (let px = 0; px < 4; px++) {
      const x = Math.min(w - 1, bx + px);
      const idx = (y * w + x) * 4;
      const pi = py * 4 + px;
      let r = rgba[idx];
      let g = rgba[idx + 1];
      let b = rgba[idx + 2];

      // Subtle 4x4 Bayer ordered dithering (±3.5 LSB for 5-bit R/B, ±1.75 LSB for 6-bit G)
      // Keeps pure 0 and 255 exact (< half quantization step) while eliminating RGB565 banding!
      if (enableDither) {
        const bayer = BAYER_4X4_NORM[pi];
        const dRB = bayer * 3.5;
        const dG = bayer * 1.75;
        r = r + dRB;
        g = g + dG;
        b = b + dRB;
        if (r < 0) r = 0; else if (r > 255) r = 255;
        if (g < 0) g = 0; else if (g > 255) g = 255;
        if (b < 0) b = 0; else if (b > 255) b = 255;
      }

      _blockR[pi] = r;
      _blockG[pi] = g;
      _blockB[pi] = b;
      if (r < minR) minR = r;
      if (g < minG) minG = g;
      if (b < minB) minB = b;
      if (r > maxR) maxR = r;
      if (g > maxG) maxG = g;
      if (b > maxB) maxB = b;
    }
  }

  // Slightly inset bounding box for better BC1 quality on high-contrast blocks (0 inset on subtle gradients)
  const insetR = Math.floor(maxR - minR) >> 4;
  const insetG = Math.floor(maxG - minG) >> 4;
  const insetB = Math.floor(maxB - minB) >> 4;
  minR = Math.min(255, minR + insetR);
  minG = Math.min(255, minG + insetG);
  minB = Math.min(255, minB + insetB);
  maxR = Math.max(0, maxR - insetR);
  maxG = Math.max(0, maxG - insetG);
  maxB = Math.max(0, maxB - insetB);

  let c0 = rgb888To565(maxR, maxG, maxB);
  let c1 = rgb888To565(minR, minG, minB);

  if (c0 < c1) {
    const tmp = c0;
    c0 = c1;
    c1 = tmp;
  }

  if (c0 === c1) {
    out.writeUInt16LE(c0, offset);
    out.writeUInt16LE(c1, offset + 2);
    out.writeUInt32LE(0, offset + 4);
    return;
  }

  const p0 = unpack565(c0);
  const p1 = unpack565(c1);
  const palette: [number, number, number][] = [
    p0,
    p1,
    [(2 * p0[0] + p1[0]) / 3, (2 * p0[1] + p1[1]) / 3, (2 * p0[2] + p1[2]) / 3],
    [(p0[0] + 2 * p1[0]) / 3, (p0[1] + 2 * p1[1]) / 3, (p0[2] + 2 * p1[2]) / 3],
  ];

  let indices = 0;
  for (let i = 0; i < 16; i++) {
    const r = _blockR[i], g = _blockG[i], b = _blockB[i];
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let k = 0; k < 4; k++) {
      const dr = r - palette[k][0];
      const dg = g - palette[k][1];
      const db = b - palette[k][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        bestIdx = k;
      }
    }
    indices |= bestIdx << (i * 2);
  }

  out.writeUInt16LE(c0, offset);
  out.writeUInt16LE(c1, offset + 2);
  out.writeUInt32LE(indices >>> 0, offset + 4);
}

function encodeDxt5AlphaBlock(
  rgba: Uint8Array,
  w: number,
  h: number,
  bx: number,
  by: number,
  out: Buffer,
  offset: number
): void {
  let minA = 255;
  let maxA = 0;

  for (let py = 0; py < 4; py++) {
    const y = Math.min(h - 1, by + py);
    for (let px = 0; px < 4; px++) {
      const x = Math.min(w - 1, bx + px);
      const a = rgba[(y * w + x) * 4 + 3];
      _alphas[py * 4 + px] = a;
      if (a < minA) minA = a;
      if (a > maxA) maxA = a;
    }
  }

  out[offset] = maxA;
  out[offset + 1] = minA;

  const palette = new Float32Array(8);
  palette[0] = maxA;
  palette[1] = minA;
  if (maxA > minA) {
    for (let k = 1; k <= 6; k++) {
      palette[k + 1] = ((7 - k) * maxA + k * minA) / 7;
    }
  } else {
    for (let k = 2; k < 8; k++) palette[k] = maxA;
  }

  // Pack 16 x 3-bit indices into 6 bytes (48 bits)
  let bitPos = 0;
  for (let b = 0; b < 6; b++) out[offset + 2 + b] = 0;

  for (let i = 0; i < 16; i++) {
    const a = _alphas[i];
    let best = 0;
    let bestD = 9999;
    for (let k = 0; k < 8; k++) {
      const d = Math.abs(a - palette[k]);
      if (d < bestD) {
        bestD = d;
        best = k;
      }
    }
    const byteIdx = bitPos >> 3;
    const bitShift = bitPos & 7;
    out[offset + 2 + byteIdx] |= (best << bitShift) & 0xff;
    if (bitShift > 5 && byteIdx + 1 < 6) {
      out[offset + 2 + byteIdx + 1] |= best >> (8 - bitShift);
    }
    bitPos += 3;
  }
}

export function encodeDdsDXT1(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: boolean | Pick<DdsEncodeOptions, 'isNormalMap' | 'dither'>
): Buffer {
  const isNormalMap = typeof options === 'boolean' ? options : Boolean(options?.isNormalMap);
  const enableDither = typeof options === 'object' && options?.dither !== undefined ? options.dither : !isNormalMap;
  const mips = generateMipmaps(rgba, width, height, undefined, isNormalMap);
  let totalDataSize = 0;
  for (const m of mips) {
    const bw = Math.max(1, (m.width + 3) >> 2);
    const bh = Math.max(1, (m.height + 3) >> 2);
    totalDataSize += bw * bh * 8;
  }

  const buf = Buffer.alloc(128 + totalDataSize);
  buf.writeUInt32LE(DDS_MAGIC, 0);
  buf.writeUInt32LE(124, 4); // dwSize
  buf.writeUInt32LE(DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT | DDSD_LINEARSIZE, 8);
  buf.writeUInt32LE(height, 12);
  buf.writeUInt32LE(width, 16);
  const topBlocksW = Math.max(1, (width + 3) >> 2);
  const topBlocksH = Math.max(1, (height + 3) >> 2);
  buf.writeUInt32LE(topBlocksW * topBlocksH * 8, 20); // pitchOrLinearSize
  buf.writeUInt32LE(0, 24); // depth
  buf.writeUInt32LE(mips.length, 28); // mipMapCount

  // PixelFormat at offset 76
  buf.writeUInt32LE(32, 76); // pf.dwSize
  buf.writeUInt32LE(DDPF_FOURCC, 80);
  buf.writeUInt32LE(fourCC('DXT1'), 84);

  // Caps at offset 108
  buf.writeUInt32LE(DDSCAPS_COMPLEX | DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, 108);

  let off = 128;
  for (const m of mips) {
    const bw = Math.max(1, (m.width + 3) >> 2);
    const bh = Math.max(1, (m.height + 3) >> 2);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        encodeDxtColorBlock(m.data, m.width, m.height, bx * 4, by * 4, buf, off, enableDither);
        off += 8;
      }
    }
  }
  return buf;
}

export function encodeDdsDXT5(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaTestRefOrOptions?: number | DdsEncodeOptions
): Buffer {
  const alphaTestRef = typeof alphaTestRefOrOptions === 'number' ? alphaTestRefOrOptions : alphaTestRefOrOptions?.alphaTestRef;
  const isNormalMap = typeof alphaTestRefOrOptions === 'object' ? Boolean(alphaTestRefOrOptions?.isNormalMap) : false;
  const enableDither =
    typeof alphaTestRefOrOptions === 'object' && alphaTestRefOrOptions?.dither !== undefined
      ? alphaTestRefOrOptions.dither
      : !isNormalMap;
  const mips = generateMipmaps(rgba, width, height, alphaTestRef, isNormalMap);
  let totalDataSize = 0;
  for (const m of mips) {
    const bw = Math.max(1, (m.width + 3) >> 2);
    const bh = Math.max(1, (m.height + 3) >> 2);
    totalDataSize += bw * bh * 16;
  }

  const buf = Buffer.alloc(128 + totalDataSize);
  buf.writeUInt32LE(DDS_MAGIC, 0);
  buf.writeUInt32LE(124, 4);
  buf.writeUInt32LE(DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT | DDSD_LINEARSIZE, 8);
  buf.writeUInt32LE(height, 12);
  buf.writeUInt32LE(width, 16);
  const topBlocksW = Math.max(1, (width + 3) >> 2);
  const topBlocksH = Math.max(1, (height + 3) >> 2);
  buf.writeUInt32LE(topBlocksW * topBlocksH * 16, 20);
  buf.writeUInt32LE(0, 24);
  buf.writeUInt32LE(mips.length, 28);

  buf.writeUInt32LE(32, 76);
  buf.writeUInt32LE(DDPF_FOURCC, 80);
  buf.writeUInt32LE(fourCC('DXT5'), 84);

  buf.writeUInt32LE(DDSCAPS_COMPLEX | DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, 108);

  let off = 128;
  for (const m of mips) {
    const bw = Math.max(1, (m.width + 3) >> 2);
    const bh = Math.max(1, (m.height + 3) >> 2);
    for (let by = 0; by < bh; by++) {
      for (let bx = 0; bx < bw; bx++) {
        encodeDxt5AlphaBlock(m.data, m.width, m.height, bx * 4, by * 4, buf, off);
        encodeDxtColorBlock(m.data, m.width, m.height, bx * 4, by * 4, buf, off + 8, enableDither);
        off += 16;
      }
    }
  }
  return buf;
}

export function encodeDdsRGBA8888(
  rgba: Uint8Array,
  width: number,
  height: number,
  options?: boolean | Pick<DdsEncodeOptions, 'isNormalMap'>
): Buffer {
  const isNormalMap = typeof options === 'boolean' ? options : Boolean(options?.isNormalMap);
  const mips = generateMipmaps(rgba, width, height, undefined, isNormalMap);
  let totalDataSize = 0;
  for (const m of mips) totalDataSize += m.width * m.height * 4;

  const buf = Buffer.alloc(128 + totalDataSize);
  buf.writeUInt32LE(DDS_MAGIC, 0);
  buf.writeUInt32LE(124, 4);
  buf.writeUInt32LE(DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PIXELFORMAT | DDSD_MIPMAPCOUNT | DDSD_PITCH, 8);
  buf.writeUInt32LE(height, 12);
  buf.writeUInt32LE(width, 16);
  buf.writeUInt32LE(width * 4, 20);
  buf.writeUInt32LE(0, 24);
  buf.writeUInt32LE(mips.length, 28);

  // PixelFormat A8R8G8B8 (BGRA byte order in memory)
  buf.writeUInt32LE(32, 76);
  buf.writeUInt32LE(DDPF_RGB | DDPF_ALPHAPIXELS, 80);
  buf.writeUInt32LE(0, 84); // fourCC
  buf.writeUInt32LE(32, 88); // rgbBitCount
  buf.writeUInt32LE(0x00ff0000, 92); // R mask
  buf.writeUInt32LE(0x0000ff00, 96); // G mask
  buf.writeUInt32LE(0x000000ff, 100); // B mask
  buf.writeUInt32LE(0xff000000, 104); // A mask

  buf.writeUInt32LE(DDSCAPS_COMPLEX | DDSCAPS_TEXTURE | DDSCAPS_MIPMAP, 108);

  let off = 128;
  for (const m of mips) {
    const pxCount = m.width * m.height;
    for (let i = 0; i < pxCount; i++) {
      buf[off++] = m.data[i * 4 + 2]; // B
      buf[off++] = m.data[i * 4 + 1]; // G
      buf[off++] = m.data[i * 4]; // R
      buf[off++] = m.data[i * 4 + 3]; // A
    }
  }
  return buf;
}
