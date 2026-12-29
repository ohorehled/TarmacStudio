/**
 * Generates crisp, anti-aliased (4x SSAA) TarmacStudio brand icons:
 * - public/brand-icon.png (256x256)
 * - build/icon.png (512x512)
 * - build/icon.ico (multi-resolution Windows icon: 16, 24, 32, 48, 64, 128, 256)
 * - build/installerSidebar.bmp (164x314 NSIS wizard sidebar graphic)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Signed distance to a rounded box centered at (0, 0) with half-size (bx, by) and corner radius r
function sdRoundedBox(px: number, py: number, bx: number, by: number, r: number): number {
  const qx = Math.abs(px) - bx + r;
  const qy = Math.abs(py) - by + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Signed distance to a line segment AB
function sdSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): { d: number; t: number } {
  const pax = px - ax, pay = py - ay;
  const bax = bx - ax, bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay + 1e-9), 0, 1);
  return { d: Math.hypot(pax - bax * h, pay - bay * h), t: h };
}

// Pre-sampled sharp motorsport perspective S-curve rising from wide bottom-left to sleek top-right
const APEX_CURVE: Array<[number, number]> = [];
{
  const steps = 100;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    // Perspective racing chicane -> clean sweeping apex
    const x = -0.34 + t * 0.72 + Math.sin(t * Math.PI * 1.45) * 0.30;
    const y = 0.86 - t * 1.54;
    APEX_CURVE.push([x, y]);
  }
}

function sampleApexDistance(px: number, py: number): { dist: number; signedDist: number; t: number } {
  let bestD = Infinity;
  let bestSigned = 0;
  let bestT = 0;
  const n = APEX_CURVE.length - 1;
  for (let i = 0; i < n; i++) {
    const [ax, ay] = APEX_CURVE[i];
    const [bx, by] = APEX_CURVE[i + 1];
    const seg = sdSegment(px, py, ax, ay, bx, by);
    if (seg.d < bestD) {
      bestD = seg.d;
      bestT = (i + seg.t) / n;
      const dx = bx - ax, dy = by - ay;
      const cross = dx * (py - ay) - dy * (px - ax);
      bestSigned = cross >= 0 ? seg.d : -seg.d;
    }
  }
  return { dist: bestD, signedDist: bestSigned, t: bestT };
}

function sampleIconPixel(nx: number, ny: number): [number, number, number, number] {
  // Precision machined squircle badge (Obsidian Pit + Titanium Rim)
  const dOuter = sdRoundedBox(nx, ny, 0.91, 0.91, 0.23);
  if (dOuter > 0.015) return [0, 0, 0, 0];

  const outerAlpha = 1 - smoothstep(-0.008, 0.012, dOuter);

  // Directional carbon weave + obsidian slate lighting
  const weave = ((Math.floor((nx + 1) * 32) + Math.floor((ny + 1) * 32)) & 1) === 0 ? 1 : -1;
  const diagGrad = clamp(0.55 - nx * 0.24 - ny * 0.30, 0, 1);
  let r = 9 + diagGrad * 14 + weave * 1.3;
  let g = 11 + diagGrad * 16 + weave * 1.5;
  let b = 15 + diagGrad * 22 + weave * 1.9;

  // Subtle motorsport vermilion atmospheric backlight behind the corner apex
  const glowDist = Math.hypot(nx - 0.14, ny + 0.08);
  const glow = Math.exp(-glowDist * glowDist * 3.4);
  r += glow * 52;
  g += glow * 16;
  b += glow * 6;

  // Precision brushed titanium bevel rim
  const rimBand = 1 - smoothstep(0.0, 0.036, Math.abs(dOuter + 0.028));
  const rimLight = clamp(0.45 - nx * 0.38 - ny * 0.45, 0.18, 1.0);
  r = r * (1 - rimBand * 0.78) + (64 + rimLight * 105) * (rimBand * 0.78);
  g = g * (1 - rimBand * 0.78) + (72 + rimLight * 110) * (rimBand * 0.78);
  b = b * (1 - rimBand * 0.78) + (86 + rimLight * 118) * (rimBand * 0.78);

  // Inner viewport mask (cleanly clips the tarmac road cleanly to the inside of the chassis!)
  const dInner = sdRoundedBox(nx, ny, 0.80, 0.80, 0.16);
  const innerMask = 1 - smoothstep(-0.008, 0.008, dInner);

  if (innerMask > 0.001) {
    let ir = r, ig = g, ib = b;

    // Subtle elevation contour rings (nod to 2m LiDAR topography!)
    const ring = Math.abs(((Math.hypot(nx + 0.32, ny - 0.25) * 6.0) % 1) - 0.5);
    const contour = (1 - smoothstep(0.0, 0.03, ring)) * 0.10;
    ir += contour * 120;
    ig += contour * 135;
    ib += contour * 160;

    // Perspective racing tarmac band (wide foreground -> razor-sharp distant horizon)
    const apex = sampleApexDistance(nx, ny);
    const halfWidth = 0.28 * Math.pow(1 - apex.t * 0.72, 1.15);

    // Clean top cutoff before top edge (angled horizon cut)
    const cutMask = 1 - smoothstep(0.84, 0.90, apex.t);

    // Outer motorsport kerb ONLY on the inside of the right-hand apex!
    if (apex.t > 0.22 && apex.t < 0.72 && apex.signedDist > 0) {
      const kerbD = Math.abs(apex.signedDist - (halfWidth + 0.052));
      const kerbMask = (1 - smoothstep(0.022, 0.032, kerbD)) * cutMask;
      if (kerbMask > 0.001) {
        const stripe = Math.floor(apex.t * 24) % 2 === 0;
        const kr = stripe ? 245 : 225;
        const kg = stripe ? 248 : 29;
        const kb = stripe ? 252 : 72;
        ir = ir * (1 - kerbMask) + kr * kerbMask;
        ig = ig * (1 - kerbMask) + kg * kerbMask;
        ib = ib * (1 - kerbMask) + kb * kerbMask;
      }
    }

    // Dark graphite tarmac surface with crisp bright edge borders
    const roadMask = (1 - smoothstep(halfWidth - 0.009, halfWidth + 0.009, apex.dist)) * cutMask;
    if (roadMask > 0.001) {
      // Dark asphalt base + subtle sheen
      let rr = 28 + apex.t * 14;
      let rg = 32 + apex.t * 16;
      let rb = 40 + apex.t * 19;

      // Crisp white tarmac edge stripes
      const edgeD = Math.abs(apex.dist - (halfWidth - 0.022));
      const edgeStripe = 1 - smoothstep(0.006, 0.014, edgeD);
      rr = rr * (1 - edgeStripe * 0.78) + 236 * (edgeStripe * 0.78);
      rg = rg * (1 - edgeStripe * 0.78) + 240 * (edgeStripe * 0.78);
      rb = rb * (1 - edgeStripe * 0.78) + 246 * (edgeStripe * 0.78);

      // Glowing Vermilion-to-Amber Ideal Racing Line carving right through the apex!
      const idealOffset = Math.sin(apex.t * Math.PI * 1.45) * halfWidth * 0.34;
      const lineDist = Math.abs(apex.signedDist - idealOffset);
      const lineHalfW = Math.max(0.026, halfWidth * 0.28);
      const racingLine = 1 - smoothstep(lineHalfW - 0.008, lineHalfW + 0.008, lineDist);
      if (racingLine > 0.001) {
        const lr = 255;
        const lg = 72 + apex.t * 88;
        const lb = 22 + apex.t * 18;
        rr = rr * (1 - racingLine) + lr * racingLine;
        rg = rg * (1 - racingLine) + lg * racingLine;
        rb = rb * (1 - racingLine) + lb * racingLine;
      }

      ir = ir * (1 - roadMask) + rr * roadMask;
      ig = ig * (1 - roadMask) + rg * roadMask;
      ib = ib * (1 - roadMask) + rb * roadMask;
    }

    // Crisp motorsport viewfinder ticks (top-left & bottom-right)
    const tick1 = sdSegment(nx, ny, -0.66, -0.66, -0.48, -0.66).d;
    const tick2 = sdSegment(nx, ny, -0.66, -0.66, -0.66, -0.48).d;
    const tick3 = sdSegment(nx, ny, 0.66, 0.66, 0.48, 0.66).d;
    const tick4 = sdSegment(nx, ny, 0.66, 0.66, 0.66, 0.48).d;
    const tickD = Math.min(tick1, tick2, tick3, tick4);
    const tickMask = (1 - smoothstep(0.012, 0.022, tickD)) * 0.80;
    ir = ir * (1 - tickMask) + 236 * tickMask;
    ig = ig * (1 - tickMask) + 240 * tickMask;
    ib = ib * (1 - tickMask) + 246 * tickMask;

    r = r * (1 - innerMask) + ir * innerMask;
    g = g * (1 - innerMask) + ig * innerMask;
    b = b * (1 - innerMask) + ib * innerMask;
  }

  return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255), outerAlpha * 255];
}

function renderIconRgba(size: number, ssaa = 4): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const invSamples = 1 / (ssaa * ssaa);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      for (let sy = 0; sy < ssaa; sy++) {
        for (let sx = 0; sx < ssaa; sx++) {
          const u = ((x + (sx + 0.5) / ssaa) / size) * 2 - 1;
          const v = ((y + (sy + 0.5) / ssaa) / size) * 2 - 1;
          const [r, g, b, a] = sampleIconPixel(u, v);
          // Premultiply alpha during box averaging for halo-free edges!
          const af = a / 255;
          sr += r * af;
          sg += g * af;
          sb += b * af;
          sa += a;
        }
      }
      const avgA = sa * invSamples;
      const idx = (y * size + x) * 4;
      if (avgA > 0.5) {
        const invA = 255 / avgA;
        out[idx] = Math.round(clamp(sr * invSamples * invA, 0, 255));
        out[idx + 1] = Math.round(clamp(sg * invSamples * invA, 0, 255));
        out[idx + 2] = Math.round(clamp(sb * invSamples * invA, 0, 255));
        out[idx + 3] = Math.round(clamp(avgA, 0, 255));
      }
    }
  }
  return out;
}

function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba);
  return PNG.sync.write(png);
}

/**
 * Packages multiple PNG frames into a standard multi-resolution Windows .ICO file.
 */
