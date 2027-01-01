import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { PNG } from 'pngjs';
import { BoundingBox } from '../../shared/types.js';
import { latLonToTileFloat } from '../generator/projection.js';
import { getAppPaths } from '../paths.js';

function getDemCacheDir(): string {
  return path.join(getAppPaths().cacheDir, 'dem');
}

interface DecodedDemTile {
  width: number;
  height: number;
  elevations: Float32Array;
}

interface LidarGrid {
  west: number;
  north: number;
  scaleX: number;
  scaleY: number;
  width: number;
  height: number;
  data: Float32Array;
}

export function isInsideCzechia(b: BoundingBox): boolean {
  return b.south >= 48.50 && b.north <= 51.08 && b.west >= 12.05 && b.east <= 18.90;
}

interface ParsedGeoTiff {
  width: number;
  height: number;
  data: Float32Array;
  west?: number;
  north?: number;
  scaleX?: number;
  scaleY?: number;
}

/**
 * Pure TypeScript reader for uncompressed 32-bit float GeoTIFF (both tiled and stripped)
 * INCLUDING GeoTIFF ModelPixelScaleTag (33550) & ModelTiepointTag (33922) for exact georeferencing!
 */
function parseUncompressedFloat32Tiff(buf: Buffer): ParsedGeoTiff | null {
  if (buf.length < 16) return null;
  const le = buf[0] === 0x49 && buf[1] === 0x49; // "II"
  if (!le || buf.readUInt16LE(2) !== 42) return null;

  const ifdOff = buf.readUInt32LE(4);
  if (ifdOff + 2 > buf.length) return null;
  const numEntries = buf.readUInt16LE(ifdOff);

  let width = 0;
  let height = 0;
  let bitsPerSample = 0;
  let compression = 1;
  let sampleFormat = 1;
  let tileWidth = 0;
  let tileLength = 0;
  let tileOffsets: number[] = [];
  let stripOffsets: number[] = [];
  let rowsPerStrip = 0;
  let pixelScale: number[] | null = null;
  let tiepoint: number[] | null = null;

  const readValArray = (type: number, count: number, valOff: number): number[] => {
    const elemSize = type === 3 ? 2 : type === 12 ? 8 : 4;
    const totalBytes = count * elemSize;
    const start = totalBytes <= 4 ? valOff : buf.readUInt32LE(valOff);
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      if (type === 3) out.push(buf.readUInt16LE(start + i * 2));
      else if (type === 12) out.push(buf.readDoubleLE(start + i * 8));
      else out.push(buf.readUInt32LE(start + i * 4));
    }
    return out;
  };

  for (let i = 0; i < numEntries; i++) {
    const o = ifdOff + 2 + i * 12;
    if (o + 12 > buf.length) break;
    const tag = buf.readUInt16LE(o);
    const type = buf.readUInt16LE(o + 2);
    const count = buf.readUInt32LE(o + 4);
    const valOff = o + 8;
    const val = type === 3 && count === 1 ? buf.readUInt16LE(valOff) : buf.readUInt32LE(valOff);

    if (tag === 256) width = val;
    else if (tag === 257) height = val;
    else if (tag === 258) bitsPerSample = val;
    else if (tag === 259) compression = val;
    else if (tag === 273) stripOffsets = readValArray(type, count, valOff);
    else if (tag === 278) rowsPerStrip = val;
    else if (tag === 322) tileWidth = val;
    else if (tag === 323) tileLength = val;
    else if (tag === 324) tileOffsets = readValArray(type, count, valOff);
    else if (tag === 339) sampleFormat = val;
    else if (tag === 33550 && count >= 2) pixelScale = readValArray(type, count, valOff);
    else if (tag === 33922 && count >= 6) tiepoint = readValArray(type, count, valOff);
  }

  if (width <= 0 || height <= 0 || bitsPerSample !== 32 || compression !== 1 || sampleFormat !== 3) {
    return null;
  }

  const out = new Float32Array(width * height);

  if (tileWidth > 0 && tileLength > 0 && tileOffsets.length > 0) {
    const tilesAcross = Math.ceil(width / tileWidth);
    const tilesDown = Math.ceil(height / tileLength);
    let tIdx = 0;
    for (let ty = 0; ty < tilesDown; ty++) {
      for (let tx = 0; tx < tilesAcross; tx++) {
        const baseOff = tileOffsets[tIdx++];
        if (baseOff === undefined) continue;
        for (let py = 0; py < tileLength; py++) {
          const gy = ty * tileLength + py;
          if (gy >= height) break;
          for (let px = 0; px < tileWidth; px++) {
            const gx = tx * tileWidth + px;
            if (gx >= width) break;
            const fOff = baseOff + (py * tileWidth + px) * 4;
            if (fOff + 4 <= buf.length) {
              out[gy * width + gx] = buf.readFloatLE(fOff);
            }
          }
        }
      }
    }
  } else if (stripOffsets.length > 0) {
    const rps = rowsPerStrip || height;
    for (let s = 0; s < stripOffsets.length; s++) {
      const baseOff = stripOffsets[s];
      const startRow = s * rps;
      const endRow = Math.min(height, startRow + rps);
      for (let y = startRow; y < endRow; y++) {
        for (let x = 0; x < width; x++) {
          const fOff = baseOff + ((y - startRow) * width + x) * 4;
          if (fOff + 4 <= buf.length) {
            out[y * width + x] = buf.readFloatLE(fOff);
          }
        }
      }
    }
  } else {
    return null;
  }

  let west: number | undefined;
  let north: number | undefined;
  let scaleX: number | undefined;
  let scaleY: number | undefined;
  if (pixelScale && tiepoint && pixelScale[0] > 0 && pixelScale[1] > 0) {
    scaleX = pixelScale[0];
    scaleY = pixelScale[1];
    west = tiepoint[3] - tiepoint[0] * scaleX;
    north = tiepoint[4] + tiepoint[1] * scaleY;
  }

  return { width, height, data: out, west, north, scaleX, scaleY };
}

