import fs from 'node:fs/promises';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { BoundingBox } from '../../shared/types.js';
import { LocalProjection, latLonToTileFloat } from '../generator/projection.js';
import { isInsideCzechia } from './elevation.js';
import { getAppPaths } from '../paths.js';

function getSatCacheDir(): string {
  return path.join(getAppPaths().cacheDir, 'sat');
}

export interface SatelliteTexture {
  width: number;
  height: number;
  rgba: Uint8Array;
  sourceLabel: string;
  /** Exact geographic bounds covered by this orthophoto (including any terrain padding). */
  bounds?: BoundingBox;
}

/**
 * Expands a geographic bounding box symmetrically by `padMeters` in East/West/North/South
 * using the exact LocalProjection tangent plane so orthophoto, terrain mask, and 1GRASS_TERRAIN UVs align 1:1.
 */
export function expandBoundsByMeters(bounds: BoundingBox, padMeters: number): BoundingBox {
  if (padMeters <= 0) return { ...bounds };
  const proj = LocalProjection.fromBounds(bounds);
  const bm = proj.boundsToMeters(bounds);
  const nw = proj.toLatLng(bm.minX - padMeters, bm.minZ - padMeters);
  const se = proj.toLatLng(bm.maxX + padMeters, bm.maxZ + padMeters);
  return {
    south: se.lat,
    west: nw.lon,
    north: nw.lat,
    east: se.lon,
  };
}