function encodeIco(frames: Array<{ size: number; png: Buffer }>): Buffer {
  const headerSize = 6;
  const dirEntrySize = 16;
  let offset = headerSize + frames.length * dirEntrySize;
  const totalSize = offset + frames.reduce((s, f) => s + f.png.length, 0);
  const buf = Buffer.alloc(totalSize);

  buf.writeUInt16LE(0, 0); // reserved
  buf.writeUInt16LE(1, 2); // type = ICO
  buf.writeUInt16LE(frames.length, 4);

  frames.forEach((frame, idx) => {
    const pos = headerSize + idx * dirEntrySize;
    buf.writeUInt8(frame.size >= 256 ? 0 : frame.size, pos + 0); // 0 means 256px in ICO spec
    buf.writeUInt8(frame.size >= 256 ? 0 : frame.size, pos + 1);
    buf.writeUInt8(0, pos + 2); // palette
    buf.writeUInt8(0, pos + 3); // reserved
    buf.writeUInt16LE(1, pos + 4); // color planes
    buf.writeUInt16LE(32, pos + 6); // bits per pixel
    buf.writeUInt32LE(frame.png.length, pos + 8);
    buf.writeUInt32LE(offset, pos + 12);

    frame.png.copy(buf, offset);
    offset += frame.png.length;
  });

  return buf;
}

