import { BoundingBox, LatLng } from '../../shared/types.js';

const EARTH_RADIUS = 6378137;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/**
 * Local tangent-plane projection centered at the area midpoint.
 * Assetto Corsa coordinate system:
 *   +X = East
 *   +Y = Up (elevation in meters)
 *   +Z = South (right-handed Y-up: East=+X, Up=+Y, South=+Z so North=-Z)
 *
 * Notice: with +X = East, +Y = Up, +Z = South:
 *   cross(+X, +Y) = +Z (right-handed!)
 *   Looking from above (+Y down toward -Y): East is right (+X), North is up (-Z), South is down (+Z).
 *   That matches map.png top-down image layout (u = X, v = Z) with zero mirroring!
 */
export class LocalProjection {
  readonly originLat: number;
  readonly originLon: number;
  readonly cosLat: number;
  readonly metersPerDegLat: number;
  readonly metersPerDegLon: number;

  constructor(originLat: number, originLon: number) {
    this.originLat = originLat;
    this.originLon = originLon;
    this.cosLat = Math.cos(originLat * DEG2RAD);
    this.metersPerDegLat = (Math.PI / 180) * EARTH_RADIUS;
    this.metersPerDegLon = this.metersPerDegLat * this.cosLat;
  }

  static fromBounds(bounds: BoundingBox): LocalProjection {
    return new LocalProjection(
      (bounds.south + bounds.north) * 0.5,
      (bounds.west + bounds.east) * 0.5
    );
  }

  toLocal(lat: number, lon: number): { x: number; z: number } {
    const x = (lon - this.originLon) * this.metersPerDegLon;
    const z = -(lat - this.originLat) * this.metersPerDegLat;
    return { x, z };
  }

  toLatLng(x: number, z: number): LatLng {
    const lon = this.originLon + x / this.metersPerDegLon;
    const lat = this.originLat - z / this.metersPerDegLat;
    return { lat, lon };
  }

  boundsToMeters(bounds: BoundingBox): { minX: number; maxX: number; minZ: number; maxZ: number; width: number; height: number } {
    const sw = this.toLocal(bounds.south, bounds.west);
    const ne = this.toLocal(bounds.north, bounds.east);
    const minX = Math.min(sw.x, ne.x);
    const maxX = Math.max(sw.x, ne.x);
    const minZ = Math.min(sw.z, ne.z);
    const maxZ = Math.max(sw.z, ne.z);
    return { minX, maxX, minZ, maxZ, width: maxX - minX, height: maxZ - minZ };
  }
}

export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = (b.lat - a.lat) * DEG2RAD;
  const dLon = (b.lon - a.lon) * DEG2RAD;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLon / 2);
  const h = s1 * s1 + Math.cos(a.lat * DEG2RAD) * Math.cos(b.lat * DEG2RAD) * s2 * s2;
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function latLonToTileFloat(lat: number, lon: number, zoom: number): { tx: number; ty: number } {
  const n = Math.pow(2, zoom);
  const tx = ((lon + 180) / 360) * n;
  const latRad = lat * DEG2RAD;
  const ty = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { tx, ty };
}

export function tileToLatLon(tx: number, ty: number, zoom: number): LatLng {
  const n = Math.pow(2, zoom);
  const lon = (tx / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n)));
  return { lat: latRad * RAD2DEG, lon };
}

export function pointInPolygon(x: number, z: number, poly: { x: number; z: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, zi = poly[i].z;
    const xj = poly[j].x, zj = poly[j].z;
    const intersect = (zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