/**
 * Dual-source elevation provider:
 *   1) Inside Czech Republic: ČÚZK DMR 5G 2-meter laser LiDAR (ImageServer F32 GeoTIFF with exact GeoKeys!)
 *   2) Global fallback: AWS Mapzen Terrarium elevation tiles (100% free, no API key)
 */
export class ElevationProvider {
  private readonly zoom: number;
  private readonly tiles = new Map<string, DecodedDemTile>();
  private readonly minTx: number;
  private readonly maxTx: number;
  private readonly minTy: number;
  private readonly maxTy: number;
  private lidarGrid: LidarGrid | null = null;
  private baseElevation = 0;
  sourceLabel = 'AWS Terrarium DEM';

  private constructor(zoom: number, minTx: number, maxTx: number, minTy: number, maxTy: number) {
    this.zoom = zoom;
    this.minTx = minTx;
    this.maxTx = maxTx;
    this.minTy = minTy;
    this.maxTy = maxTy;
  }

  static async loadForBounds(
    bounds: BoundingBox,
    onLog?: (msg: string) => void
  ): Promise<ElevationProvider> {
    await fs.mkdir(getDemCacheDir(), { recursive: true });

    if (isInsideCzechia(bounds)) {
      const lidar = await ElevationProvider.tryLoadCuzkDmr5g(bounds, onLog);
      if (lidar) {
        const provider = new ElevationProvider(13, 0, 0, 0, 0);
        provider.lidarGrid = lidar;
        provider.sourceLabel = 'ČÚZK DMR 5G (2m Laser LiDAR)';
        const centerLat = (bounds.south + bounds.north) * 0.5;
        const centerLon = (bounds.west + bounds.east) * 0.5;
        provider.baseElevation = provider.sampleRaw(centerLat, centerLon);
        onLog?.(
          `ČÚZK DMR 5G 2m LiDAR načten (${lidar.width}×${lidar.height}, přesná georeference, ref. výška: ${provider.baseElevation.toFixed(1)} m n. m.).`
        );
        return provider;
      }
    }

    // Pad DEM tile bounds by ~260m so the 200m terrain safety margin has real elevation tiles!
    const demPadLat = 0.0025;
    const demPadLon = 0.0038;
    const paddedBounds: BoundingBox = {
      south: bounds.south - demPadLat,
      north: bounds.north + demPadLat,
      west: bounds.west - demPadLon,
      east: bounds.east + demPadLon,
    };

    let zoom = 13;
    let tl = latLonToTileFloat(paddedBounds.north, paddedBounds.west, zoom);
    let br = latLonToTileFloat(paddedBounds.south, paddedBounds.east, zoom);
    const countX = Math.floor(br.tx) - Math.floor(tl.tx) + 1;
    const countY = Math.floor(br.ty) - Math.floor(tl.ty) + 1;

    if (countX * countY > 20) {
      zoom = 12;
      tl = latLonToTileFloat(paddedBounds.north, paddedBounds.west, zoom);
      br = latLonToTileFloat(paddedBounds.south, paddedBounds.east, zoom);
    }

    const minTx = Math.floor(tl.tx);
    const maxTx = Math.floor(br.tx);
    const minTy = Math.floor(tl.ty);
    const maxTy = Math.floor(br.ty);

    const provider = new ElevationProvider(zoom, minTx, maxTx, minTy, maxTy);
    const totalTiles = (maxTx - minTx + 1) * (maxTy - minTy + 1);
    onLog?.(`Stahuji výškopisné DEM dlaždice (zoom ${zoom}, ${totalTiles} ks vč. 200m přesahu)...`);

    const tasks: Array<Promise<void>> = [];
    for (let tx = minTx; tx <= maxTx; tx++) {
      for (let ty = minTy; ty <= maxTy; ty++) {
        tasks.push(provider.loadTile(tx, ty));
      }
    }
    await Promise.all(tasks);
    const interpolatedTiles = provider.fillMissingTiles();
    if (interpolatedTiles > 0) {
      onLog?.(`Interpolováno ${interpolatedTiles} chybějících DEM dlaždic ze sousedních výšek (bez výškových děr).`);
    }

    const centerLat = (bounds.south + bounds.north) * 0.5;
    const centerLon = (bounds.west + bounds.east) * 0.5;
    provider.baseElevation = provider.sampleRaw(centerLat, centerLon);
    onLog?.(`Výškopis načten (referenční nadmořská výška: ${provider.baseElevation.toFixed(1)} m n. m.).`);
    return provider;
  }