function fastHash(x: number, y: number): number {
  let n = Math.imul(x, 374761393) + Math.imul(y, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/**
 * Fetches ultra-sharp Czech ČÚZK Ortofoto ČR tiles when inside Czech Republic,
 * or Esri World Imagery globally — composites with bilinear interpolation into 2048x2048 RGBA.
 */
export async function fetchSatelliteTexture(
  bounds: BoundingBox,
  targetSize = 2048,
  onLog?: (msg: string) => void,
  padMeters = 0
): Promise<SatelliteTexture | null> {
  const cacheDir = getSatCacheDir();
  await fs.mkdir(cacheDir, { recursive: true });

  const fetchBounds = padMeters > 0 ? expandBoundsByMeters(bounds, padMeters) : bounds;
  const useCuzk = isInsideCzechia(fetchBounds);
  const providerPrefix = useCuzk ? 'cuzk' : 'esri';
  const sourceLabel = useCuzk ? 'ČÚZK Ortofoto ČR (HD)' : 'Esri World Imagery';

  let zoom = useCuzk ? 18 : 17;
  let tl = latLonToTileFloat(fetchBounds.north, fetchBounds.west, zoom);
  let br = latLonToTileFloat(fetchBounds.south, fetchBounds.east, zoom);
  while (
    zoom > 12 &&
    (Math.floor(br.tx) - Math.floor(tl.tx) + 1) * (Math.floor(br.ty) - Math.floor(tl.ty) + 1) > 64
  ) {
    zoom--;
    tl = latLonToTileFloat(fetchBounds.north, fetchBounds.west, zoom);
    br = latLonToTileFloat(fetchBounds.south, fetchBounds.east, zoom);
  }

  const minTx = Math.floor(tl.tx);
  const maxTx = Math.floor(br.tx);
  const minTy = Math.floor(tl.ty);
  const maxTy = Math.floor(br.ty);
  const cols = maxTx - minTx + 1;
  const rows = maxTy - minTy + 1;

  onLog?.(`Stahuji letecké ortofoto ${sourceLabel} (zoom ${zoom}, ${cols * rows} dlaždic)...`);

  const tileImages = new Map<string, { width: number; height: number; data: Uint8Array }>();

  const loadTile = async (tx: number, ty: number) => {
    const key = `${providerPrefix}_${zoom}_${tx}_${ty}`;
    const cachePath = path.join(cacheDir, `${key}.jpg`);
    let buf: Buffer | null = null;
    try {
      buf = await fs.readFile(cachePath);
    } catch {
      const urls = useCuzk
        ? [
            `https://ags.cuzk.gov.cz/arcgis1/rest/services/ORTOFOTO_WM/MapServer/tile/${zoom}/${ty}/${tx}`,
            `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${ty}/${tx}`,
          ]
        : [
            `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${ty}/${tx}`,
          ];

      for (const url of urls) {
        try {
          const res = await fetch(url);
          if (res.ok) {
            buf = Buffer.from(await res.arrayBuffer());
            if (buf.length > 500) {
              await fs.writeFile(cachePath, buf).catch(() => {});
              break;
            }
          }
        } catch {
          // try fallback URL
        }
      }
    }
    if (!buf) return;
    try {
      const decoded = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true });
      tileImages.set(key, { width: decoded.width, height: decoded.height, data: decoded.data });
    } catch {
      // ignore corrupted tile
    }
  };

  const coords: Array<[number, number]> = [];
  for (let tx = minTx; tx <= maxTx; tx++) {
    for (let ty = minTy; ty <= maxTy; ty++) {
      coords.push([tx, ty]);
    }
  }
  for (let i = 0; i < coords.length; i += 8) {
    await Promise.all(coords.slice(i, i + 8).map(([tx, ty]) => loadTile(tx, ty)));
  }

  if (tileImages.size === 0) {
    onLog?.('Letecké podklady nedostupné, použiji CC0 fototexturu terénu.');
    return null;
  }

  const sampleTileRGB = (tx: number, ty: number, fx: number, fy: number): [number, number, number] => {
    const tile = tileImages.get(`${providerPrefix}_${zoom}_${tx}_${ty}`);
    if (!tile) return [76, 102, 58];
    const x0 = Math.max(0, Math.min(255, Math.floor(fx)));
    const y0 = Math.max(0, Math.min(255, Math.floor(fy)));
    const x1 = Math.min(255, x0 + 1);
    const y1 = Math.min(255, y0 + 1);
    const dx = fx - x0;
    const dy = fy - y0;

    const i00 = (y0 * tile.width + x0) * 4;
    const i10 = (y0 * tile.width + x1) * 4;
    const i01 = (y1 * tile.width + x0) * 4;
    const i11 = (y1 * tile.width + x1) * 4;

    const w00 = (1 - dx) * (1 - dy);
    const w10 = dx * (1 - dy);
    const w01 = (1 - dx) * dy;
    const w11 = dx * dy;

    return [
      tile.data[i00] * w00 + tile.data[i10] * w10 + tile.data[i01] * w01 + tile.data[i11] * w11,
      tile.data[i00 + 1] * w00 + tile.data[i10 + 1] * w10 + tile.data[i01 + 1] * w01 + tile.data[i11 + 1] * w11,
      tile.data[i00 + 2] * w00 + tile.data[i10 + 2] * w10 + tile.data[i01 + 2] * w01 + tile.data[i11 + 2] * w11,
    ];
  };

  const out = new Uint8Array(targetSize * targetSize * 4);
  const spanTx = br.tx - tl.tx;
  const spanTy = br.ty - tl.ty;

  for (let y = 0; y < targetSize; y++) {
    const v = y / (targetSize - 1);
    const curTy = tl.ty + v * spanTy;
    const tileY = Math.floor(curTy);
    const fy = (curTy - tileY) * 255;

    for (let x = 0; x < targetSize; x++) {
      const u = x / (targetSize - 1);
      const curTx = tl.tx + u * spanTx;
      const tileX = Math.floor(curTx);
      const fx = (curTx - tileX) * 255;

      const [r0, g0, b0] = sampleTileRGB(tileX, tileY, fx, fy);
      const grain = (fastHash(x, y) - 0.5) * 10;
      const dstIdx = (y * targetSize + x) * 4;
      out[dstIdx] = clampByte(r0 * 0.96 + grain);
      out[dstIdx + 1] = clampByte(g0 * 1.0 + grain);
      out[dstIdx + 2] = clampByte(b0 * 0.94 + grain * 0.7);
      out[dstIdx + 3] = 255;
    }
  }

  onLog?.(`HD ortofoto terénu (${targetSize}×${targetSize}, ${sourceLabel}) připraveno.`);
  return { width: targetSize, height: targetSize, rgba: out, sourceLabel, bounds: fetchBounds };
}
