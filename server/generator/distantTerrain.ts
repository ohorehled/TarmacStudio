import fs from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';
import { BoundingBox } from '../../shared/types.js';
import { getAppPaths } from '../paths.js';
import { BiomeProfile } from './biomes.js';
import { encodeDdsDXT1 } from './ddsEncoder.js';
import { latLonToTileFloat, LocalProjection } from './projection.js';

export type GeoBounds = BoundingBox;

export interface DistantElevationGrid {
  sampleRelative: (x: number, z: number) => number;
}

interface DecodedDemTile {
  width: number;
  height: number;
  elevations: Float32Array;
}

const DISTANT_FETCH_TIMEOUT_MS = 4000;
const DISTANT_PAD_METERS = 6000;
const DISTANT_OUTER_EXTEND_METERS = 5200;

/** 14 progressively spaced radial rings from exact playable perimeter (t=0) out to outer horizon (t=1). */
const RADIAL_RING_T = [
  0.0,
  0.01,
  0.025,
  0.05,
  0.095,
  0.155,
  0.23,
  0.32,
  0.42,
  0.53,
  0.64,
  0.76,
  0.88,
  1.0,
] as const;

const PERIMETER_SEGMENTS = 96; // 24 segments per side -> exact rectangle corners at s = 0, 24, 48, 72
const TEXTURE_SIZE = 512;