  private static async tryLoadCuzkDmr5g(
    bounds: BoundingBox,
    onLog?: (msg: string) => void
  ): Promise<LidarGrid | null> {
    // Ensure at least ~240m padding around bounds so the 200m terrain margin is 100% covered by real DMR 5G LiDAR!
    const padLat = Math.max(0.0024, (bounds.north - bounds.south) * 0.12 + 0.0006);
    const padLon = Math.max(0.0036, (bounds.east - bounds.west) * 0.12 + 0.0009);
    const padded: BoundingBox = {
      south: bounds.south - padLat,
      north: bounds.north + padLat,
      west: bounds.west - padLon,
      east: bounds.east + padLon,
    };

    // Compute pixel dimensions matching the real metric aspect ratio (up to 768px on long axis!)
    const midLatRad = (((padded.south + padded.north) * 0.5) * Math.PI) / 180;
    const widthM = (padded.east - padded.west) * 111320 * Math.cos(midLatRad);
    const heightM = (padded.north - padded.south) * 111320;
    const maxDim = 768;
    let gridW: number;
    let gridH: number;
    if (widthM >= heightM) {
      gridW = maxDim;
      gridH = Math.max(128, Math.round((heightM / (widthM || 1)) * maxDim));
    } else {
      gridH = maxDim;
      gridW = Math.max(128, Math.round((widthM / (heightM || 1)) * maxDim));
    }

    const key = crypto
      .createHash('sha1')
      .update(`dmr5g_v2|${padded.south.toFixed(5)},${padded.west.toFixed(5)},${padded.north.toFixed(5)},${padded.east.toFixed(5)}|${gridW}x${gridH}`)
      .digest('hex');
    const cacheFile = path.join(getDemCacheDir(), `cuzk_v2_${key}.tif`);

    let buf: Buffer | null = null;
    try {
      buf = await fs.readFile(cacheFile);
      onLog?.('Načten kešovaný český 2m laserový výškopis ČÚZK DMR 5G.');
    } catch {
      onLog?.(`Stahuji český laserový výškopis ČÚZK DMR 5G (${gridW}×${gridH}, přesnost ~2 m)...`);
      const bboxParam = `${padded.west.toFixed(6)},${padded.south.toFixed(6)},${padded.east.toFixed(6)},${padded.north.toFixed(6)}`;
      const url =
        `https://ags.cuzk.gov.cz/arcgis2/rest/services/dmr5g/ImageServer/exportImage` +
        `?bbox=${bboxParam}&bboxSR=4326&imageSR=4326&size=${gridW},${gridH}` +
        `&adjustAspectRatio=false&format=tiff&pixelType=F32&interpolation=RSP_BilinearInterpolation&f=image`;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (res.ok) {
          buf = Buffer.from(await res.arrayBuffer());
          await fs.writeFile(cacheFile, buf).catch(() => {});
        }
      } catch (err) {
        onLog?.(`ČÚZK DMR 5G nedostupný (${(err as Error).message}), přepínám na AWS DEM.`);
      }
    }

    if (!buf) return null;
    const parsed = parseUncompressedFloat32Tiff(buf);
    if (!parsed) return null;