/**
 * Generates a 24-bit uncompressed BMP (164x314) for the Windows NSIS installer sidebar!
 */
function renderNsisSidebarBmp(): Buffer {
  const w = 164;
  const h = 314;
  const rowStride = Math.ceil((w * 3) / 4) * 4;
  const pixelBytes = rowStride * h;
  const buf = Buffer.alloc(54 + pixelBytes);

  // BITMAPFILEHEADER
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(54 + pixelBytes, 2);
  buf.writeUInt32LE(54, 10);
  // BITMAPINFOHEADER
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelBytes, 34);

  for (let y = 0; y < h; y++) {
    const bmpRow = h - 1 - y; // BMP is bottom-up
    for (let x = 0; x < w; x++) {
      const u = x / w;
      const v = y / h;
      const weave = ((Math.floor(x / 6) + Math.floor(y / 6)) & 1) === 0 ? 1 : -1;
      let r = 10 + (1 - v) * 10 + weave * 1.4;
      let g = 12 + (1 - v) * 11 + weave * 1.5;
      let b = 17 + (1 - v) * 15 + weave * 1.8;

      // Subtle diagonal orange racing stripe across bottom half
      const stripePos = Math.abs((u * 0.85 + v * 0.55) - 0.92);
      const stripe = 1 - smoothstep(0.015, 0.032, stripePos);
      r = r * (1 - stripe) + 255 * stripe;
      g = g * (1 - stripe) + 77 * stripe;
      b = b * (1 - stripe) + 26 * stripe;

      // Centered mini emblem in upper third
      const ix = (x - w * 0.5) / 56;
      const iy = (y - 92) / 56;
      if (Math.abs(ix) <= 1 && Math.abs(iy) <= 1) {
        const [er, eg, eb, ea] = sampleIconPixel(ix, iy);
        const af = ea / 255;
        r = r * (1 - af) + er * af;
        g = g * (1 - af) + eg * af;
        b = b * (1 - af) + eb * af;
      }

      // Crisp 1px right border
      if (x === w - 1) { r = 42; g = 48; b = 62; }

      const off = 54 + bmpRow * rowStride + x * 3;
      buf[off] = Math.round(clamp(b, 0, 255));
      buf[off + 1] = Math.round(clamp(g, 0, 255));
      buf[off + 2] = Math.round(clamp(r, 0, 255));
    }
  }
  return buf;
}