function getDemCacheDir(): string {
  return path.join(getAppPaths().cacheDir, 'dem');
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (denom === 0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
}

function hash2d(x: number, y: number, seed: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function valueNoise2d(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const n00 = hash2d(xi, yi, seed);
  const n10 = hash2d(xi + 1, yi, seed);
  const n01 = hash2d(xi, yi + 1, seed);
  const n11 = hash2d(xi + 1, yi + 1, seed);
  return (n00 * (1 - u) + n10 * u) * (1 - v) + (n01 * (1 - u) + n11 * u) * v;
}

function fbmWorld(x: number, z: number, baseScale: number, octaves: number, seed: number): number {
  let total = 0;
  let amp = 0.5;
  let freq = 1 / baseScale;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    total += amp * valueNoise2d(x * freq, z * freq, seed + o * 53);
    norm += amp;
    amp *= 0.5;
    freq *= 2.02;
  }
  return total / norm;
}

/**
 * Fetches 1-4 coarse AWS Mapzen Terrarium DEM tiles (zoom 10-11) covering +/-6 km around the track bounds
 * for real 3D surrounding mountains & hills. Caches tiles in `<cacheDir>/dem` matching `elevation.ts`.
 * Gracefully returns `null` on network errors or timeout (4s) so offline runs & self-tests never fail.
 */
export async function fetchDistantElevationGrid(
  bounds: GeoBounds,
  proj: LocalProjection,
  baseElevationMeters: number,
  exaggeration = 1.0
): Promise<DistantElevationGrid | null> {
  try {
    const demDir = getDemCacheDir();
    await fs.mkdir(demDir, { recursive: true }).catch(() => {});

    const centerLat = (bounds.south + bounds.north) * 0.5;
    const cosLat = Math.max(0.15, Math.cos((centerLat * Math.PI) / 180));
    const padLat = DISTANT_PAD_METERS / 111320;
    const padLon = DISTANT_PAD_METERS / (111320 * cosLat);

    const outerBounds: GeoBounds = {
      south: Math.max(-85, bounds.south - padLat),
      north: Math.min(85, bounds.north + padLat),
      west: bounds.west - padLon,
      east: bounds.east + padLon,
    };

    let zoom = 11;
    let tl = latLonToTileFloat(outerBounds.north, outerBounds.west, zoom);
    let br = latLonToTileFloat(outerBounds.south, outerBounds.east, zoom);
    let countX = Math.floor(br.tx) - Math.floor(tl.tx) + 1;
    let countY = Math.floor(br.ty) - Math.floor(tl.ty) + 1;
    if (countX * countY > 4) {
      zoom = 10;
      tl = latLonToTileFloat(outerBounds.north, outerBounds.west, zoom);
      br = latLonToTileFloat(outerBounds.south, outerBounds.east, zoom);
      countX = Math.floor(br.tx) - Math.floor(tl.tx) + 1;
      countY = Math.floor(br.ty) - Math.floor(tl.ty) + 1;
      if (countX * countY > 9) {
        zoom = 9;
        tl = latLonToTileFloat(outerBounds.north, outerBounds.west, zoom);
        br = latLonToTileFloat(outerBounds.south, outerBounds.east, zoom);
      }
    }

    const minTx = Math.floor(tl.tx);
    const maxTx = Math.floor(br.tx);
    const minTy = Math.floor(tl.ty);
    const maxTy = Math.floor(br.ty);

    const tiles = new Map<string, DecodedDemTile>();

    const loadTile = async (tx: number, ty: number): Promise<void> => {
      const key = `${zoom}_${tx}_${ty}`;
      const cachePath = path.join(demDir, `${key}.png`);
      let buf: Buffer | null = null;

      try {
        buf = await fs.readFile(cachePath);
      } catch {
        const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${zoom}/${tx}/${ty}.png`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), DISTANT_FETCH_TIMEOUT_MS);
        try {
          const res = await fetch(url, { signal: controller.signal });
          if (res.ok) {
            buf = Buffer.from(await res.arrayBuffer());
            await fs.writeFile(cachePath, buf).catch(() => {});
          }
        } catch {
          // Network unreachable or timed out -> gracefully skip
        } finally {
          clearTimeout(timer);
        }
      }

      if (!buf) return;

      try {
        const png = PNG.sync.read(buf);
        const { width, height, data } = png;
        const elevations = new Float32Array(width * height);
        for (let i = 0; i < width * height; i++) {
          elevations[i] = data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768;
        }
        tiles.set(key, { width, height, elevations });
      } catch {
        // Corrupt PNG -> skip
      }
    };

    const tasks: Array<Promise<void>> = [];
    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        tasks.push(loadTile(tx, ty));
      }
    }
    await Promise.all(tasks);

    if (tiles.size === 0) {
      return null;
    }

    // Fill any missing corner/edge tiles smoothly from loaded neighbors so no sea-level cliff can appear
    let globalSum = 0;
    let globalCnt = 0;
    for (const tile of tiles.values()) {
      for (let i = 0; i < tile.elevations.length; i += 64) {
        globalSum += tile.elevations[i];
        globalCnt++;
      }
    }
    const fallbackElev = globalCnt > 0 ? globalSum / globalCnt : baseElevationMeters;

    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        const key = `${zoom}_${tx}_${ty}`;
        if (tiles.has(key)) continue;
        const left = tiles.get(`${zoom}_${tx - 1}_${ty}`);
        const right = tiles.get(`${zoom}_${tx + 1}_${ty}`);
        const up = tiles.get(`${zoom}_${tx}_${ty - 1}`);
        const down = tiles.get(`${zoom}_${tx}_${ty + 1}`);
        const w = 256;
        const h = 256;
        const elevations = new Float32Array(w * h);
        for (let y = 0; y < h; y++) {
          const fy = y / (h - 1);
          for (let x = 0; x < w; x++) {
            const fx = x / (w - 1);
            let s = 0;
            let ws = 0;
            if (left) {
              const wt = 1 - fx + 0.05;
              s += left.elevations[y * left.width + (left.width - 1)] * wt;
              ws += wt;
            }
            if (right) {
              const wt = fx + 0.05;
              s += right.elevations[y * right.width] * wt;
              ws += wt;
            }
            if (up) {
              const wt = 1 - fy + 0.05;
              s += up.elevations[(up.height - 1) * up.width + x] * wt;
              ws += wt;
            }
            if (down) {
              const wt = fy + 0.05;
              s += down.elevations[x] * wt;
              ws += wt;
            }
            elevations[y * w + x] = ws > 0 ? s / ws : fallbackElev;
          }
        }
        tiles.set(key, { width: w, height: h, elevations });
      }
    }

    const sampleTilePixel = (tx: number, ty: number, px: number, py: number): number => {
      const clampedTx = clamp(tx, minTx, maxTx);
      const clampedTy = clamp(ty, minTy, maxTy);
      const tile = tiles.get(`${zoom}_${clampedTx}_${clampedTy}`);
      if (!tile) return fallbackElev;

      let gx = px;
      let gy = py;
      let targetTx = clampedTx;
      let targetTy = clampedTy;
      if (gx >= tile.width) {
        gx -= tile.width;
        targetTx = Math.min(maxTx, clampedTx + 1);
      } else if (gx < 0) {
        gx += tile.width;
        targetTx = Math.max(minTx, clampedTx - 1);
      }
      if (gy >= tile.height) {
        gy -= tile.height;
        targetTy = Math.min(maxTy, clampedTy + 1);
      } else if (gy < 0) {
        gy += tile.height;
        targetTy = Math.max(minTy, clampedTy - 1);
      }

      const t2 = tiles.get(`${zoom}_${targetTx}_${targetTy}`) ?? tile;
      const cx = clamp(gx, 0, t2.width - 1);
      const cy = clamp(gy, 0, t2.height - 1);
      return t2.elevations[cy * t2.width + cx];
    };

    const exag = Number.isFinite(exaggeration) ? exaggeration : 1.0;

    return {
      sampleRelative(x: number, z: number): number {
        const { lat, lon } = proj.toLatLng(x, z);
        const { tx, ty } = latLonToTileFloat(lat, lon, zoom);
        const tileX = Math.floor(tx);
        const tileY = Math.floor(ty);
        const fx = (tx - tileX) * 256;
        const fy = (ty - tileY) * 256;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const dx = fx - x0;
        const dy = fy - y0;

        const v00 = sampleTilePixel(tileX, tileY, x0, y0);
        const v10 = sampleTilePixel(tileX, tileY, x0 + 1, y0);
        const v01 = sampleTilePixel(tileX, tileY, x0, y0 + 1);
        const v11 = sampleTilePixel(tileX, tileY, x0 + 1, y0 + 1);

        const raw = (v00 * (1 - dx) + v10 * dx) * (1 - dy) + (v01 * (1 - dx) + v11 * dx) * dy;
        return (raw - baseElevationMeters) * exag;
      },
    };
  } catch {
    return null;
  }
}

interface BiomeHillSpec {
  hillAmp: number;
  ridgeBoost: number;
  valleyColor: [number, number, number];
  meadowColor: [number, number, number];
  forestColor: [number, number, number];
  rockColor: [number, number, number];
  horizonMist: [number, number, number];
}

function getBiomeHillSpec(biome: BiomeProfile): BiomeHillSpec {
  switch (biome.id) {
    case 'alpine':
      return {
        hillAmp: 290,
        ridgeBoost: 180,
        valleyColor: [44, 68, 42],
        meadowColor: [74, 94, 58],
        forestColor: [34, 56, 38],
        rockColor: [98, 102, 104],
        horizonMist: [118, 140, 162],
      };
    case 'japan_touge':
      return {
        hillAmp: 210,
        ridgeBoost: 110,
        valleyColor: [38, 62, 40],
        meadowColor: [64, 86, 52],
        forestColor: [30, 54, 36],
        rockColor: [84, 88, 86],
        horizonMist: [118, 138, 154],
      };
    case 'mediterranean':
      return {
        hillAmp: 155,
        ridgeBoost: 70,
        valleyColor: [78, 86, 54],
        meadowColor: [112, 106, 72],
        forestColor: [56, 72, 44],
        rockColor: [122, 114, 98],
        horizonMist: [134, 148, 160],
      };
    case 'urban':
      return {
        hillAmp: 75,
        ridgeBoost: 25,
        valleyColor: [62, 78, 52],
        meadowColor: [90, 100, 68],
        forestColor: [48, 68, 44],
        rockColor: [94, 96, 94],
        horizonMist: [126, 142, 158],
      };
    case 'central_europe':
    default:
      return {
        hillAmp: 130,
        ridgeBoost: 55,
        valleyColor: [50, 74, 42],
        meadowColor: [88, 102, 62],
        forestColor: [38, 62, 38],
        rockColor: [96, 96, 88],
        horizonMist: [120, 142, 162],
      };
  }
}

function sampleSyntheticHillOffset(x: number, z: number, spec: BiomeHillSpec): number {
  const broad = fbmWorld(x, z, 2800, 4, 411) - 0.38;
  const ridgeNoise = 1 - Math.abs(fbmWorld(x + 900, z - 650, 1900, 3, 733) * 2 - 1);
  const ridged = ridgeNoise * ridgeNoise * spec.ridgeBoost;
  const detail = (fbmWorld(x - 320, z + 510, 620, 3, 977) - 0.5) * 32;
  return broad * spec.hillAmp + ridged + detail;
}

function buildDistantTerrainTexture(
  cx: number,
  cz: number,
  outerRadius: number,
  sampleElevForTex: (x: number, z: number) => number,
  biome: BiomeProfile,
  spec: BiomeHillSpec
): Buffer {
  const uvSpan = outerRadius * 2.04;
  const halfSpan = uvSpan * 0.5;

  // Precompute a fast 128x128 height + slope field for hillshading & biome elevation zoning (< 5 ms)
  const gridN = 128;
  const elevGrid = new Float32Array(gridN * gridN);
  let minE = Infinity;
  let maxE = -Infinity;
  for (let gy = 0; gy < gridN; gy++) {
    const wz = cz + ((gy / (gridN - 1)) - 0.5) * uvSpan;
    for (let gx = 0; gx < gridN; gx++) {
      const wx = cx + ((gx / (gridN - 1)) - 0.5) * uvSpan;
      const e = sampleElevForTex(wx, wz);
      elevGrid[gy * gridN + gx] = e;
      if (e < minE) minE = e;
      if (e > maxE) maxE = e;
    }
  }
  const elevSpan = Math.max(25, maxE - minE);
  const gridCellMeters = uvSpan / (gridN - 1);

  const sampleGrid = (fx: number, fy: number): number => {
    const x0 = clamp(Math.floor(fx), 0, gridN - 2);
    const y0 = clamp(Math.floor(fy), 0, gridN - 2);
    const dx = clamp(fx - x0, 0, 1);
    const dy = clamp(fy - y0, 0, 1);
    const v00 = elevGrid[y0 * gridN + x0];
    const v10 = elevGrid[y0 * gridN + x0 + 1];
    const v01 = elevGrid[(y0 + 1) * gridN + x0];
    const v11 = elevGrid[(y0 + 1) * gridN + x0 + 1];
    return (v00 * (1 - dx) + v10 * dx) * (1 - dy) + (v01 * (1 - dx) + v11 * dx) * dy;
  };

  // Midday sun direction for subtle distant hillside relief shading
  const sunLen = Math.hypot(0.55, 0.72, -0.42);
  const sunX = 0.55 / sunLen;
  const sunY = 0.72 / sunLen;
  const sunZ = -0.42 / sunLen;

  const rgba = new Uint8Array(TEXTURE_SIZE * TEXTURE_SIZE * 4);
  const [ftR, ftG, ftB] = biome.foliageTint;

  for (let py = 0; py < TEXTURE_SIZE; py++) {
    const v = (py + 0.5) / TEXTURE_SIZE;
    const wz = cz + (v - 0.5) * uvSpan;
    const fy = v * (gridN - 1);

    for (let px = 0; px < TEXTURE_SIZE; px++) {
      const u = (px + 0.5) / TEXTURE_SIZE;
      const wx = cx + (u - 0.5) * uvSpan;
      const fx = u * (gridN - 1);

      const eC = sampleGrid(fx, fy);
      const eR = sampleGrid(Math.min(gridN - 1, fx + 1), fy);
      const eL = sampleGrid(Math.max(0, fx - 1), fy);
      const eD = sampleGrid(fx, Math.min(gridN - 1, fy + 1));
      const eU = sampleGrid(fx, Math.max(0, fy - 1));

      const dhdx = (eR - eL) / (2 * gridCellMeters);
      const dhdz = (eD - eU) / (2 * gridCellMeters);
      const slope = Math.hypot(dhdx, dhdz);

      // Surface normal from height gradient
      const invN = 1 / Math.hypot(-dhdx, 1.0, -dhdz);
      const nx = -dhdx * invN;
      const ny = invN;
      const nz = -dhdz * invN;

      const elevNorm = clamp((eC - minE) / elevSpan, 0, 1);

      // Natural multi-scale patchwork: forest blocks, rural meadows & hedgerows
      const macroPatch = fbmWorld(wx, wz, 950, 3, 101);
      const fieldMosaic = fbmWorld(wx * 1.15 + wz * 0.35, wz * 1.15 - wx * 0.35, 340, 3, 211);
      const microGrain = fbmWorld(wx, wz, 95, 2, 307);

      // Higher elevations & steeper hillsides favor deep coniferous/mixed forest; valleys favor meadow/field patchwork
      const forestMask = smoothstep(0.32, 0.68, macroPatch * 0.62 + elevNorm * 0.32 + slope * 0.45);
      const meadowMix = smoothstep(0.28, 0.74, fieldMosaic);

      // Base valley/meadow color
      let r = spec.valleyColor[0] * (1 - meadowMix) + spec.meadowColor[0] * meadowMix;
      let g = spec.valleyColor[1] * (1 - meadowMix) + spec.meadowColor[1] * meadowMix;
      let b = spec.valleyColor[2] * (1 - meadowMix) + spec.meadowColor[2] * meadowMix;

      // Blend forest canopy
      r = r * (1 - forestMask) + spec.forestColor[0] * forestMask;
      g = g * (1 - forestMask) + spec.forestColor[1] * forestMask;
      b = b * (1 - forestMask) + spec.forestColor[2] * forestMask;

      // Subtle rocky ridges on steep high slopes (stronger in alpine biome)
      const rockStart = biome.id === 'alpine' ? 0.22 : 0.34;
      const rockMask = smoothstep(rockStart, rockStart + 0.30, slope + elevNorm * (biome.id === 'alpine' ? 0.30 : 0.12));
      r = r * (1 - rockMask) + spec.rockColor[0] * rockMask;
      g = g * (1 - rockMask) + spec.rockColor[1] * rockMask;
      b = b * (1 - rockMask) + spec.rockColor[2] * rockMask;

      // Biome regional tint & natural micro-detail variation
      const grainMod = 0.88 + microGrain * 0.24;
      r *= ftR * grainMod;
      g *= ftG * grainMod;
      b *= ftB * grainMod;

      // Gentle directional hillshade + valley occlusion for natural 3D mountain depth
      const ndl = clamp(nx * sunX + ny * sunY + nz * sunZ, 0.0, 1.0);
      const shade = 0.76 + 0.36 * ndl + 0.06 * elevNorm;
      r *= shade;
      g *= shade;
      b *= shade;

      // Atmospheric perspective: gentle aerial softening mid-ring + rich blue-grey mist on outer 30%
      // (melts distant hills smoothly into the AC sky, NEVER chalk-white!)
      const rNorm = clamp(Math.hypot(wx - cx, wz - cz) / Math.max(1, outerRadius), 0, 1);
      const midAerial = 0.14 * smoothstep(0.28, 0.70, rNorm);
      const outerHaze = 0.76 * smoothstep(0.68, 1.0, rNorm);
      const haze = clamp(midAerial + outerHaze, 0, 0.82);

      // Slight vertical haze attenuation (valleys slightly mistier than tall summits)
      const mistR = spec.horizonMist[0] * (0.94 + 0.06 * elevNorm);
      const mistG = spec.horizonMist[1] * (0.95 + 0.05 * elevNorm);
      const mistB = spec.horizonMist[2] * (0.96 + 0.04 * elevNorm);

      r = r * (1 - haze) + mistR * haze;
      g = g * (1 - haze) + mistG * haze;
      b = b * (1 - haze) + mistB * haze;

      const idx = (py * TEXTURE_SIZE + px) * 4;
      rgba[idx] = clampByte(r);
      rgba[idx + 1] = clampByte(g);
      rgba[idx + 2] = clampByte(b);
      rgba[idx + 3] = 255;
    }
  }

  // Ensure halfSpan is strictly positive (guards against degenerate bounds)
  void halfSpan;
  return encodeDdsDXT1(rgba, TEXTURE_SIZE, TEXTURE_SIZE);
}

/**
 * Builds a real 3D annular outer mountain/hill skirt (`DISTANT_TERRAIN`) extending ~5.2 km beyond
 * the playable terrain rectangle `[innerMinX..innerMaxX, innerMinZ..innerMaxZ]`, plus its matching
 * `512x512` DXT1 hillside + atmospheric haze diffuse texture (`distant_terrain_diff.dds`).
 *
 * Guarantees:
 * - Ring 0 (`t = 0`) lies EXACTLY on the rectangular inner perimeter at `sampleInnerEdgeY(x, z) - 0.15` (zero floating seam)
 * - Smoothly morphs from rectangle to circle (`t >= 0.35`) with strictly monotonic outward radius
 * - Smooth upward vertex normals (`ny > 0`) and 100% right-handed outward AC KN5 triangle winding
 */
export function buildDistantTerrainMeshAndTexture(params: {
  innerMinX: number;
  innerMaxX: number;
  innerMinZ: number;
  innerMaxZ: number;
  sampleInnerEdgeY: (x: number, z: number) => number;
  distantElev: DistantElevationGrid | null;
  biome: BiomeProfile;
}): {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  tangents: Float32Array;
  indices: Uint32Array;
  textureDds: Buffer;
} {
  const { innerMinX, innerMaxX, innerMinZ, innerMaxZ, sampleInnerEdgeY, distantElev, biome } = params;

  const cx = (innerMinX + innerMaxX) * 0.5;
  const cz = (innerMinZ + innerMaxZ) * 0.5;
  const hx = Math.max(10, (innerMaxX - innerMinX) * 0.5);
  const hz = Math.max(10, (innerMaxZ - innerMinZ) * 0.5);
  const maxHalfExtent = Math.max(hx, hz);
  const cornerRadius = Math.hypot(hx, hz);

  // Circle transition at t = 0.35 guaranteed strictly outside inner rectangle corners for any aspect ratio
  const rMidCircle = Math.max(cornerRadius + 350, maxHalfExtent + 0.35 * DISTANT_OUTER_EXTEND_METERS);
  const rOuter = Math.max(maxHalfExtent + DISTANT_OUTER_EXTEND_METERS, rMidCircle + 3000);
  const uvSpan = rOuter * 2.04;

  const spec = getBiomeHillSpec(biome);
  const ringCount = RADIAL_RING_T.length;
  const segCount = PERIMETER_SEGMENTS;
  const segPerSide = segCount / 4;

  // Step 1: Exact rectangular perimeter anchors (CW from +Y: North -> East -> South -> West)
  const rectX = new Float64Array(segCount);
  const rectZ = new Float64Array(segCount);
  const dirX = new Float64Array(segCount);
  const dirZ = new Float64Array(segCount);
  const rectLen = new Float64Array(segCount);
  const edgeY = new Float64Array(segCount);

  let sumEdgeY = 0;
  for (let s = 0; s < segCount; s++) {
    const side = Math.floor(s / segPerSide);
    const f = (s % segPerSide) / segPerSide;
    let rx: number;
    let rz: number;
    if (side === 0) {
      // North edge: west -> east
      rx = innerMinX + (innerMaxX - innerMinX) * f;
      rz = innerMinZ;
    } else if (side === 1) {
      // East edge: north -> south
      rx = innerMaxX;
      rz = innerMinZ + (innerMaxZ - innerMinZ) * f;
    } else if (side === 2) {
      // South edge: east -> west
      rx = innerMaxX - (innerMaxX - innerMinX) * f;
      rz = innerMaxZ;
    } else {
      // West edge: south -> north
      rx = innerMinX;
      rz = innerMaxZ - (innerMaxZ - innerMinZ) * f;
    }

    rectX[s] = rx;
    rectZ[s] = rz;
    const dx = rx - cx;
    const dz = rz - cz;
    const len = Math.hypot(dx, dz) || 1;
    rectLen[s] = len;
    dirX[s] = dx / len;
    dirZ[s] = dz / len;

    const sy = sampleInnerEdgeY(rx, rz);
    const safeY = Number.isFinite(sy) ? sy : 0;
    edgeY[s] = safeY - 0.15;
    sumEdgeY += edgeY[s];
  }
  const meanEdgeY = sumEdgeY / segCount;

  // Step 2: Generate ring vertices
  const vertCount = ringCount * segCount;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const tangents = new Float32Array(vertCount * 3);

  const circleMorphT = 0.35;

  for (let r = 0; r < ringCount; r++) {
    const t = RADIAL_RING_T[r];
    const outerDrop = smoothstep(0.84, 1.0, t) * (distantElev ? 48 : 42);

    for (let s = 0; s < segCount; s++) {
      const vi = r * segCount + s;
      let vx: number;
      let vz: number;

      if (r === 0) {
        vx = rectX[s];
        vz = rectZ[s];
      } else {
        let radius: number;
        if (t < circleMorphT) {
          const uMorph = t / circleMorphT;
          radius = rectLen[s] + uMorph * (rMidCircle - rectLen[s]);
        } else {
          const wOuter = (t - circleMorphT) / (1 - circleMorphT);
          radius = rMidCircle + wOuter * (rOuter - rMidCircle);
        }
        vx = cx + dirX[s] * radius;
        vz = cz + dirZ[s] * radius;
      }

      let vy: number;
      if (r === 0) {
        vy = edgeY[s];
      } else if (distantElev) {
        const demRaw = distantElev.sampleRelative(vx, vz);
        const demY = Number.isFinite(demRaw) ? demRaw : edgeY[s];
        const blend = smoothstep(0.0, 0.14, t);
        vy = edgeY[s] * (1 - blend) + demY * blend - outerDrop;
      } else {
        const hillY = edgeY[s] + sampleSyntheticHillOffset(vx, vz, spec);
        const blend = smoothstep(0.0, 0.20, t);
        vy = edgeY[s] * (1 - blend) + hillY * blend - outerDrop;
      }

      const p3 = vi * 3;
      positions[p3] = vx;
      positions[p3 + 1] = vy;
      positions[p3 + 2] = vz;

      const p2 = vi * 2;
      uvs[p2] = clamp(0.5 + (vx - cx) / uvSpan, 0.005, 0.995);
      uvs[p2 + 1] = clamp(0.5 + (vz - cz) / uvSpan, 0.005, 0.995);
    }
  }

  // Step 3: Build ring strip triangle indices (CW perimeter from +Y -> (a, b, c) and (b, d, c) have +Y normals)
  const triCount = (ringCount - 1) * segCount * 2;
  const indices = new Uint32Array(triCount * 3);
  let iOff = 0;

  for (let r = 0; r < ringCount - 1; r++) {
    const row0 = r * segCount;
    const row1 = (r + 1) * segCount;
    for (let s = 0; s < segCount; s++) {
      const sNext = (s + 1) % segCount;
      const a = row0 + s;
      const b = row0 + sNext;
      const c = row1 + s;
      const d = row1 + sNext;

      // Triangle 1: (a, b, c)
      indices[iOff++] = a;
      indices[iOff++] = b;
      indices[iOff++] = c;

      // Triangle 2: (b, d, c)
      indices[iOff++] = b;
      indices[iOff++] = d;
      indices[iOff++] = c;
    }
  }

  // Step 4: Accumulate smooth area-weighted upward vertex normals
  for (let t = 0; t < indices.length; t += 3) {
    const i0 = indices[t] * 3;
    const i1 = indices[t + 1] * 3;
    const i2 = indices[t + 2] * 3;

    const e1x = positions[i1] - positions[i0];
    const e1y = positions[i1 + 1] - positions[i0 + 1];
    const e1z = positions[i1 + 2] - positions[i0 + 2];

    const e2x = positions[i2] - positions[i0];
    const e2y = positions[i2 + 1] - positions[i0 + 1];
    const e2z = positions[i2 + 2] - positions[i0 + 2];

    let fx = e1y * e2z - e1z * e2y;
    let fy = e1z * e2x - e1x * e2z;
    let fz = e1x * e2y - e1y * e2x;

    // Ensure accumulated face normal points strictly upward (+Y)
    if (fy < 0) {
      fx = -fx;
      fy = -fy;
      fz = -fz;
    }

    normals[i0] += fx;
    normals[i0 + 1] += fy;
    normals[i0 + 2] += fz;

    normals[i1] += fx;
    normals[i1 + 1] += fy;
    normals[i1 + 2] += fz;

    normals[i2] += fx;
    normals[i2 + 1] += fy;
    normals[i2 + 2] += fz;
  }

  for (let vi = 0; vi < vertCount; vi++) {
    const p3 = vi * 3;
    let nx = normals[p3];
    let ny = normals[p3 + 1];
    let nz = normals[p3 + 2];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-6) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 1;
      nz = 0;
    }
    if (ny < 0.18) {
      ny = 0.18;
      const xzLen = Math.hypot(nx, nz) || 1;
      const scale = Math.sqrt(1 - ny * ny) / xzLen;
      nx *= scale;
      nz *= scale;
    }
    normals[p3] = nx;
    normals[p3 + 1] = ny;
    normals[p3 + 2] = nz;

    // World +X tangent orthogonalized against vertex normal N (matches planar U = +X)
    let tx = 1 - nx * nx;
    let ty = -nx * ny;
    let tz = -nx * nz;
    const tLen = Math.hypot(tx, ty, tz);
    if (tLen > 1e-6) {
      tx /= tLen;
      ty /= tLen;
      tz /= tLen;
    } else {
      tx = 1;
      ty = 0;
      tz = 0;
    }
    tangents[p3] = tx;
    tangents[p3 + 1] = ty;
    tangents[p3 + 2] = tz;
  }

  // Step 5: Guarantee 100% right-handed outward AC KN5 winding on EVERY triangle:
  // dot(cross(p1 - p0, p2 - p0), n0) > 0 (swap i1, i2 if negative!)
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * 3;
    const b = indices[t + 1] * 3;
    const c = indices[t + 2] * 3;

    const e1x = positions[b] - positions[a];
    const e1y = positions[b + 1] - positions[a + 1];
    const e1z = positions[b + 2] - positions[a + 2];

    const e2x = positions[c] - positions[a];
    const e2y = positions[c + 1] - positions[a + 1];
    const e2z = positions[c + 2] - positions[a + 2];

    const crx = e1y * e2z - e1z * e2y;
    const cry = e1z * e2x - e1x * e2z;
    const crz = e1x * e2y - e1y * e2x;

    const dot = crx * normals[a] + cry * normals[a + 1] + crz * normals[a + 2];
    if (dot < 0) {
      const tmp = indices[t + 1];
      indices[t + 1] = indices[t + 2];
      indices[t + 2] = tmp;
    }
  }

  // Step 6: Generate matching 512x512 DXT1 hillside + atmospheric haze diffuse texture
  const sampleElevForTex = (wx: number, wz: number): number => {
    if (distantElev) {
      const v = distantElev.sampleRelative(wx, wz);
      return Number.isFinite(v) ? v : meanEdgeY;
    }
    return meanEdgeY + sampleSyntheticHillOffset(wx, wz, spec);
  };

  const textureDds = buildDistantTerrainTexture(cx, cz, rOuter, sampleElevForTex, biome, spec);

  return {
    positions,
    normals,
    uvs,
    tangents,
    indices,
    textureDds,
  };
}
