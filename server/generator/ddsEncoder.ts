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

function generateMipmaps(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaTestRef?: number
): Array<{ width: number; height: number; data: Uint8Array }> {
  const mips = [{ width, height, data: rgba }];
  const preserveCoverage = alphaTestRef !== undefined && alphaTestRef > 0 && alphaTestRef < 255;
  const targetCoverage = preserveCoverage ? measureAlphaCoverage(rgba, alphaTestRef, 1) : 0;

  let curW = width;
  let curH = height;
  let curRaw = rgba;
  while (curW > 1 || curH > 1) {
    const next = preserveCoverage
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

function rgb888To565(r: number, g: number, b: number): number {
  return ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3);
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
  offset: number
): void {
  let minR = 255, minG = 255, minB = 255;
  let maxR = 0, maxG = 0, maxB = 0;

  const blockR = new Uint8Array(16);
  const blockG = new Uint8Array(16);
  const blockB = new Uint8Array(16);

  for (let py = 0; py < 4; py++) {
    const y = Math.min(h - 1, by + py);
    for (let px = 0; px < 4; px++) {
      const x = Math.min(w - 1, bx + px);
      const idx = (y * w + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const pi = py * 4 + px;
      blockR[pi] = r;
      blockG[pi] = g;
      blockB[pi] = b;
      if (r < minR) minR = r;
      if (g < minG) minG = g;
      if (b < minB) minB = b;
      if (r > maxR) maxR = r;
      if (g > maxG) maxG = g;
      if (b > maxB) maxB = b;
    }
  }

  // Slightly inset bounding box for better BC1 quality
  const insetR = (maxR - minR) >> 4;
  const insetG = (maxG - minG) >> 4;
  const insetB = (maxB - minB) >> 4;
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
    const r = blockR[i], g = blockG[i], b = blockB[i];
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
  const alphas = new Uint8Array(16);

  for (let py = 0; py < 4; py++) {
    const y = Math.min(h - 1, by + py);
    for (let px = 0; px < 4; px++) {
      const x = Math.min(w - 1, bx + px);
      const a = rgba[(y * w + x) * 4 + 3];
      alphas[py * 4 + px] = a;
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
    const a = alphas[i];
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

export function encodeDdsDXT1(rgba: Uint8Array, width: number, height: number): Buffer {
  const mips = generateMipmaps(rgba, width, height);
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
        encodeDxtColorBlock(m.data, m.width, m.height, bx * 4, by * 4, buf, off);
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
  alphaTestRef?: number
): Buffer {
  const mips = generateMipmaps(rgba, width, height, alphaTestRef);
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
        encodeDxtColorBlock(m.data, m.width, m.height, bx * 4, by * 4, buf, off + 8);
        off += 16;
      }
    }
  }
  return buf;
}

export function encodeDdsRGBA8888(rgba: Uint8Array, width: number, height: number): Buffer {
  const mips = generateMipmaps(rgba, width, height);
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