async function main() {
  const buildDir = path.resolve(process.cwd(), 'build');
  const publicDir = path.resolve(process.cwd(), 'public');
  await fs.mkdir(buildDir, { recursive: true });
  await fs.mkdir(publicDir, { recursive: true });

  console.log('Rendering TarmacStudio brand assets (4x SSAA)...');
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const frames: Array<{ size: number; png: Buffer }> = [];

  for (const sz of icoSizes) {
    const rgba = renderIconRgba(sz, sz <= 48 ? 4 : 3);
    const png = encodePng(rgba, sz, sz);
    frames.push({ size: sz, png });
    if (sz === 256) {
      await fs.writeFile(path.join(publicDir, 'brand-icon.png'), png);
    }
  }

  const icon512 = encodePng(renderIconRgba(512, 2), 512, 512);
  await fs.writeFile(path.join(buildDir, 'icon.png'), icon512);

  const icoBuf = encodeIco(frames);
  await fs.writeFile(path.join(buildDir, 'icon.ico'), icoBuf);

  const sidebarBmp = renderNsisSidebarBmp();
  await fs.writeFile(path.join(buildDir, 'installerSidebar.bmp'), sidebarBmp);

  console.log(`Generated: build/icon.png, build/icon.ico (${(icoBuf.length / 1024).toFixed(1)} KB), build/installerSidebar.bmp, public/brand-icon.png`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