    // Validate sane Czech elevation values (9m..1700m)
    let validSum = 0;
    let validCount = 0;
    for (let i = 0; i < parsed.data.length; i++) {
      const v = parsed.data[i];
      if (Number.isFinite(v) && v > 5 && v < 2500) {
        validSum += v;
        validCount++;
      }
    }
    if (validCount < parsed.data.length * 0.5) return null;
    const meanElev = validSum / validCount;
    // Smooth iterative neighbor hole-filling for any NaN / out-of-range LiDAR pixels (no flat cliff artifacts!)
    const validMask = new Uint8Array(parsed.data.length);
    for (let i = 0; i < parsed.data.length; i++) {
      const v = parsed.data[i];
      if (Number.isFinite(v) && v > 5 && v < 2500) validMask[i] = 1;
    }
    if (validCount < parsed.data.length) {
      const w = parsed.width, h = parsed.height;
      const nextMask = new Uint8Array(validMask);
      for (let pass = 0; pass < 16; pass++) {
        let filledAny = false;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const idx = y * w + x;
            if (validMask[idx]) continue;
            let s = 0, c = 0;
            if (x > 0 && validMask[idx - 1]) { s += parsed.data[idx - 1]; c++; }
            if (x + 1 < w && validMask[idx + 1]) { s += parsed.data[idx + 1]; c++; }
            if (y > 0 && validMask[idx - w]) { s += parsed.data[idx - w]; c++; }
            if (y + 1 < h && validMask[idx + w]) { s += parsed.data[idx + w]; c++; }
            if (c > 0) {
              parsed.data[idx] = s / c;
              nextMask[idx] = 1;
              filledAny = true;
            }
          }
        }
        validMask.set(nextMask);
        if (!filledAny) break;
      }
      for (let i = 0; i < parsed.data.length; i++) {
        if (!validMask[i]) parsed.data[i] = meanElev;
      }
    }

    // ALWAYS trust the GeoTIFF's own embedded ModelTiepointTag & ModelPixelScaleTag!
    const west = parsed.west ?? padded.west;
    const north = parsed.north ?? padded.north;
    const scaleX = parsed.scaleX ?? (padded.east - padded.west) / parsed.width;
    const scaleY = parsed.scaleY ?? (padded.north - padded.south) / parsed.height;

    return {
      west,
      north,
      scaleX,
      scaleY,
      width: parsed.width,
      height: parsed.height,
      data: parsed.data,
    };
  }

  private async loadTile(tx: number, ty: number): Promise<void> {
    const key = `${this.zoom}_${tx}_${ty}`;
    const cachePath = path.join(getDemCacheDir(), `${key}.png`);
    let buf: Buffer | null = null;

    try {
      buf = await fs.readFile(cachePath);
    } catch {
      const url = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${this.zoom}/${tx}/${ty}.png`;
      for (let attempt = 0; attempt < 2 && !buf; attempt++) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15_000);
          const res = await fetch(url, { signal: controller.signal });
          clearTimeout(timer);
          if (res.ok) {
            buf = Buffer.from(await res.arrayBuffer());
            await fs.writeFile(cachePath, buf).catch(() => {});
          }
        } catch {
          // retry once on transient failure
        }
      }
    }

    if (!buf) {
      // Leave missing so fillMissingTiles() interpolates smoothly from neighboring tiles (never 0m sea-level cliff!)
      return;
    }

    try {
      const png = PNG.sync.read(buf);
      const { width, height, data } = png;
      const elevations = new Float32Array(width * height);
      for (let i = 0; i < width * height; i++) {
        elevations[i] = data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768;
      }
      this.tiles.set(key, { width, height, elevations });
    } catch {
      // Leave missing for neighbor interpolation
    }
  }

  /**
   * Fills any DEM tile that failed to download by interpolating from nearest loaded neighbor tile edges
   * (prevents massive sea-level cliffs/holes in terrain!).
   */
  private fillMissingTiles(): number {
    let filledCount = 0;
    const missing: Array<{ tx: number; ty: number }> = [];
    for (let tx = this.minTx; tx <= this.maxTx; tx++) {
      for (let ty = this.minTy; ty <= this.maxTy; ty++) {
        if (!this.tiles.has(`${this.zoom}_${tx}_${ty}`)) missing.push({ tx, ty });
      }
    }
    if (missing.length === 0) return 0;

    // Fallback global mean from loaded tiles
    let globalSum = 0, globalCnt = 0;
    for (const tile of this.tiles.values()) {
      for (let i = 0; i < tile.elevations.length; i += 64) {
        globalSum += tile.elevations[i];
        globalCnt++;
      }
    }
    const fallbackVal = globalCnt > 0 ? globalSum / globalCnt : 0;

    for (const { tx, ty } of missing) {
      const left = this.tiles.get(`${this.zoom}_${tx - 1}_${ty}`);
      const right = this.tiles.get(`${this.zoom}_${tx + 1}_${ty}`);
      const up = this.tiles.get(`${this.zoom}_${tx}_${ty - 1}`);
      const down = this.tiles.get(`${this.zoom}_${tx}_${ty + 1}`);
      const w = 256, h = 256;
      const elevations = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        const fy = y / (h - 1);
        for (let x = 0; x < w; x++) {
          const fx = x / (w - 1);
          let sum = 0, wSum = 0;
          if (left) { const wt = 1 - fx + 0.05; sum += left.elevations[y * left.width + (left.width - 1)] * wt; wSum += wt; }
          if (right) { const wt = fx + 0.05; sum += right.elevations[y * right.width] * wt; wSum += wt; }
          if (up) { const wt = 1 - fy + 0.05; sum += up.elevations[(up.height - 1) * up.width + x] * wt; wSum += wt; }
          if (down) { const wt = fy + 0.05; sum += down.elevations[x] * wt; wSum += wt; }
          elevations[y * w + x] = wSum > 0 ? sum / wSum : fallbackVal;
        }
      }
      this.tiles.set(`${this.zoom}_${tx}_${ty}`, { width: w, height: h, elevations });
      filledCount++;
    }
    return filledCount;
  }

  private sampleTilePixel(tx: number, ty: number, px: number, py: number): number {
    const clampedTx = Math.max(this.minTx, Math.min(this.maxTx, tx));
    const clampedTy = Math.max(this.minTy, Math.min(this.maxTy, ty));
    const tile = this.tiles.get(`${this.zoom}_${clampedTx}_${clampedTy}`);
    if (!tile) return 0;

    let gx = px, gy = py, targetTx = clampedTx, targetTy = clampedTy;
    if (gx >= tile.width) { gx -= tile.width; targetTx = Math.min(this.maxTx, clampedTx + 1); }
    else if (gx < 0) { gx += tile.width; targetTx = Math.max(this.minTx, clampedTx - 1); }
    if (gy >= tile.height) { gy -= tile.height; targetTy = Math.min(this.maxTy, clampedTy + 1); }
    else if (gy < 0) { gy += tile.height; targetTy = Math.max(this.minTy, clampedTy - 1); }

    const t2 = this.tiles.get(`${this.zoom}_${targetTx}_${targetTy}`) ?? tile;
    const cx = Math.max(0, Math.min(t2.width - 1, gx));
    const cy = Math.max(0, Math.min(t2.height - 1, gy));
    return t2.elevations[cy * t2.width + cx];
  }

  sampleRaw(lat: number, lon: number): number {
    if (this.lidarGrid) {
      const g = this.lidarGrid;
      // GeoTIFF PixelIsArea: pixel (0,0) center is at (west + 0.5*scaleX, north - 0.5*scaleY)
      const fx = Math.max(0, Math.min(g.width - 1.0001, (lon - g.west) / g.scaleX - 0.5));
      const fy = Math.max(0, Math.min(g.height - 1.0001, (g.north - lat) / g.scaleY - 0.5));
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const dx = fx - x0;
      const dy = fy - y0;
      const v00 = g.data[y0 * g.width + x0];
      const v10 = g.data[y0 * g.width + x0 + 1];
      const v01 = g.data[(y0 + 1) * g.width + x0];
      const v11 = g.data[(y0 + 1) * g.width + x0 + 1];
      return (v00 * (1 - dx) + v10 * dx) * (1 - dy) + (v01 * (1 - dx) + v11 * dx) * dy;
    }

    const { tx, ty } = latLonToTileFloat(lat, lon, this.zoom);
    const tileX = Math.floor(tx);
    const tileY = Math.floor(ty);
    const fx = (tx - tileX) * 256;
    const fy = (ty - tileY) * 256;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const dx = fx - x0;
    const dy = fy - y0;

    const v00 = this.sampleTilePixel(tileX, tileY, x0, y0);
    const v10 = this.sampleTilePixel(tileX, tileY, x0 + 1, y0);
    const v01 = this.sampleTilePixel(tileX, tileY, x0, y0 + 1);
    const v11 = this.sampleTilePixel(tileX, tileY, x0 + 1, y0 + 1);

    return (v00 * (1 - dx) + v10 * dx) * (1 - dy) + (v01 * (1 - dx) + v11 * dx) * dy;
  }

  sampleRelative(lat: number, lon: number, exaggeration = 1.0): number {
    return (this.sampleRaw(lat, lon) - this.baseElevation) * exaggeration;
  }

  getBaseElevation(): number {
    return this.baseElevation;
  }
}
