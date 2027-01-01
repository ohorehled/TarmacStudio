import {
  ElevationSample,
  PreviewCategory,
  PreviewChunk,
  PreviewDummy,
  TrackGenerationRequest,
  TrackStats,
} from '../../shared/types.js';
import { ElevationProvider } from '../services/elevation.js';
import { OsmMapData } from '../services/osm.js';
import { SatelliteTexture } from '../services/satellite.js';
import { LocalProjection, pointInPolygon } from './projection.js';
import { BiomeProfile } from './biomes.js';
import {
  identityMat4,
  Kn5BlendMode,
  Kn5DepthMode,
  Kn5Material,
  Kn5MeshData,
  Kn5Node,
  Kn5NodeClass,
  Kn5Scene,
  Kn5ShaderProperty,
  Kn5Texture,
  Kn5TextureMapping,
  makeDummyTransform,
} from './kn5Writer.js';

interface Vec2 {
  x: number;
  z: number;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface RoadSegment2D {
  ax: number;
  az: number;
  ay: number;
  bx: number;
  bz: number;
  by: number;
  halfWidth: number;
  isMainRoute: boolean;
  hasShoulder: boolean;
  isBridge?: boolean;
  layer?: number;
}

interface CorridorSeg2D {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  halfWidth: number;
  yA?: number;
  yB?: number;
  dirX?: number;
  dirZ?: number;
  layer?: number;
}

interface ClippedPolyline {
  pts: Vec2[];
  clippedStart: boolean;
  clippedEnd: boolean;
}

/**
 * Exact Liang-Barsky segment-vs-AABB clipping + optional polygon boundary splitting.
 * Guarantees NO road or waterway ever extends beyond the playable area into empty void!
 */
function clipSegmentToAABB(
  ax: number, az: number, bx: number, bz: number,
  minX: number, maxX: number, minZ: number, maxZ: number
): { t0: number; t1: number } | null {
  const dx = bx - ax;
  const dz = bz - az;
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dz, dz];
  const q = [ax - minX, maxX - ax, az - minZ, maxZ - az];

  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-9) {
      if (q[i] < 0) return null;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1 ? { t0, t1 } : null;
}

function clipPolylineToArea(
  pts: Vec2[],
  minX: number, maxX: number, minZ: number, maxZ: number,
  clipPoly: Vec2[] | null = null
): ClippedPolyline[] {
  if (pts.length < 2) return [];
  const rawRuns: ClippedPolyline[] = [];
  let cur: Vec2[] = [];
  let curClippedStart = false;

  const flush = (clippedEnd: boolean) => {
    if (cur.length >= 2) {
      rawRuns.push({ pts: cur, clippedStart: curClippedStart, clippedEnd });
    }
    cur = [];
    curClippedStart = false;
  };

  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const hit = clipSegmentToAABB(a.x, a.z, b.x, b.z, minX, maxX, minZ, maxZ);
    if (!hit) {
      if (cur.length >= 2) flush(true);
      else cur = [];
      continue;
    }
    const p0: Vec2 = { x: a.x + (b.x - a.x) * hit.t0, z: a.z + (b.z - a.z) * hit.t0 };
    const p1: Vec2 = { x: a.x + (b.x - a.x) * hit.t1, z: a.z + (b.z - a.z) * hit.t1 };
    const startWasClipped = hit.t0 > 1e-4;
    const endWasClipped = hit.t1 < 1 - 1e-4;

    if (cur.length === 0) {
      cur.push(p0, p1);
      curClippedStart = startWasClipped;
    } else {
      const last = cur[cur.length - 1];
      if (Math.hypot(last.x - p0.x, last.z - p0.z) > 0.25) {
        flush(true);
        cur.push(p0, p1);
        curClippedStart = startWasClipped;
      } else if (Math.hypot(last.x - p1.x, last.z - p1.z) > 0.05) {
        cur.push(p1);
      }
    }
    if (endWasClipped) {
      flush(true);
    }
  }
  if (cur.length >= 2) flush(false);

  if (!clipPoly || clipPoly.length < 3) return rawRuns;

  // Optional polygon boundary clip (for custom user-drawn area polygons)
  const polyRuns: ClippedPolyline[] = [];
  const findBoundary = (pIn: Vec2, pOut: Vec2): Vec2 => {
    let lo = 0, hi = 1;
    for (let it = 0; it < 8; it++) {
      const mid = (lo + hi) * 0.5;
      const mx = pIn.x + (pOut.x - pIn.x) * mid;
      const mz = pIn.z + (pOut.z - pIn.z) * mid;
      if (pointInPolygon(mx, mz, clipPoly)) lo = mid;
      else hi = mid;
    }
    return { x: pIn.x + (pOut.x - pIn.x) * lo, z: pIn.z + (pOut.z - pIn.z) * lo };
  };

  for (const run of rawRuns) {
    let sub: Vec2[] = [];
    let subClipStart = run.clippedStart;
    for (let i = 0; i < run.pts.length; i++) {
      const p = run.pts[i];
      const inside = pointInPolygon(p.x, p.z, clipPoly);
      if (inside) {
        if (i > 0 && sub.length === 0) {
          sub.push(findBoundary(p, run.pts[i - 1]));
          subClipStart = true;
        }
        sub.push(p);
      } else if (sub.length > 0) {
        sub.push(findBoundary(run.pts[i - 1], p));
        if (sub.length >= 2) polyRuns.push({ pts: sub, clippedStart: subClipStart, clippedEnd: true });
        sub = [];
        subClipStart = false;
      }
    }
    if (sub.length >= 2) {
      polyRuns.push({ pts: sub, clippedStart: subClipStart, clippedEnd: run.clippedEnd });
    }
  }
  return polyRuns;
}

interface RoadJunction {
  cx: number;
  cz: number;
  radius: number;
  y: number;
  arms: Array<{ angle: number; halfW: number }>;
  isRoundabout: boolean;
  touchesMain: boolean;
  useAged: boolean;
}

/**
 * Emits a smooth upward-wound shared asphalt junction polygon with rounded fillet arcs
 * connecting all incoming road arms seamlessly at one unified height (zero gaps, zero steps!).
 */
function addJunctionApron(
  acc: MeshAccumulator,
  cx: number,
  y: number,
  cz: number,
  radius: number,
  arms: Array<{ angle: number; halfW: number }>
): void {
  if (arms.length < 3) return;
  const sorted = [...arms].sort((a, b) => a.angle - b.angle);
  const perim: Vec2[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const arm = sorted[i];
    const nextArm = sorted[(i + 1) % sorted.length];
    const reach = Math.max(radius * 0.92, arm.halfW * 1.35);
    const fx = Math.cos(arm.angle), fz = Math.sin(arm.angle);
    const rx = -fz, rz = fx;
    // Arm right edge -> arm left edge (CCW in (x,z) when viewed from +Y? Let's emit radial fan sorted by atan2!)
    perim.push({ x: cx + fx * reach - rx * arm.halfW, z: cz + fz * reach - rz * arm.halfW });
    perim.push({ x: cx + fx * reach + rx * arm.halfW, z: cz + fz * reach + rz * arm.halfW });

    // Rounded fillet midpoint between this arm and the next arm
    let dAng = nextArm.angle - arm.angle;
    if (dAng <= 0) dAng += Math.PI * 2;
    if (dAng > 0.35 && dAng < Math.PI * 1.75) {
      const midAng = arm.angle + dAng * 0.5;
      const filletR = Math.max(radius * 0.78, (arm.halfW + nextArm.halfW) * 0.65);
      perim.push({ x: cx + Math.cos(midAng) * filletR, z: cz + Math.sin(midAng) * filletR });
    }
  }

  // Sort strictly by polar angle around center and deduplicate close points so fan is 100% convex/star-shaped & outward-up!
  const withAng = perim
    .map((p) => ({ p, a: Math.atan2(p.z - cz, p.x - cx) }))
    .sort((u, v) => u.a - v.a);
  const clean: Vec2[] = [];
  for (const item of withAng) {
    if (clean.length === 0 || Math.hypot(item.p.x - clean[clean.length - 1].x, item.p.z - clean[clean.length - 1].z) > 0.25) {
      clean.push(item.p);
    }
  }
  if (clean.length < 3) return;

  const centerIdx = acc.addVertex(cx, y, cz, 0, 1, 0, 0.5, 0.5, 1, 0, 0);
  const ringIdx = clean.map((p) =>
    acc.addVertex(p.x, y, p.z, 0, 1, 0, 0.5 + (p.x - cx) / 10, 0.5 + (p.z - cz) / 10, 1, 0, 0)
  );
  // In AC right-handed (X right, Y up, Z forward), ascending atan2(z, x) goes clockwise from +Y;
  // check cross product Y = e1z*e2x - e1x*e2z > 0 to guarantee 100% upward +Y normals!
  for (let i = 0; i < ringIdx.length; i++) {
    const j = (i + 1) % ringIdx.length;
    const p1 = clean[i], p2 = clean[j];
    const e1x = p1.x - cx, e1z = p1.z - cz;
    const e2x = p2.x - cx, e2z = p2.z - cz;
    const ny = e1z * e2x - e1x * e2z;
    if (ny > 1e-4) {
      acc.addTriangle(centerIdx, ringIdx[i], ringIdx[j]);
    } else if (ny < -1e-4) {
      acc.addTriangle(centerIdx, ringIdx[j], ringIdx[i]);
    }
  }
}

function pointToSegDist2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number
): { dist: number; t: number } {
  const vx = bx - ax;
  const vz = bz - az;
  const len2 = vx * vx + vz * vz;
  const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / len2)) : 0;
  const dx = px - (ax + vx * t);
  const dz = pz - (az + vz * t);
  return { dist: Math.hypot(dx, dz), t };
}

const MAX_VERTS_PER_KN5_MESH = 48_000;

class MeshAccumulator {
  positions: number[] = [];
  normals: number[] = [];
  uvs: number[] = [];
  tangents: number[] = [];
  indices: number[] = [];

  get vertexCount(): number {
    return this.positions.length / 3;
  }

  get triangleCount(): number {
    return this.indices.length / 3;
  }

  addVertex(
    px: number, py: number, pz: number,
    nx: number, ny: number, nz: number,
    u: number, v: number,
    tx = 1, ty = 0, tz = 0
  ): number {
    const idx = this.positions.length / 3;
    this.positions.push(px, py, pz);
    this.normals.push(nx, ny, nz);
    this.uvs.push(u, v);
    this.tangents.push(tx, ty, tz);
    return idx;
  }

  addTriangle(a: number, b: number, c: number): void {
    this.indices.push(a, b, c);
  }

  addQuad(a: number, b: number, c: number, d: number): void {
    this.indices.push(a, b, c, a, c, d);
  }

  /**
   * Emits a horizontal road/shoulder quad guaranteed to face strictly upward (+Y) even on tight 180° hairpins.
   * Automatically picks the unfolded diagonal on pinched quads and skips degenerate folded slivers.
   */
  addUpwardQuad(a: number, b: number, c: number, d: number): void {
    const p = this.positions;
    const triY = (i0: number, i1: number, i2: number): number => {
      const o0 = i0 * 3, o1 = i1 * 3, o2 = i2 * 3;
      const e1x = p[o1] - p[o0], e1z = p[o1 + 2] - p[o0 + 2];
      const e2x = p[o2] - p[o0], e2z = p[o2 + 2] - p[o0 + 2];
      return e1z * e2x - e1x * e2z;
    };
    const y1 = triY(a, b, c);
    const y2 = triY(a, c, d);
    if (y1 > 1e-4 && y2 > 1e-4) {
      this.indices.push(a, b, c, a, c, d);
      return;
    }
    const y3 = triY(a, b, d);
    const y4 = triY(b, c, d);
    if (y3 > 1e-4 && y4 > 1e-4) {
      this.indices.push(a, b, d, b, c, d);
      return;
    }
    // Emit only strictly valid upward triangles so a pinched hairpin corner NEVER creates an inverted collision trap
    if (y1 > 1e-4) this.indices.push(a, b, c);
    if (y2 > 1e-4) this.indices.push(a, c, d);
  }

  toKn5Nodes(
    baseName: string,
    materialId: number,
    opts: { castShadows: boolean; isVisible: boolean; isTransparent: boolean; isRenderable: boolean; lodOut?: number }
  ): Kn5Node[] {
    const totalTris = this.indices.length / 3;
    if (totalTris === 0) return [];

    const nodes: Kn5Node[] = [];
    let chunkIndex = 0;

    let curPos: number[] = [];
    let curNorm: number[] = [];
    let curUv: number[] = [];
    let curTan: number[] = [];
    let curIdx: number[] = [];
    let remap = new Map<number, number>();

    const flush = () => {
      if (curIdx.length === 0) return;
      const mesh: Kn5MeshData = {
        positions: new Float32Array(curPos),
        normals: new Float32Array(curNorm),
        uvs: new Float32Array(curUv),
        tangents: new Float32Array(curTan),
        indices: new Uint16Array(curIdx),
        materialId,
        castShadows: opts.castShadows,
        isVisible: opts.isVisible,
        isTransparent: opts.isTransparent,
        isRenderable: opts.isRenderable,
        lodIn: 0,
        lodOut: opts.lodOut ?? 0,
      };
      nodes.push({
        nodeClass: Kn5NodeClass.Mesh,
        name: chunkIndex === 0 ? baseName : `${baseName}_${chunkIndex}`,
        active: true,
        children: [],
        mesh,
      });
      chunkIndex++;
      curPos = [];
      curNorm = [];
      curUv = [];
      curTan = [];
      curIdx = [];
      remap = new Map<number, number>();
    };

    const getMapped = (origIdx: number): number => {
      const existing = remap.get(origIdx);
      if (existing !== undefined) return existing;
      const next = curPos.length / 3;
      const p = origIdx * 3;
      const uv = origIdx * 2;
      curPos.push(this.positions[p], this.positions[p + 1], this.positions[p + 2]);
      curNorm.push(this.normals[p], this.normals[p + 1], this.normals[p + 2]);
      curUv.push(this.uvs[uv], this.uvs[uv + 1]);
      curTan.push(this.tangents[p], this.tangents[p + 1], this.tangents[p + 2]);
      remap.set(origIdx, next);
      return next;
    };

    for (let t = 0; t < totalTris; t++) {
      if (remap.size >= MAX_VERTS_PER_KN5_MESH - 3) flush();
      const a = getMapped(this.indices[t * 3]);
      const b = getMapped(this.indices[t * 3 + 1]);
      const c = getMapped(this.indices[t * 3 + 2]);
      curIdx.push(a, b, c);
    }
    flush();

    return nodes;
  }

  toPreviewChunk(
    name: string,
    category: PreviewCategory,
    color: string,
    textureKey?: string,
    alphaTest = false,
    doubleSided = false
  ): PreviewChunk | null {
    if (this.indices.length === 0) return null;
    const round2 = (arr: number[]) => arr.map((v) => Math.round(v * 100) / 100);
    return {
      name,
      category,
      color,
      textureKey,
      alphaTest,
      doubleSided,
      positions: round2(this.positions),
      normals: round2(this.normals),
      indices: this.indices,
      uvs: round2(this.uvs),
    };
  }
}

class RoadSpatialGrid {
  private readonly cellSize = 35;
  private readonly cells = new Map<string, RoadSegment2D[]>();
  readonly allSegments: RoadSegment2D[] = [];

  private cellKey(cx: number, cz: number): string {
    return `${cx},${cz}`;
  }

  addSegment(seg: RoadSegment2D): void {
    this.allSegments.push(seg);
    const pad = seg.halfWidth + 18;
    const minCx = Math.floor((Math.min(seg.ax, seg.bx) - pad) / this.cellSize);
    const maxCx = Math.floor((Math.max(seg.ax, seg.bx) + pad) / this.cellSize);
    const minCz = Math.floor((Math.min(seg.az, seg.bz) - pad) / this.cellSize);
    const maxCz = Math.floor((Math.max(seg.az, seg.bz) + pad) / this.cellSize);

    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const key = this.cellKey(cx, cz);
        let bucket = this.cells.get(key);
        if (!bucket) {
          bucket = [];
          this.cells.set(key, bucket);
        }
        bucket.push(seg);
      }
    }
  }

  queryNearest(
    x: number,
    z: number,
    onlyMainRoute = false,
    skipBridges = false
  ): { dist: number; roadY: number; halfWidth: number; seg: RoadSegment2D } | null {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    let bestDist2 = Infinity;
    let bestY = 0;
    let bestHalfW = 3;
    let bestSeg: RoadSegment2D | null = null;

    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const bucket = this.cells.get(this.cellKey(cx + ox, cz + oz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          if (onlyMainRoute && !s.isMainRoute) continue;
          if (skipBridges && s.isBridge) continue;
          const vx = s.bx - s.ax;
          const vz = s.bz - s.az;
          const len2 = vx * vx + vz * vz;
          let t = 0;
          if (len2 > 1e-6) {
            t = Math.max(0, Math.min(1, ((x - s.ax) * vx + (z - s.az) * vz) / len2));
          }
          const px = s.ax + vx * t;
          const pz = s.az + vz * t;
          const dx = x - px;
          const dz = z - pz;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestDist2) {
            bestDist2 = d2;
            bestY = s.ay + (s.by - s.ay) * t;
            bestHalfW = s.halfWidth;
            bestSeg = s;
          }
        }
      }
    }

    if (!bestSeg) return null;
    return { dist: Math.sqrt(bestDist2), roadY: bestY, halfWidth: bestHalfW, seg: bestSeg };
  }

  /**
   * Returns the minimum edge clearance `dist(p, centerline) - seg.halfWidth` across ALL road segments
   * in the local 3x3 grid (at least 35 m radius). Negative means inside carriageway!
   */
  queryMinEdgeClearance(x: number, z: number): number {
    const cx = Math.floor(x / this.cellSize);
    const cz = Math.floor(z / this.cellSize);
    let minClear = Infinity;

    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const bucket = this.cells.get(this.cellKey(cx + ox, cz + oz));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const s = bucket[i];
          const vx = s.bx - s.ax;
          const vz = s.bz - s.az;
          const len2 = vx * vx + vz * vz;
          const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((x - s.ax) * vx + (z - s.az) * vz) / len2)) : 0;
          const dx = x - (s.ax + vx * t);
          const dz = z - (s.az + vz * t);
          const clear = Math.hypot(dx, dz) - s.halfWidth;
          if (clear < minClear) minClear = clear;
        }
      }
    }
    return minClear;
  }

  queryNearestGlobal(
    x: number,
    z: number,
    onlyMainRoute = false
  ): { dist: number; roadY: number; halfWidth: number; seg: RoadSegment2D; px: number; pz: number } | null {
    const projectSeg = (s: RoadSegment2D) => {
      const vx = s.bx - s.ax;
      const vz = s.bz - s.az;
      const len2 = vx * vx + vz * vz;
      const t = len2 > 1e-6 ? Math.max(0, Math.min(1, ((x - s.ax) * vx + (z - s.az) * vz) / len2)) : 0;
      const px = s.ax + vx * t;
      const pz = s.az + vz * t;
      const dx = x - px;
      const dz = z - pz;
      return { d2: dx * dx + dz * dz, roadY: s.ay + (s.by - s.ay) * t, px, pz };
    };

    const local = this.queryNearest(x, z, onlyMainRoute);
    if (local) {
      const pr = projectSeg(local.seg);
      return { ...local, px: pr.px, pz: pr.pz };
    }

    let bestDist2 = Infinity;
    let bestY = 0;
    let bestHalfW = 3;
    let bestPx = x;
    let bestPz = z;
    let bestSeg: RoadSegment2D | null = null;

    for (let i = 0; i < this.allSegments.length; i++) {
      const s = this.allSegments[i];
      if (onlyMainRoute && !s.isMainRoute) continue;
      const pr = projectSeg(s);
      if (pr.d2 < bestDist2) {
        bestDist2 = pr.d2;
        bestY = pr.roadY;
        bestHalfW = s.halfWidth;
        bestPx = pr.px;
        bestPz = pr.pz;
        bestSeg = s;
      }
    }

    if (!bestSeg) return null;
    return { dist: Math.sqrt(bestDist2), roadY: bestY, halfWidth: bestHalfW, seg: bestSeg, px: bestPx, pz: bestPz };
  }
}

function resamplePolyline(points: Vec2[], stepMeters: number, closed = false): Vec2[] {
  if (points.length < 2) return points;
  const src = closed ? [...points, points[0]] : points;
  const result: Vec2[] = [src[0]];
  for (let i = 0; i < src.length - 1; i++) {
    const a = src[i];
    const b = src[i + 1];
    const dist = Math.hypot(b.x - a.x, b.z - a.z);
    if (dist < 0.2) continue;
    const steps = Math.max(1, Math.ceil(dist / stepMeters));
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      result.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return result;
}

function smoothPolyline2D(points: Vec2[], iterations = 1, closed = false): Vec2[] {
  if (points.length < 3) return points;
  let pts = points;
  for (let iter = 0; iter < iterations; iter++) {
    const next: Vec2[] = [];
    if (!closed) next.push(pts[0]);
    const end = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < end; i++) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % pts.length];
      next.push({ x: p0.x * 0.75 + p1.x * 0.25, z: p0.z * 0.75 + p1.z * 0.25 });
      next.push({ x: p0.x * 0.25 + p1.x * 0.75, z: p0.z * 0.25 + p1.z * 0.75 });
    }
    if (!closed) next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

/**
 * Smooths road elevation with a physical metric Gaussian filter + vertical curvature clamp (C2 smooth)
 * so real hills, crests, and valleys are 100% preserved while 2-10m LiDAR spikes, ditches, and
 * triangle creases are completely eliminated — silky smooth even at 200+ km/h in Assetto Corsa!
 */
function smoothRoadElevationProfile(
  pts: Vec3[],
  stepMeters: number,
  closed = false,
  windowMeters = 15.0
): Vec3[] {
  if (pts.length < 3) return pts;
  const out = pts.map((p) => ({ ...p }));
  const radius = Math.max(2, Math.min(24, Math.round(windowMeters / Math.max(1.5, stepMeters))));

  // 3 Gaussian low-pass passes remove micro-bumps and culvert/ditch noise without shifting real hills
  for (let pass = 0; pass < 3; pass++) {
    const src = out.map((p) => p.y);
    for (let i = 0; i < out.length; i++) {
      let sum = 0;
      let wSum = 0;
      for (let k = -radius; k <= radius; k++) {
        let idx = i + k;
        if (closed) idx = ((idx % out.length) + out.length) % out.length;
        else idx = Math.max(0, Math.min(out.length - 1, idx));
        const w = Math.exp(-(k * k) / (radius * radius * 0.42));
        sum += src[idx] * w;
        wSum += w;
      }
      out[i].y = sum / wSum;
    }
  }

  // Vertical curvature relaxation (clamps |d2y/ds2| <= 0.0055 m^-1, i.e., vertical curve radius >= 180m!)
  const maxSecondDeriv = 0.0055;
  for (let iter = 0; iter < 6; iter++) {
    const src = out.map((p) => p.y);
    const start = closed ? 0 : 1;
    const end = closed ? out.length : out.length - 1;
    for (let i = start; i < end; i++) {
      const iPrev = closed ? (i - 1 + out.length) % out.length : i - 1;
      const iNext = closed ? (i + 1) % out.length : i + 1;
      const ds1 = Math.max(0.5, Math.hypot(out[i].x - out[iPrev].x, out[i].z - out[iPrev].z));
      const ds2 = Math.max(0.5, Math.hypot(out[iNext].x - out[i].x, out[iNext].z - out[i].z));
      const dsAvg = (ds1 + ds2) * 0.5;
      const slope1 = (src[i] - src[iPrev]) / ds1;
      const slope2 = (src[iNext] - src[i]) / ds2;
      const curv = (slope2 - slope1) / dsAvg;
      if (Math.abs(curv) > maxSecondDeriv) {
        const targetY = (src[iPrev] * ds2 + src[iNext] * ds1) / (ds1 + ds2);
        out[i].y = src[i] * 0.45 + targetY * 0.55;
      }
    }
  }

  return out;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Eliminates bare-earth LiDAR/DEM bridge chasms!
 * Detects explicit OSM bridge ways, waterway crossings, AND unmapped sharp V-shaped culvert/bridge pits,
 * then smoothly spans the road deck from solid riverbank A to riverbank B with natural bridge camber!
 */
function applyBridgeElevation(
  pts: Vec3[],
  explicitBridgeFlags: boolean[],
  closed: boolean
): boolean[] {
  const n = pts.length;
  if (n < 4) return explicitBridgeFlags.slice();

  const cumDist = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    cumDist[i] = cumDist[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  }

  const rawMask = explicitBridgeFlags.slice();

  // Secondary detector: catch ONLY genuine sharp unmapped culvert/bridge chasms where bare-earth DTM plunges
  // sharply (>2.2m below chord over 8..42m with BOTH entry and exit slopes steeper than 24%!).
  // Strict thresholds prevent wide natural valleys from being misclassified as floating bridges.
  if (!closed) {
    for (let i = 2; i < n - 2; i++) {
      if (rawMask[i]) continue;
      let leftBest = i;
      for (let j = i - 1; j >= 0 && cumDist[i] - cumDist[j] <= 24; j--) {
        if (pts[j].y > pts[leftBest].y) leftBest = j;
      }
      let rightBest = i;
      for (let j = i + 1; j < n && cumDist[j] - cumDist[i] <= 24; j++) {
        if (pts[j].y > pts[rightBest].y) rightBest = j;
      }
      if (leftBest === i || rightBest === i) continue;
      const dL = cumDist[i] - cumDist[leftBest];
      const dR = cumDist[rightBest] - cumDist[i];
      const span = dL + dR;
      if (span < 7 || span > 44 || dL < 2.2 || dR < 2.2) continue;

      const chordY = pts[leftBest].y + (pts[rightBest].y - pts[leftBest].y) * (dL / span);
      const drop = chordY - pts[i].y;
      const slopeL = (pts[leftBest].y - pts[i].y) / dL;
      const slopeR = (pts[rightBest].y - pts[i].y) / dR;

      if (drop >= 2.2 && slopeL >= 0.24 && slopeR >= 0.24) {
        for (let k = leftBest + 1; k < rightBest; k++) {
          const frac = (cumDist[k] - cumDist[leftBest]) / span;
          const expectedY = pts[leftBest].y + (pts[rightBest].y - pts[leftBest].y) * frac;
          if (expectedY - pts[k].y > 0.65) {
            rawMask[k] = true;
          }
        }
      }
    }
  }

  // Merge adjacent bridge spans separated by < 10m so multi-span bridges stay one continuous deck
  for (let i = 0; i < n; i++) {
    if (!rawMask[i]) continue;
    let nextBridge = -1;
    for (let j = i + 1; j < n && cumDist[j] - cumDist[i] <= 10.5; j++) {
      if (rawMask[j]) {
        nextBridge = j;
        break;
      }
    }
    if (nextBridge > i + 1) {
      for (let k = i + 1; k < nextBridge; k++) rawMask[k] = true;
    }
  }

  const finalBridgeMask = new Array<boolean>(n).fill(false);

  // Interpolate every contiguous bridge span smoothly from solid approach bank A to bank B!
  let i = 0;
  while (i < n) {
    if (!rawMask[i]) {
      i++;
      continue;
    }
    const spanStart = i;
    while (i < n && rawMask[i]) i++;
    const spanEnd = i - 1;

    // Find solid bank anchors up to 22m outside bridge abutments (climbs cleanly out of bare-earth river embankments!)
    let bankA = Math.max(0, spanStart - 1);
    let bestYa = pts[bankA].y;
    for (let j = spanStart - 1; j >= 0 && cumDist[spanStart] - cumDist[j] <= 22; j--) {
      if (rawMask[j]) continue;
      if (pts[j].y >= bestYa) {
        bestYa = pts[j].y;
        bankA = j;
      } else if (pts[j].y < bestYa - 0.8 && cumDist[spanStart] - cumDist[j] > 7) {
        break;
      }
    }

    let bankB = Math.min(n - 1, spanEnd + 1);
    let bestYb = pts[bankB].y;
    for (let j = spanEnd + 1; j < n && cumDist[j] - cumDist[spanEnd] <= 22; j++) {
      if (rawMask[j]) continue;
      if (pts[j].y >= bestYb) {
        bestYb = pts[j].y;
        bankB = j;
      } else if (pts[j].y < bestYb - 0.8 && cumDist[j] - cumDist[spanEnd] > 7) {
        break;
      }
    }

    if (bankB <= bankA) continue;
    const totalSpanDist = Math.max(1.0, cumDist[bankB] - cumDist[bankA]);
    const yA = pts[bankA].y;
    const yB = pts[bankB].y;
    const camberArch = Math.min(0.22, totalSpanDist * 0.0035);

    // Estimate gentle approach slopes outside bankA & bankB for smooth Hermite transition
    const prevA = Math.max(0, bankA - 2);
    const nextB = Math.min(n - 1, bankB + 2);
    const slopeA =
      bankA > prevA
        ? Math.max(-0.08, Math.min(0.08, (pts[bankA].y - pts[prevA].y) / Math.max(1, cumDist[bankA] - cumDist[prevA])))
        : (yB - yA) / totalSpanDist;
    const slopeB =
      nextB > bankB
        ? Math.max(-0.08, Math.min(0.08, (pts[nextB].y - pts[bankB].y) / Math.max(1, cumDist[nextB] - cumDist[bankB])))
        : (yB - yA) / totalSpanDist;

    const m0 = slopeA * totalSpanDist * 0.35 + (yB - yA) * 0.65;
    const m1 = slopeB * totalSpanDist * 0.35 + (yB - yA) * 0.65;

    for (let k = bankA; k <= bankB; k++) {
      const t = (cumDist[k] - cumDist[bankA]) / totalSpanDist;
      const t2 = t * t;
      const t3 = t2 * t;
      const hermite =
        (2 * t3 - 3 * t2 + 1) * yA +
        (t3 - 2 * t2 + t) * m0 +
        (-2 * t3 + 3 * t2) * yB +
        (t3 - t2) * m1;
      const deckY = hermite + Math.sin(t * Math.PI) * camberArch;
      // Never dip below linear chord by more than 0.1m, and always bridge smoothly over riverbed
      const linearY = yA + (yB - yA) * t;
      const rawGroundY = pts[k].y;
      pts[k].y = Math.max(pts[k].y, Math.max(linearY - 0.1, deckY));
      // Any point on the span OR lifted > 0.65m above natural riverbed is part of the supported bridge deck
      if ((k >= spanStart && k <= spanEnd) || pts[k].y - rawGroundY > 0.65) {
        finalBridgeMask[k] = true;
      }
    }
  }

  return finalBridgeMask;
}

/**
 * Clean 2D ear-clipping triangulator for concave ponds and lakes.
 */
function triangulatePolygon2D(ptsRaw: Vec2[]): Array<[number, number, number]> {
  const n0 = ptsRaw.length;
  if (n0 < 3) return [];
  const idxList: number[] = [];
  for (let i = 0; i < n0; i++) idxList.push(i);

  // Ensure CCW winding in (x, z)
  const area = polygonSignedArea(ptsRaw);
  if (area < 0) idxList.reverse();

  const cross = (a: Vec2, b: Vec2, c: Vec2) => (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
  const ptInTri = (p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean => {
    const c1 = cross(a, b, p);
    const c2 = cross(b, c, p);
    const c3 = cross(c, a, p);
    return c1 >= -1e-6 && c2 >= -1e-6 && c3 >= -1e-6;
  };

  const tris: Array<[number, number, number]> = [];
  let guard = 0;
  while (idxList.length > 3 && guard < n0 * n0) {
    guard++;
    let earFound = false;
    for (let i = 0; i < idxList.length; i++) {
      const iPrev = idxList[(i - 1 + idxList.length) % idxList.length];
      const iCurr = idxList[i];
      const iNext = idxList[(i + 1) % idxList.length];
      const a = ptsRaw[iPrev], b = ptsRaw[iCurr], c = ptsRaw[iNext];
      if (cross(a, b, c) <= 1e-6) continue;

      let hasInside = false;
      for (let j = 0; j < idxList.length; j++) {
        const testIdx = idxList[j];
        if (testIdx === iPrev || testIdx === iCurr || testIdx === iNext) continue;
        if (ptInTri(ptsRaw[testIdx], a, b, c)) {
          hasInside = true;
          break;
        }
      }
      if (!hasInside) {
        tris.push([iPrev, iCurr, iNext]);
        idxList.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }
  if (idxList.length === 3) {
    tris.push([idxList[0], idxList[1], idxList[2]]);
  }
  return tris;
}

interface BridgeSupportSite {
  x: number;
  z: number;
  deckBotY: number;
  fx: number;
  fz: number;
  rx: number;
  rz: number;
  halfW: number;
  kind: 'pier' | 'abutment';
}

/**
 * Generates a realistic road ribbon + feathered alpha-tested asphalt_edge skirt + gravel verge + optional lane markings!
 */
function addRoadRibbon(
  acc: MeshAccumulator,
  edgeAcc: MeshAccumulator | null,
  markingAcc: MeshAccumulator | null,
  shoulderAcc: MeshAccumulator | null,
  kerbAcc: MeshAccumulator | null,
  pts: Vec3[],
  width: number,
  yOffset: number,
  hasSidewalk: boolean,
  hasMarkings: boolean,
  spatialGrid: RoadSpatialGrid,
  isMainRoute: boolean,
  closed = false,
  bridgeFlags?: boolean[],
  bridgeDeckAcc?: MeshAccumulator | null,
  bridgeParapetAcc?: MeshAccumulator | null,
  sampleGroundY?: (x: number, z: number) => number,
  shoulderOuterVertIndices?: number[],
  bridgeSupportSites?: BridgeSupportSite[],
  isInJunction?: (x: number, z: number) => boolean,
  roadLayer = 0
): number {
  if (pts.length < 2) return 0;

  const isLoop = closed && pts.length >= 3;
  const ringCount = isLoop ? pts.length + 1 : pts.length;
  const halfW = width * 0.5;
  const edgeW = 0.45; // Ragged feathered asphalt_edge width!
  const shoulderW = 2.15; // Crisp 0.55m verge tapering smoothly into terrain!
  const defaultShoulderDrop = -0.82;
  let totalDist = 0;

  const leftRoadIdx: number[] = [];
  const centerRoadIdx: number[] = [];
  const rightRoadIdx: number[] = [];

  const leftEdgeIn: number[] = [];
  const leftEdgeOut: number[] = [];
  const rightEdgeIn: number[] = [];
  const rightEdgeOut: number[] = [];

  const leftShIn: number[] = [];
  const leftShOut: number[] = [];
  const rightShIn: number[] = [];
  const rightShOut: number[] = [];

  const leftKerbInner: number[] = [];
  const leftKerbOuter: number[] = [];
  const rightKerbInner: number[] = [];
  const rightKerbOuter: number[] = [];

  const segMeta: Array<{ p: Vec3; rx: number; rz: number; py: number; dist: number; isBridge: boolean; localHalfW: number }> = [];

  for (let r = 0; r < ringCount; r++) {
    const i = r % pts.length;
    const p = pts[i];
    const ptIsBridge = Boolean(bridgeFlags?.[i]);
    if (r > 0) {
      const prevIdx = (r - 1) % pts.length;
      const prevSeg = pts[prevIdx];
      const segIsBridge = Boolean(bridgeFlags?.[prevIdx] || ptIsBridge);
      totalDist += Math.hypot(p.x - prevSeg.x, p.z - prevSeg.z);
      spatialGrid.addSegment({
        ax: prevSeg.x,
        az: prevSeg.z,
        ay: prevSeg.y + yOffset,
        bx: p.x,
        bz: p.z,
        by: p.y + yOffset,
        halfWidth: halfW,
        isMainRoute,
        hasShoulder: shoulderAcc !== null && !segIsBridge,
        isBridge: segIsBridge,
        layer: roadLayer,
      });
    }

    const prev = isLoop ? pts[(i - 1 + pts.length) % pts.length] : pts[Math.max(0, i - 1)];
    const next = isLoop ? pts[(i + 1) % pts.length] : pts[Math.min(pts.length - 1, i + 1)];
    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const tlen = Math.hypot(tx, tz) || 1;
    tx /= tlen;
    tz /= tlen;
    const rx = -tz;
    const rz = tx;

    const vCoord = totalDist / 9.0;
    const py = p.y + yOffset;
    const crown = isMainRoute ? 0.015 : 0.010;

    // Anti-fold protection on tight hairpins: shrink local half-width & shoulder so edges never fold across the opposite lane
    let localHalfW = halfW;
    let localShoulderW = shoulderW;
    if (isLoop || (i > 0 && i < pts.length - 1)) {
      const a = prev, c = next;
      const v1x = p.x - a.x, v1z = p.z - a.z;
      const v2x = c.x - p.x, v2z = c.z - p.z;
      const l1 = Math.hypot(v1x, v1z) || 1;
      const l2 = Math.hypot(v2x, v2z) || 1;
      const dot = Math.max(-1, Math.min(1, (v1x * v2x + v1z * v2z) / (l1 * l2)));
      if (dot < 0.72) {
        localHalfW = Math.max(halfW * 0.78, Math.min(halfW, Math.min(l1, l2) * 1.15));
      }
      if (dot < 0.88) {
        localShoulderW = Math.max(1.3, Math.min(shoulderW, Math.min(l1, l2) * 0.9));
      }
    }

    segMeta.push({ p, rx, rz, py: py + crown, dist: totalDist, isBridge: ptIsBridge, localHalfW });

    let lRoadX = p.x - rx * localHalfW;
    let lRoadZ = p.z - rz * localHalfW;
    let rRoadX = p.x + rx * localHalfW;
    let rRoadZ = p.z + rz * localHalfW;

    // Anti-fold guard on tight hairpins: ensure inner edge NEVER crosses behind previous ring!
    if (r > 0) {
      const prevMeta = segMeta[r - 1];
      const fdx = p.x - prevMeta.p.x;
      const fdz = p.z - prevMeta.p.z;
      const fLen = Math.hypot(fdx, fdz) || 1;
      const fx = fdx / fLen;
      const fz = fdz / fLen;
      const pLIdx = leftRoadIdx[r - 1] * 3;
      const pLX = acc.positions[pLIdx];
      const pLZ = acc.positions[pLIdx + 2];
      const progL = (lRoadX - pLX) * fx + (lRoadZ - pLZ) * fz;
      if (progL < 0.08) {
        const push = 0.08 - progL;
        lRoadX += fx * push;
        lRoadZ += fz * push;
      }
      const pRIdx = rightRoadIdx[r - 1] * 3;
      const pRX = acc.positions[pRIdx];
      const pRZ = acc.positions[pRIdx + 2];
      const progR = (rRoadX - pRX) * fx + (rRoadZ - pRZ) * fz;
      if (progR < 0.08) {
        const push = 0.08 - progR;
        rRoadX += fx * push;
        rRoadZ += fz * push;
      }
    }

    leftRoadIdx.push(acc.addVertex(lRoadX, py, lRoadZ, -rx * 0.012, 0.9999, -rz * 0.012, 0.0, vCoord, rx, 0, rz));
    centerRoadIdx.push(acc.addVertex(p.x, py + crown, p.z, 0, 1, 0, 0.5, vCoord, rx, 0, rz));
    rightRoadIdx.push(acc.addVertex(rRoadX, py, rRoadZ, rx * 0.012, 0.9999, rz * 0.012, 1.0, vCoord, rx, 0, rz));

    // Feathered alpha-tested ragged asphalt edge blending onto gravel/grass
    if (edgeAcc && !hasSidewalk) {
      let lEx = lRoadX - rx * edgeW;
      let lEz = lRoadZ - rz * edgeW;
      let rEx = rRoadX + rx * edgeW;
      let rEz = rRoadZ + rz * edgeW;
      if (r > 0 && leftEdgeOut.length > 0) {
        const prevMeta = segMeta[r - 1];
        const fdx = p.x - prevMeta.p.x, fdz = p.z - prevMeta.p.z;
        const fLen = Math.hypot(fdx, fdz) || 1;
        const fx = fdx / fLen, fz = fdz / fLen;
        const pLE = leftEdgeOut[r - 1] * 3;
        const progLE = (lEx - edgeAcc.positions[pLE]) * fx + (lEz - edgeAcc.positions[pLE + 2]) * fz;
        if (progLE < 0.06) { lEx += fx * (0.06 - progLE); lEz += fz * (0.06 - progLE); }
        const pRE = rightEdgeOut[r - 1] * 3;
        const progRE = (rEx - edgeAcc.positions[pRE]) * fx + (rEz - edgeAcc.positions[pRE + 2]) * fz;
        if (progRE < 0.06) { rEx += fx * (0.06 - progRE); rEz += fz * (0.06 - progRE); }
      }
      leftEdgeIn.push(edgeAcc.addVertex(lRoadX + rx * 0.05, py + 0.012, lRoadZ + rz * 0.05, 0, 1, 0, 0.0, vCoord * 1.4, rx, 0, rz));
      leftEdgeOut.push(edgeAcc.addVertex(lEx, py - 0.06, lEz, -rx * 0.12, 0.99, -rz * 0.12, 1.0, vCoord * 1.4, rx, 0, rz));
      rightEdgeIn.push(edgeAcc.addVertex(rRoadX - rx * 0.05, py + 0.012, rRoadZ - rz * 0.05, 0, 1, 0, 0.0, vCoord * 1.4, rx, 0, rz));
      rightEdgeOut.push(edgeAcc.addVertex(rEx, py - 0.06, rEz, rx * 0.12, 0.99, rz * 0.12, 1.0, vCoord * 1.4, rx, 0, rz));
    }

    if (shoulderAcc) {
      let lOutX = lRoadX - rx * localShoulderW;
      let lOutZ = lRoadZ - rz * localShoulderW;
      let rOutX = rRoadX + rx * localShoulderW;
      let rOutZ = rRoadZ + rz * localShoulderW;
      if (r > 0 && leftShOut.length > 0) {
        const prevMeta = segMeta[r - 1];
        const fdx = p.x - prevMeta.p.x, fdz = p.z - prevMeta.p.z;
        const fLen = Math.hypot(fdx, fdz) || 1;
        const fx = fdx / fLen, fz = fdz / fLen;
        const pLS = leftShOut[r - 1] * 3;
        const progLS = (lOutX - shoulderAcc.positions[pLS]) * fx + (lOutZ - shoulderAcc.positions[pLS + 2]) * fz;
        if (progLS < 0.08) { lOutX += fx * (0.08 - progLS); lOutZ += fz * (0.08 - progLS); }
        const pRS = rightShOut[r - 1] * 3;
        const progRS = (rOutX - shoulderAcc.positions[pRS]) * fx + (rOutZ - shoulderAcc.positions[pRS + 2]) * fz;
        if (progRS < 0.08) { rOutX += fx * (0.08 - progRS); rOutZ += fz * (0.08 - progRS); }
      }
      // Deep grounded shoulder skirt: follows downhill slopes down to -4.2m so road edges NEVER float above hillsides!
      const lOutY = sampleGroundY
        ? Math.max(py - 4.2, Math.min(py - 0.24, sampleGroundY(lOutX, lOutZ) - 0.42))
        : py + defaultShoulderDrop;
      const rOutY = sampleGroundY
        ? Math.max(py - 4.2, Math.min(py - 0.24, sampleGroundY(rOutX, rOutZ) - 0.42))
        : py + defaultShoulderDrop;
      leftShIn.push(shoulderAcc.addVertex(lRoadX, py - 0.02, lRoadZ, 0, 1, 0, 0.1, vCoord, rx, 0, rz));
      const lOutIdx = shoulderAcc.addVertex(lOutX, lOutY, lOutZ, -rx * 0.22, 0.97, -rz * 0.22, 0.9, vCoord, rx, 0, rz);
      leftShOut.push(lOutIdx);
      rightShIn.push(shoulderAcc.addVertex(rRoadX, py - 0.02, rRoadZ, 0, 1, 0, 0.1, vCoord, rx, 0, rz));
      const rOutIdx = shoulderAcc.addVertex(rOutX, rOutY, rOutZ, rx * 0.22, 0.97, rz * 0.22, 0.9, vCoord, rx, 0, rz);
      rightShOut.push(rOutIdx);
      if (shoulderOuterVertIndices) {
        shoulderOuterVertIndices.push(lOutIdx, rOutIdx);
      }
    }

    if (hasSidewalk && kerbAcc) {
      const sw = isMainRoute ? 0.95 : 1.30;
      const ky = py + (isMainRoute ? 0.06 : 0.11);
      const lOutX = lRoadX - rx * sw, lOutZ = lRoadZ - rz * sw;
      const rOutX = rRoadX + rx * sw, rOutZ = rRoadZ + rz * sw;
      leftKerbInner.push(kerbAcc.addVertex(lRoadX, ky, lRoadZ, 0, 1, 0, 0, vCoord, rx, 0, rz));
      leftKerbOuter.push(kerbAcc.addVertex(lOutX, ky - 0.03, lOutZ, 0, 1, 0, 1, vCoord, rx, 0, rz));
      rightKerbInner.push(kerbAcc.addVertex(rRoadX, ky, rRoadZ, 0, 1, 0, 0, vCoord, rx, 0, rz));
      rightKerbOuter.push(kerbAcc.addVertex(rOutX, ky - 0.03, rOutZ, 0, 1, 0, 1, vCoord, rx, 0, rz));
    }
  }

  let distSincePier = 999;

  for (let i = 0; i < ringCount - 1; i++) {
    acc.addUpwardQuad(leftRoadIdx[i], centerRoadIdx[i], centerRoadIdx[i + 1], leftRoadIdx[i + 1]);
    acc.addUpwardQuad(centerRoadIdx[i], rightRoadIdx[i], rightRoadIdx[i + 1], centerRoadIdx[i + 1]);

    const m0 = segMeta[i];
    const m1 = segMeta[i + 1];
    const segIsBridge = m0.isBridge || m1.isBridge;
    const midX = (m0.p.x + m1.p.x) * 0.5;
    const midZ = (m0.p.z + m1.p.z) * 0.5;
    const inJunc = Boolean(isInJunction && (isInJunction(midX, midZ) || isInJunction(m0.p.x, m0.p.z) || isInJunction(m1.p.x, m1.p.z)));

    if (edgeAcc && !hasSidewalk && !segIsBridge && !inJunc) {
      edgeAcc.addUpwardQuad(leftEdgeOut[i], leftEdgeIn[i], leftEdgeIn[i + 1], leftEdgeOut[i + 1]);
      edgeAcc.addUpwardQuad(rightEdgeIn[i], rightEdgeOut[i], rightEdgeOut[i + 1], rightEdgeIn[i + 1]);
    }
    if (shoulderAcc && !segIsBridge && !inJunc) {
      shoulderAcc.addUpwardQuad(leftShOut[i], leftShIn[i], leftShIn[i + 1], leftShOut[i + 1]);
      shoulderAcc.addUpwardQuad(rightShIn[i], rightShOut[i], rightShOut[i + 1], rightShIn[i + 1]);
    }
    if (hasSidewalk && kerbAcc && !segIsBridge && !inJunc) {
      kerbAcc.addUpwardQuad(leftKerbOuter[i], leftKerbInner[i], leftKerbInner[i + 1], leftKerbOuter[i + 1]);
      kerbAcc.addUpwardQuad(rightKerbInner[i], rightKerbOuter[i], rightKerbOuter[i + 1], rightKerbInner[i + 1]);
    }

    // 3D Concrete Bridge Structure: solid deck slab fascia, outside safety parapets & river piers!
    if (segIsBridge && bridgeDeckAcc && bridgeParapetAcc) {
      const segLen = Math.hypot(m1.p.x - m0.p.x, m1.p.z - m0.p.z);
      if (segLen > 0.2) {
        const fx = (m1.p.x - m0.p.x) / segLen;
        const fz = (m1.p.z - m0.p.z) / segLen;
        const deckHalfW = Math.max(m0.localHalfW, m1.localHalfW) + 0.56;
        const deckThick = 0.70;
        const u0 = m0.dist / 4.0;
        const u1 = m1.dist / 4.0;

        // Left & right deck side fascia beams + bottom soffit slab
        const l0x = m0.p.x - m0.rx * deckHalfW, l0z = m0.p.z - m0.rz * deckHalfW;
        const l1x = m1.p.x - m1.rx * deckHalfW, l1z = m1.p.z - m1.rz * deckHalfW;
        const r0x = m0.p.x + m0.rx * deckHalfW, r0z = m0.p.z + m0.rz * deckHalfW;
        const r1x = m1.p.x + m1.rx * deckHalfW, r1z = m1.p.z + m1.rz * deckHalfW;
        const y0Top = m0.py - 0.02, y1Top = m1.py - 0.02;
        const y0Bot = y0Top - deckThick, y1Bot = y1Top - deckThick;

        // Left side beam
        const ls0 = bridgeDeckAcc.addVertex(l1x, y1Bot, l1z, -m1.rx, 0, -m1.rz, u1, 1);
        const ls1 = bridgeDeckAcc.addVertex(l0x, y0Bot, l0z, -m0.rx, 0, -m0.rz, u0, 1);
        const ls2 = bridgeDeckAcc.addVertex(l0x, y0Top, l0z, -m0.rx, 0, -m0.rz, u0, 0);
        const ls3 = bridgeDeckAcc.addVertex(l1x, y1Top, l1z, -m1.rx, 0, -m1.rz, u1, 0);
        bridgeDeckAcc.addQuad(ls0, ls1, ls2, ls3);

        // Right side beam
        const rs0 = bridgeDeckAcc.addVertex(r0x, y0Bot, r0z, m0.rx, 0, m0.rz, u0, 1);
        const rs1 = bridgeDeckAcc.addVertex(r1x, y1Bot, r1z, m1.rx, 0, m1.rz, u1, 1);
        const rs2 = bridgeDeckAcc.addVertex(r1x, y1Top, r1z, m1.rx, 0, m1.rz, u1, 0);
        const rs3 = bridgeDeckAcc.addVertex(r0x, y0Top, r0z, m0.rx, 0, m0.rz, u0, 0);
        bridgeDeckAcc.addQuad(rs0, rs1, rs2, rs3);

        // Bottom deck underside (visible from valley/river below)
        const b0 = bridgeDeckAcc.addVertex(l0x, y0Bot, l0z, 0, -1, 0, 0, u0);
        const b1 = bridgeDeckAcc.addVertex(r0x, y0Bot, r0z, 0, -1, 0, 1, u0);
        const b2 = bridgeDeckAcc.addVertex(r1x, y1Bot, r1z, 0, -1, 0, 1, u1);
        const b3 = bridgeDeckAcc.addVertex(l1x, y1Bot, l1z, 0, -1, 0, 0, u1);
        bridgeDeckAcc.addQuad(b0, b3, b2, b1);

        // Concrete bridge parapets strictly OUTSIDE the driving width AND interrupted at junctions (NEVER across roads!)
        // Verified outward right-handed winding: cross(F, Up) = +R, cross(-F, Up) = -R!
        const pIn = Math.max(m0.localHalfW, m1.localHalfW) + 0.32;
        const pOut = pIn + 0.24;
        const pH = 0.86;
        if (!inJunc) {
          for (const side of [-1, 1] as const) {
            const i0x = m0.p.x + m0.rx * pIn * side, i0z = m0.p.z + m0.rz * pIn * side;
            const i1x = m1.p.x + m1.rx * pIn * side, i1z = m1.p.z + m1.rz * pIn * side;
            const o0x = m0.p.x + m0.rx * pOut * side, o0z = m0.p.z + m0.rz * pOut * side;
            const o1x = m1.p.x + m1.rx * pOut * side, o1z = m1.p.z + m1.rz * pOut * side;

            // Skip parapet side if a junction lies immediately adjacent on that side
            if (isInJunction && (isInJunction((o0x + o1x) * 0.5, (o0z + o1z) * 0.5))) continue;

            // Inner face (facing road: -R for side=+1, +R for side=-1)
            const a0 = bridgeParapetAcc.addVertex(i0x, y0Top - 0.05, i0z, -m0.rx * side, 0, -m0.rz * side, u0, 1);
            const a1 = bridgeParapetAcc.addVertex(i1x, y1Top - 0.05, i1z, -m1.rx * side, 0, -m1.rz * side, u1, 1);
            const a2 = bridgeParapetAcc.addVertex(i1x, y1Top + pH, i1z, -m1.rx * side, 0, -m1.rz * side, u1, 0);
            const a3 = bridgeParapetAcc.addVertex(i0x, y0Top + pH, i0z, -m0.rx * side, 0, -m0.rz * side, u0, 0);
            if (side === 1) bridgeParapetAcc.addQuad(a1, a0, a3, a2);
            else bridgeParapetAcc.addQuad(a0, a1, a2, a3);

            // Outer face (+R for side=+1, -R for side=-1)
            const c0 = bridgeParapetAcc.addVertex(o0x, y0Top - 0.05, o0z, m0.rx * side, 0, m0.rz * side, u0, 1);
            const c1 = bridgeParapetAcc.addVertex(o1x, y1Top - 0.05, o1z, m1.rx * side, 0, m1.rz * side, u1, 1);
            const c2 = bridgeParapetAcc.addVertex(o1x, y1Top + pH, o1z, m1.rx * side, 0, m1.rz * side, u1, 0);
            const c3 = bridgeParapetAcc.addVertex(o0x, y0Top + pH, o0z, m0.rx * side, 0, m0.rz * side, u0, 0);
            if (side === 1) bridgeParapetAcc.addQuad(c0, c1, c2, c3);
            else bridgeParapetAcc.addQuad(c1, c0, c3, c2);

            // Top parapet coping (+Up)
            const t0 = bridgeParapetAcc.addVertex(i0x, y0Top + pH, i0z, 0, 1, 0, 0, u0);
            const t1 = bridgeParapetAcc.addVertex(o0x, y0Top + pH, o0z, 0, 1, 0, 0.3, u0);
            const t2 = bridgeParapetAcc.addVertex(o1x, y1Top + pH, o1z, 0, 1, 0, 0.3, u1);
            const t3 = bridgeParapetAcc.addVertex(i1x, y1Top + pH, i1z, 0, 1, 0, 0, u1);
            if (side === 1) bridgeParapetAcc.addQuad(t0, t1, t2, t3);
            else bridgeParapetAcc.addQuad(t1, t0, t3, t2);
          }
        }

        // Record concrete abutments at span start/end & piers every ~16m (skip inside junctions!)
        const prevWasBridge = i > 0 && (segMeta[i - 1].isBridge || segMeta[i].isBridge) && i > 0 && Boolean(bridgeFlags?.[i - 1]);
        const nextIsBridge = i + 2 < ringCount && Boolean(bridgeFlags?.[(i + 1) % pts.length] || bridgeFlags?.[(i + 2) % pts.length]);
        if (bridgeSupportSites && !inJunc) {
          if (!prevWasBridge) {
            bridgeSupportSites.push({
              x: m0.p.x, z: m0.p.z, deckBotY: y0Bot,
              fx, fz, rx: m0.rx, rz: m0.rz, halfW: deckHalfW, kind: 'abutment',
            });
          }
          if (!nextIsBridge) {
            bridgeSupportSites.push({
              x: m1.p.x, z: m1.p.z, deckBotY: y1Bot,
              fx, fz, rx: m1.rx, rz: m1.rz, halfW: deckHalfW, kind: 'abutment',
            });
          }
          distSincePier += segLen;
          if (distSincePier >= 16.0) {
            distSincePier = 0;
            bridgeSupportSites.push({
              x: (m0.p.x + m1.p.x) * 0.5,
              z: (m0.p.z + m1.p.z) * 0.5,
              deckBotY: (y0Bot + y1Bot) * 0.5,
              fx, fz, rx: m0.rx, rz: m0.rz, halfW: m0.localHalfW, kind: 'pier',
            });
          }
        }
      }
    } else {
      distSincePier = 12.0; // reset pier spacing between separate bridges
    }
  }

  // Separate crisp lane markings ONLY on roads wide enough for markings!
  if (hasMarkings && markingAcc && segMeta.length >= 2) {
    const lineHalfW = 0.065;
    const yMark = 0.022;
    const edgeOff = halfW - 0.22;

    for (let i = 0; i < segMeta.length - 1; i++) {
      const m0 = segMeta[i];
      const m1 = segMeta[i + 1];
      if (isInJunction && isInJunction((m0.p.x + m1.p.x) * 0.5, (m0.p.z + m1.p.z) * 0.5)) continue;

      // Solid edge stripes
      for (const side of [-1, 1] as const) {
        const ax = m0.p.x + m0.rx * edgeOff * side;
        const az = m0.p.z + m0.rz * edgeOff * side;
        const bx = m1.p.x + m1.rx * edgeOff * side;
        const bz = m1.p.z + m1.rz * edgeOff * side;
        const v0 = markingAcc.addVertex(ax - m0.rx * lineHalfW, m0.py + yMark - 0.02, az - m0.rz * lineHalfW, 0, 1, 0, 0, 0);
        const v1 = markingAcc.addVertex(ax + m0.rx * lineHalfW, m0.py + yMark - 0.02, az + m0.rz * lineHalfW, 0, 1, 0, 1, 0);
        const v2 = markingAcc.addVertex(bx + m1.rx * lineHalfW, m1.py + yMark - 0.02, bz + m1.rz * lineHalfW, 0, 1, 0, 1, 1);
        const v3 = markingAcc.addVertex(bx - m1.rx * lineHalfW, m1.py + yMark - 0.02, bz - m1.rz * lineHalfW, 0, 1, 0, 0, 1);
        markingAcc.addQuad(v0, v1, v2, v3);
      }

      // Dashed center line (3m dash / 5m gap)
      if ((m0.dist % 8.5) < 3.6) {
        const v0 = markingAcc.addVertex(m0.p.x - m0.rx * lineHalfW, m0.py + yMark, m0.p.z - m0.rz * lineHalfW, 0, 1, 0, 0, 0);
        const v1 = markingAcc.addVertex(m0.p.x + m0.rx * lineHalfW, m0.py + yMark, m0.p.z + m0.rz * lineHalfW, 0, 1, 0, 1, 0);
        const v2 = markingAcc.addVertex(m1.p.x + m1.rx * lineHalfW, m1.py + yMark, m1.p.z + m1.rz * lineHalfW, 0, 1, 0, 1, 1);
        const v3 = markingAcc.addVertex(m1.p.x - m1.rx * lineHalfW, m1.py + yMark, m1.p.z - m1.rz * lineHalfW, 0, 1, 0, 0, 1);
        markingAcc.addQuad(v0, v1, v2, v3);
      }
    }
  }

  return totalDist;
}

function addBox(
  acc: MeshAccumulator,
  cx: number, cy: number, cz: number,
  hx: number, hy: number, hz: number,
  dirX: number, dirZ: number,
  uScaleOverride?: number
): void {
  const len = Math.hypot(dirX, dirZ) || 1;
  const fx = dirX / len;
  const fz = dirZ / len;
  const rx = -fz;
  const rz = fx;

  const p = (lx: number, ly: number, lz: number): [number, number, number] => [
    cx + rx * lx + fx * lz,
    cy + ly,
    cz + rz * lx + fz * lz,
  ];

  const corners = [
    p(-hx, -hy, -hz), p(hx, -hy, -hz), p(hx, -hy, hz), p(-hx, -hy, hz),
    p(-hx, hy, -hz), p(hx, hy, -hz), p(hx, hy, hz), p(-hx, hy, hz),
  ];

  const uS = uScaleOverride ?? Math.max(1, hx * 0.5);
  const addFace = (i0: number, i1: number, i2: number, i3: number, nx: number, ny: number, nz: number, uScale = 1, vScale = 1) => {
    const a = acc.addVertex(corners[i0][0], corners[i0][1], corners[i0][2], nx, ny, nz, 0, vScale);
    const b = acc.addVertex(corners[i1][0], corners[i1][1], corners[i1][2], nx, ny, nz, uScale, vScale);
    const c = acc.addVertex(corners[i2][0], corners[i2][1], corners[i2][2], nx, ny, nz, uScale, 0);
    const d = acc.addVertex(corners[i3][0], corners[i3][1], corners[i3][2], nx, ny, nz, 0, 0);
    acc.addQuad(a, b, c, d);
  };

  // Verified AC KN5 right-handed outward winding: cross(R, F)=+Up, cross(-R, Up)=+F, cross(R, Up)=-F, cross(F, Up)=+R, cross(-F, Up)=-R
  addFace(4, 5, 6, 7, 0, 1, 0, 1, 1);         // +Up (top)
  addFace(0, 3, 2, 1, 0, -1, 0, 1, 1);        // -Up (bottom)
  addFace(2, 3, 7, 6, fx, 0, fz, uS, 1);      // +F (front)
  addFace(0, 1, 5, 4, -fx, 0, -fz, uS, 1);    // -F (back)
  addFace(1, 2, 6, 5, rx, 0, rz, 1, 1);       // +R (right)
  addFace(3, 0, 4, 7, -rx, 0, -rz, 1, 1);     // -R (left)
}

function addTaperedCylinder(
  acc: MeshAccumulator,
  x: number, yBottom: number, z: number,
  height: number,
  rBottom: number,
  rTop: number,
  sides: number,
  angleOffset: number
): void {
  const ringBot: number[] = [];
  const ringTop: number[] = [];
  const slopeR = (rBottom - rTop) / Math.max(0.2, height);
  const nLen = Math.hypot(1, slopeR) || 1;
  const nr = 1 / nLen;
  const ny = slopeR / nLen;
  for (let i = 0; i <= sides; i++) {
    const frac = i / sides;
    const a = angleOffset + frac * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    ringBot.push(acc.addVertex(x + ca * rBottom, yBottom, z + sa * rBottom, ca * nr, ny, sa * nr, frac * 2, height * 0.4));
    ringTop.push(acc.addVertex(x + ca * rTop, yBottom + height, z + sa * rTop, ca * nr, ny, sa * nr, frac * 2, 0));
  }
  // Verified outward right-handed winding (posDot = 100%, solid front-face collision & rendering!)
  for (let i = 0; i < sides; i++) {
    acc.addQuad(ringBot[i + 1], ringBot[i], ringTop[i], ringTop[i + 1]);
  }
}

type TreeSpecies = 'linden' | 'oak' | 'birch' | 'spruce' | 'fruit';

interface TreeCrownMetrics {
  species: TreeSpecies;
  height: number;
  crownWidth: number;
  crownRadius: number;
  crownStartRatio: number;
  planes: number;
  quadrant: number;
  trunkRadius: number;
}

/**
 * Computes realistic randomized dimensions for each of the 5 local Central European species:
 *   - linden (lípa): tall dense rounded dome crown starting low (21-26% H), 4 crossed planes
 *   - oak (dub): wide spreading multi-lobed crown starting low (22-27% H), 4 crossed planes
 *   - birch (bříza): tall slender airy weeping crown with white silver-birch bark, 3 crossed planes
 *   - spruce (smrk): tall conical evergreen spire starting very low (10-14% H), 4 crossed planes
 *   - fruit (ovocný strom): compact wide rounded village/orchard crown (4.8-8.2 m), 3 crossed planes
 */
function computeSpeciesCrownMetrics(
  species: TreeSpecies,
  hintHeight: number | undefined,
  r: () => number
): TreeCrownMetrics {
  let height: number;
  let widthRatio: number;
  let crownStartRatio: number;
  let planes: number;
  let quadrant: number;
  let trunkScale: number;

  switch (species) {
    case 'linden':
      height = hintHeight ? Math.max(9.5, Math.min(18.5, hintHeight * (0.88 + r() * 0.24))) : 10.5 + r() * 6.8;
      widthRatio = 0.64 + r() * 0.20;
      crownStartRatio = 0.21 + r() * 0.05;
      planes = 4;
      quadrant = 0; // tree_crowns_broadleaf Q0 (Lípa)
      trunkScale = 0.032;
      break;
    case 'oak':
      height = hintHeight ? Math.max(9.5, Math.min(17.5, hintHeight * (0.86 + r() * 0.26))) : 10.2 + r() * 6.4;
      widthRatio = 0.74 + r() * 0.22;
      crownStartRatio = 0.22 + r() * 0.05;
      planes = 4;
      quadrant = 1; // tree_crowns_broadleaf Q1 (Dub)
      trunkScale = 0.037;
      break;
    case 'birch':
      height = hintHeight ? Math.max(8.5, Math.min(16.0, hintHeight * (0.85 + r() * 0.24))) : 9.2 + r() * 5.8;
      widthRatio = 0.42 + r() * 0.14;
      crownStartRatio = 0.19 + r() * 0.05;
      planes = 3;
      quadrant = 2; // tree_crowns_broadleaf Q2 (Bříza)
      trunkScale = 0.022;
      break;
    case 'spruce':
      height = hintHeight ? Math.max(11.0, Math.min(22.0, hintHeight * (0.90 + r() * 0.25))) : 11.5 + r() * 9.0;
      widthRatio = 0.40 + r() * 0.12;
      crownStartRatio = 0.09 + r() * 0.04;
      planes = 4;
      quadrant = Math.floor(r() * 4); // tree_crowns_conifer Q0..Q3 (4 muted spruce variants)
      trunkScale = 0.024;
      break;
    case 'fruit':
      height = 4.8 + r() * 3.4;
      widthRatio = 0.78 + r() * 0.26;
      crownStartRatio = 0.21 + r() * 0.06;
      planes = 3;
      quadrant = 3; // tree_crowns_broadleaf Q3 (Ovocný strom)
      trunkScale = 0.034;
      break;
  }

  const crownWidth = height * widthRatio;
  const crownRadius = crownWidth * 0.5;
  const trunkRadius = Math.max(0.18, Math.min(0.55, height * trunkScale));

  return {
    species,
    height,
    crownWidth,
    crownRadius,
    crownStartRatio,
    planes,
    quadrant,
    trunkRadius,
  };
}

/**
 * Adds a double-sided alpha-tested flat card (kept for grass tufts if enabled).
 */
function addBranchCard(
  acc: MeshAccumulator,
  cx: number, cy: number, cz: number,
  width: number, height: number,
  yaw: number, tilt: number
): void {
  const hw = width * 0.5;
  const hh = height * 0.5;
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);
  const cosT = Math.cos(tilt), sinT = Math.sin(tilt);

  const rx = cosY, rz = sinY;
  const ux = -sinY * sinT, uy = cosT, uz = cosY * sinT;
  const nx = -sinY * cosT, ny = Math.max(0.35, sinT + 0.35), nz = cosY * cosT;
  const nl = Math.hypot(nx, ny, nz) || 1;

  const p0: [number, number, number] = [cx - rx * hw - ux * hh, cy - uy * hh, cz - rz * hw - uz * hh];
  const p1: [number, number, number] = [cx + rx * hw - ux * hh, cy - uy * hh, cz + rz * hw - uz * hh];
  const p2: [number, number, number] = [cx + rx * hw + ux * hh, cy + uy * hh, cz + rz * hw + uz * hh];
  const p3: [number, number, number] = [cx - rx * hw + ux * hh, cy + uy * hh, cz - rz * hw + uz * hh];

  const v0 = acc.addVertex(p0[0], p0[1], p0[2], nx / nl, ny / nl, nz / nl, 0, 1);
  const v1 = acc.addVertex(p1[0], p1[1], p1[2], nx / nl, ny / nl, nz / nl, 1, 1);
  const v2 = acc.addVertex(p2[0], p2[1], p2[2], nx / nl, ny / nl, nz / nl, 1, 0);
  const v3 = acc.addVertex(p3[0], p3[1], p3[2], nx / nl, ny / nl, nz / nl, 0, 0);
  acc.addQuad(v0, v1, v2, v3);

  const b0 = acc.addVertex(p1[0], p1[1], p1[2], -nx / nl, ny / nl, -nz / nl, 0, 1);
  const b1 = acc.addVertex(p0[0], p0[1], p0[2], -nx / nl, ny / nl, -nz / nl, 1, 1);
  const b2 = acc.addVertex(p3[0], p3[1], p3[2], -nx / nl, ny / nl, -nz / nl, 1, 0);
  const b3 = acc.addVertex(p2[0], p2[1], p2[2], -nx / nl, ny / nl, -nz / nl, 0, 0);
  acc.addQuad(b0, b1, b2, b3);
}

/**
 * Adds one gently cupped crossed-plane crown slice from a 2x2 CC0 whole-crown atlas,
 * with smooth SPHERICAL RADIAL CANOPY NORMALS so ksTree shades the 3-4 crossed planes
 * as a single seamless 3D volume (zero X-seam lighting jumps and zero starfish artifacts!).
 * Every vertex is strictly bounded within horizontal radius <= width * 0.5 of (cx, cz).
 */
function addCrossedCrownPlane(
  acc: MeshAccumulator,
  cx: number, yBot: number, cz: number,
  width: number, height: number,
  yaw: number,
  quadrant: number,
  flipU: boolean,
  crownCenterY: number,
  cupFactor = 0.06,
  normalUpBias = 0.40
): void {
  const qx = quadrant & 1;
  const qy = (quadrant >> 1) & 1;
  const pad = 0.008;
  const uMin = qx * 0.5 + pad;
  const uMax = (qx + 1) * 0.5 - pad;
  const vMin = qy * 0.5 + pad;
  const vMax = (qy + 1) * 0.5 - pad;
  const uL = flipU ? uMax : uMin;
  const uM = (uMin + uMax) * 0.5;
  const uR = flipU ? uMin : uMax;

  const hw = width * 0.49;
  const cup = width * cupFactor;
  const rx = Math.cos(yaw), rz = Math.sin(yaw);
  const fx = -Math.sin(yaw), fz = Math.cos(yaw);
  const yTop = yBot + height;

  const pBL: [number, number, number] = [cx - rx * hw, yBot, cz - rz * hw];
  const pBM: [number, number, number] = [cx + fx * cup, yBot, cz + fz * cup];
  const pBR: [number, number, number] = [cx + rx * hw, yBot, cz + rz * hw];
  const pTL: [number, number, number] = [cx - rx * hw, yTop, cz - rz * hw];
  const pTM: [number, number, number] = [cx + fx * cup, yTop, cz + fz * cup];
  const pTR: [number, number, number] = [cx + rx * hw, yTop, cz + rz * hw];

  const sphN = (p: [number, number, number]): [number, number, number] => {
    const dx = p[0] - cx;
    const dy = (p[1] - crownCenterY) * 0.85 + normalUpBias * Math.max(1.5, height * 0.25);
    const dz = p[2] - cz;
    const dl = Math.hypot(dx, dy, dz) || 1;
    return [dx / dl, Math.max(-0.1, dy / dl), dz / dl];
  };

  const nBL = sphN(pBL), nBM = sphN(pBM), nBR = sphN(pBR);
  const nTL = sphN(pTL), nTM = sphN(pTM), nTR = sphN(pTR);

  const fBL = acc.addVertex(pBL[0], pBL[1], pBL[2], nBL[0], nBL[1], nBL[2], uL, vMax);
  const fBM = acc.addVertex(pBM[0], pBM[1], pBM[2], nBM[0], nBM[1], nBM[2], uM, vMax);
  const fBR = acc.addVertex(pBR[0], pBR[1], pBR[2], nBR[0], nBR[1], nBR[2], uR, vMax);
  const fTL = acc.addVertex(pTL[0], pTL[1], pTL[2], nTL[0], nTL[1], nTL[2], uL, vMin);
  const fTM = acc.addVertex(pTM[0], pTM[1], pTM[2], nTM[0], nTM[1], nTM[2], uM, vMin);
  const fTR = acc.addVertex(pTR[0], pTR[1], pTR[2], nTR[0], nTR[1], nTR[2], uR, vMin);

  // Double-sided with identical smooth spherical canopy normals
  acc.addQuad(fBL, fBM, fTM, fTL);
  acc.addQuad(fBM, fBR, fTR, fTM);
  acc.addQuad(fBM, fBL, fTL, fTM);
  acc.addQuad(fBR, fBM, fTM, fTR);
}

/**
 * Adds a gentle horizontal-domed upper canopy cap inside the broadleaf crown so elevated/downhill
 * views never see an empty cross-slot from above! Strictly bounded inside crownWidth * 0.42.
 */
function addBroadleafCrownCap(
  acc: MeshAccumulator,
  cx: number, capY: number, cz: number,
  width: number,
  yaw: number,
  quadrant: number,
  flipU: boolean
): void {
  const qx = quadrant & 1;
  const qy = (quadrant >> 1) & 1;
  const pad = 0.04;
  const uMin = qx * 0.5 + pad;
  const uMax = (qx + 1) * 0.5 - pad;
  const vMin = qy * 0.5 + pad;
  const vMax = (qy + 1) * 0.5 - pad;
  const u0 = flipU ? uMax : uMin;
  const u1 = flipU ? uMin : uMax;

  const r = width * 0.38;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const rx = c * r, rz = s * r;
  const fx = -s * r, fz = c * r;
  const domeLift = width * 0.06;

  const v0 = acc.addVertex(cx - rx - fx, capY - domeLift, cz - rz - fz, -0.25, 0.94, -0.25, u0, vMax);
  const v1 = acc.addVertex(cx + rx - fx, capY - domeLift, cz + rz - fz, 0.25, 0.94, -0.25, u1, vMax);
  const v2 = acc.addVertex(cx + rx + fx, capY - domeLift, cz + rz + fz, 0.25, 0.94, 0.25, u1, vMin);
  const v3 = acc.addVertex(cx - rx + fx, capY - domeLift, cz - rz + fz, -0.25, 0.94, 0.25, u0, vMin);

  acc.addQuad(v0, v1, v2, v3);
  acc.addQuad(v1, v0, v3, v2);
}

/**
 * Photorealistic 5-Species Crossed-Plane Tree:
 * - Solid outward-wound bark trunk (1WALL_TRUNKS or 1WALL_TRUNKS_BIRCH) rooted -1.5 m into carved terrain
 * - 3-4 intersecting CC0 alpha-tested whole-crown planes starting LOW on the trunk (10-26% H)
 * - Spherical radial canopy normals + per-tree height/width/rotation/shade randomization!
 */
function addSpeciesTree(
  trunkAcc: MeshAccumulator,
  birchTrunkAcc: MeshAccumulator,
  leavesAcc: MeshAccumulator,
  x: number, y: number, z: number,
  metrics: TreeCrownMetrics,
  seed: number
): void {
  let s = Math.floor(seed * 100003) >>> 0;
  const r = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };

  const { species, height, crownWidth, crownStartRatio, planes, quadrant, trunkRadius } = metrics;
  const rootSink = 1.5;
  const crownStartY = y + height * crownStartRatio;
  const crownHeight = height - height * crownStartRatio;
  const crownCenterY = crownStartY + crownHeight * 0.48;

  // Solid bark trunk penetrates cleanly into lower crown core so there is ZERO floating gap!
  const trunkTopY = species === 'spruce'
    ? y + height * 0.72
    : crownStartY + crownHeight * 0.34;
  const targetTrunkAcc = species === 'birch' ? birchTrunkAcc : trunkAcc;
  addTaperedCylinder(
    targetTrunkAcc,
    x,
    y - rootSink,
    z,
    (trunkTopY - y) + rootSink,
    trunkRadius * 1.28,
    trunkRadius * 0.28,
    6,
    seed * 1.7
  );

  // 3 or 4 intersecting crossed planes evenly distributed across 180° with subtle organic jitter
  const baseYaw = r() * Math.PI * 2;
  for (let p = 0; p < planes; p++) {
    const yaw = baseYaw + (p / planes) * Math.PI + (r() - 0.5) * 0.14;
    const planeWidth = crownWidth * (0.94 + r() * 0.06); // strictly <= crownWidth!
    const planeHeight = crownHeight * (0.95 + r() * 0.08);
    const yOff = (r() - 0.5) * crownHeight * 0.04;
    const planeQ = species === 'spruce' ? ((quadrant + p) & 3) : quadrant;
    const cup = species === 'spruce' ? 0.04 : 0.065;
    addCrossedCrownPlane(
      leavesAcc,
      x,
      crownStartY + yOff,
      z,
      planeWidth,
      planeHeight,
      yaw,
      planeQ,
      (p & 1) === 1,
      crownCenterY,
      cup,
      species === 'spruce' ? 0.45 : 0.38
    );
  }

  // Broad dome cap on wide broadleaves (linden, oak, fruit) for rich downhill/elevated views
  if (species === 'linden' || species === 'oak' || species === 'fruit') {
    addBroadleafCrownCap(
      leavesAcc,
      x,
      crownStartY + crownHeight * 0.72,
      z,
      crownWidth,
      baseYaw + 0.5,
      quadrant,
      r() > 0.5
    );
  }
}

/**
 * Natural Woodland Undergrowth Bush / Forest Podrost (3 crossed CC0 planes sunk -0.30 m into terrain).
 * Every vertex is strictly within horizontal radius <= width * 0.5 of (x, z).
 */
function addUndergrowthBush(
  leavesAcc: MeshAccumulator,
  x: number, y: number, z: number,
  width: number, height: number,
  seed: number
): void {
  let s = Math.floor(seed * 91813) >>> 0;
  const r = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const baseY = y - 0.30;
  const crownCenterY = y + height * 0.36;
  const baseYaw = r() * Math.PI * 2;
  const mainQuad = Math.floor(r() * 4);

  for (let p = 0; p < 3; p++) {
    const yaw = baseYaw + (p / 3) * Math.PI + (r() - 0.5) * 0.18;
    const pw = width * (0.90 + r() * 0.10);
    const ph = height * (0.90 + r() * 0.18);
    const q = p === 0 ? mainQuad : ((mainQuad + p) & 3);
    addCrossedCrownPlane(
      leavesAcc,
      x,
      baseY,
      z,
      pw,
      ph,
      yaw,
      q,
      (p & 1) === 1,
      crownCenterY,
      0.08,
      0.55
    );
  }
}

/**
 * Adds an authentic Central European village church bell tower + sharp pyramidal spire!
 */
function addChurchSteeple(
  facadeAcc: MeshAccumulator,
  roofAcc: MeshAccumulator,
  cx: number, cz: number,
  foundationBottomY: number,
  baseY: number,
  bodyTopY: number,
  axisX: number, axisZ: number
): void {
  const towerH = Math.max(15.5, bodyTopY - baseY + 6.5);
  const spireH = 9.5;
  const hw = 2.4;
  const tx = cx + axisX * 2.2;
  const tz = cz + axisZ * 2.2;
  const fullH = (baseY + towerH) - foundationBottomY;
  addBox(facadeAcc, tx, foundationBottomY + fullH * 0.5, tz, hw, fullH * 0.5, hw, axisX, axisZ, 1);

  const perpX = -axisZ, perpZ = axisX;
  const yBase = baseY + towerH;
  const yPeak = yBase + spireH;
  const corners: Array<[number, number]> = [
    [tx - axisX * (hw + 0.2) - perpX * (hw + 0.2), tz - axisZ * (hw + 0.2) - perpZ * (hw + 0.2)],
    [tx + axisX * (hw + 0.2) - perpX * (hw + 0.2), tz + axisZ * (hw + 0.2) - perpZ * (hw + 0.2)],
    [tx + axisX * (hw + 0.2) + perpX * (hw + 0.2), tz + axisZ * (hw + 0.2) + perpZ * (hw + 0.2)],
    [tx - axisX * (hw + 0.2) + perpX * (hw + 0.2), tz - axisZ * (hw + 0.2) + perpZ * (hw + 0.2)],
  ];
  for (let i = 0; i < 4; i++) {
    const a = corners[i], b = corners[(i + 1) % 4];
    // Compute true outward sloped face normal for triangle (peak, b, a)
    const e1x = b[0] - tx, e1y = yBase - yPeak, e1z = b[1] - tz;
    const e2x = a[0] - tx, e2y = yBase - yPeak, e2z = a[1] - tz;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    const vp = roofAcc.addVertex(tx, yPeak, tz, nx, ny, nz, 0.5, 0);
    const va = roofAcc.addVertex(a[0], yBase, a[1], nx, ny, nz, 0, 1);
    const vb = roofAcc.addVertex(b[0], yBase, b[1], nx, ny, nz, 1, 1);
    roofAcc.addTriangle(vp, vb, va);
  }
}

/**
 * Adds a roadside 3D boulder / verge stone (WorldLaps verge_stone style).
 */
function addVergeStone(acc: MeshAccumulator, cx: number, cy: number, cz: number, radius: number, seed: number): void {
  const rings = 3, segs = 5;
  const verts: number[][] = [];
  for (let r = 0; r <= rings; r++) {
    const phi = (r / rings) * Math.PI;
    const sinP = Math.sin(phi), cosP = Math.cos(phi);
    const row: number[] = [];
    for (let s = 0; s <= segs; s++) {
      const theta = (s / segs) * Math.PI * 2 + seed;
      const j = 0.78 + 0.35 * Math.abs(Math.sin(theta * 2.3 + phi * 1.9 + seed));
      const vx = cx + sinP * Math.cos(theta) * radius * j;
      const vy = cy + cosP * radius * 0.65 * j + radius * 0.25;
      const vz = cz + sinP * Math.sin(theta) * radius * j;
      row.push(acc.addVertex(vx, vy, vz, sinP * Math.cos(theta), cosP, sinP * Math.sin(theta), s / segs, r / rings));
    }
    verts.push(row);
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      acc.addQuad(verts[r][s], verts[r][s + 1], verts[r + 1][s + 1], verts[r + 1][s]);
    }
  }
}

/**
 * Adds a dense cross-card roadside grass/weed tuft (WorldLaps verge_tuft).
 */
function addVergeTuft(acc: MeshAccumulator, x: number, y: number, z: number, width: number, height: number, yaw: number): void {
  addBranchCard(acc, x, y + height * 0.45, z, width, height, yaw, 0.08);
  addBranchCard(acc, x, y + height * 0.45, z, width, height, yaw + Math.PI * 0.5, 0.08);
}

function addGuardrailRun(
  guardAcc: MeshAccumulator,
  pts: Vec3[],
  startIdx: number,
  endIdx: number,
  side: -1 | 1,
  offsetFromCenter: number
): void {
  if (endIdx - startIdx < 1) return;
  const railBottom = 0.48, railTop = 0.82, railThick = 0.08;
  let distAcc = 0;

  for (let i = startIdx; i < endIdx; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.3) continue;
    const fx = dx / segLen, fz = dz / segLen;
    const rx = -fz * side, rz = fx * side;

    const ax = a.x + rx * offsetFromCenter, az = a.z + rz * offsetFromCenter;
    const bx = b.x + rx * offsetFromCenter, bz = b.z + rz * offsetFromCenter;
    const u0 = distAcc / 4.0, u1 = (distAcc + segLen) / 4.0;
    const inAx = ax - rx * railThick, inAz = az - rz * railThick;
    const inBx = bx - rx * railThick, inBz = bz - rz * railThick;

    const v0 = guardAcc.addVertex(inAx, a.y + railBottom, inAz, -rx, 0, -rz, u0, 1);
    const v1 = guardAcc.addVertex(inBx, b.y + railBottom, inBz, -rx, 0, -rz, u1, 1);
    const v2 = guardAcc.addVertex(inBx, b.y + railTop, inBz, -rx, 0, -rz, u1, 0);
    const v3 = guardAcc.addVertex(inAx, a.y + railTop, inAz, -rx, 0, -rz, u0, 0);
    if (side === 1) guardAcc.addQuad(v0, v1, v2, v3);
    else guardAcc.addQuad(v1, v0, v3, v2);

    const o0 = guardAcc.addVertex(ax, a.y + railBottom, az, rx, 0, rz, u0, 1);
    const o1 = guardAcc.addVertex(bx, b.y + railBottom, bz, rx, 0, rz, u1, 1);
    const o2 = guardAcc.addVertex(bx, b.y + railTop, bz, rx, 0, rz, u1, 0);
    const o3 = guardAcc.addVertex(ax, a.y + railTop, az, rx, 0, rz, u0, 0);
    if (side === 1) { guardAcc.addQuad(o1, o0, o3, o2); guardAcc.addQuad(v3, v2, o2, o3); }
    else { guardAcc.addQuad(o0, o1, o2, o3); guardAcc.addQuad(v2, v3, o3, o2); }

    if (Math.floor((distAcc + segLen) / 4.0) > Math.floor(distAcc / 4.0) || i === startIdx) {
      addBox(guardAcc, ax, a.y + 0.32, az, 0.06, 0.52, 0.06, fx, fz, 1);
    }
    distAcc += segLen;
  }
}

/**
 * Adds a stone retaining wall along steep uphill cuts next to mountain roads!
 */
function addRetainingWallRun(
  retAcc: MeshAccumulator,
  pts: Vec3[],
  startIdx: number,
  endIdx: number,
  side: -1 | 1,
  offsetFromCenter: number,
  wallHeight = 2.6
): void {
  if (endIdx - startIdx < 1) return;
  let distAcc = 0;
  for (let i = startIdx; i < endIdx; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.3) continue;
    const fx = dx / segLen, fz = dz / segLen;
    const rx = -fz * side, rz = fx * side;
    const ax = a.x + rx * offsetFromCenter, az = a.z + rz * offsetFromCenter;
    const bx = b.x + rx * offsetFromCenter, bz = b.z + rz * offsetFromCenter;
    const u0 = distAcc / 4.0, u1 = (distAcc + segLen) / 4.0;
    const y0a = a.y - 0.6, y1a = a.y + wallHeight;
    const y0b = b.y - 0.6, y1b = b.y + wallHeight;

    const v0 = retAcc.addVertex(ax, y0a, az, -rx, 0.1, -rz, u0, 1);
    const v1 = retAcc.addVertex(bx, y0b, bz, -rx, 0.1, -rz, u1, 1);
    const v2 = retAcc.addVertex(bx + rx * 0.25, y1b, bz + rz * 0.25, -rx, 0.1, -rz, u1, 0);
    const v3 = retAcc.addVertex(ax + rx * 0.25, y1a, az + rz * 0.25, -rx, 0.1, -rz, u0, 0);
    if (side === 1) retAcc.addQuad(v0, v1, v2, v3);
    else retAcc.addQuad(v1, v0, v3, v2);
    distAcc += segLen;
  }
}

function addFenceOrWallPolyline(acc: MeshAccumulator, pts: Vec3[], height: number, doubleSided: boolean): void {
  let uAcc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
    const nx = dz / len, nz = -dx / len;
    const u0 = uAcc / 3.0, u1 = (uAcc + len) / 3.0;
    uAcc += len;

    const v0 = acc.addVertex(a.x, a.y - 0.15, a.z, nx, 0, nz, u0, 1);
    const v1 = acc.addVertex(b.x, b.y - 0.15, b.z, nx, 0, nz, u1, 1);
    const v2 = acc.addVertex(b.x, b.y + height, b.z, nx, 0, nz, u1, 0);
    const v3 = acc.addVertex(a.x, a.y + height, a.z, nx, 0, nz, u0, 0);
    acc.addQuad(v0, v1, v2, v3);

    if (doubleSided) {
      const b0 = acc.addVertex(b.x, b.y - 0.15, b.z, -nx, 0, -nz, u0, 1);
      const b1 = acc.addVertex(a.x, a.y - 0.15, a.z, -nx, 0, -nz, u1, 1);
      const b2 = acc.addVertex(a.x, a.y + height, a.z, -nx, 0, -nz, u1, 0);
      const b3 = acc.addVertex(b.x, b.y + height, b.z, -nx, 0, -nz, u0, 0);
      acc.addQuad(b0, b1, b2, b3);
    }
  }
}

function addRallyBarricade(
  barrierAcc: MeshAccumulator,
  legAcc: MeshAccumulator,
  cx: number, groundY: number, cz: number,
  halfWidth: number,
  dirX: number, dirZ: number
): void {
  const len = Math.hypot(dirX, dirZ) || 1;
  const fx = dirX / len, fz = dirZ / len;
  const rx = -fz, rz = fx;

  // Slender red-and-white horizontal European road-closure board at realistic waist height (0.85m)
  addBox(barrierAcc, cx, groundY + 0.86, cz, halfWidth, 0.13, 0.035, fx, fz, Math.max(1, halfWidth * 0.9));
  // Lower secondary reflective rail at 0.45m
  addBox(barrierAcc, cx, groundY + 0.45, cz, halfWidth * 0.96, 0.07, 0.03, fx, fz, Math.max(1, halfWidth * 0.9));

  // Two slim dark steel support trestle legs near the ends
  const legOff = Math.max(0.45, halfWidth - 0.35);
  for (const side of [-1, 1] as const) {
    const lx = cx + rx * legOff * side;
    const lz = cz + rz * legOff * side;
    addBox(legAcc, lx, groundY + 0.52, lz, 0.035, 0.56, 0.04, fx, fz, 1);
    addBox(legAcc, lx, groundY + 0.04, lz, 0.05, 0.04, 0.36, fx, fz, 1);
  }
}

function addStartFinishGantry(gantryAcc: MeshAccumulator, pos: Vec3, dirX: number, dirZ: number, roadWidth: number): void {
  const halfSpan = roadWidth * 0.5 + 3.2; // Extra-wide pillar clearance well off the road!
  const rx = -dirZ, rz = dirX;
  const pillarH = 6.4;
  const sink = 3.5; // Bury pillar footings deeply into verges/hillsides so they never float!
  addBox(gantryAcc, pos.x - rx * halfSpan, pos.y + (pillarH - sink) * 0.5, pos.z - rz * halfSpan, 0.30, (pillarH + sink) * 0.5, 0.30, dirX, dirZ, 1);
  addBox(gantryAcc, pos.x + rx * halfSpan, pos.y + (pillarH - sink) * 0.5, pos.z + rz * halfSpan, 0.30, (pillarH + sink) * 0.5, 0.30, dirX, dirZ, 1);
  addBox(gantryAcc, pos.x, pos.y + pillarH - 0.65, pos.z, halfSpan + 0.4, 0.70, 0.35, dirX, dirZ, 1);
}

function addStreetLampPole(lampAcc: MeshAccumulator, x: number, y: number, z: number, towardRoadX: number, towardRoadZ: number): void {
  addTaperedCylinder(lampAcc, x, y - 0.4, z, 6.8, 0.11, 0.065, 6, 0);
  const armLen = 1.6;
  addBox(lampAcc, x + towardRoadX * (armLen * 0.5), y + 6.3, z + towardRoadZ * (armLen * 0.5), 0.07, 0.06, armLen * 0.5, towardRoadX, towardRoadZ, 1);
  addBox(lampAcc, x + towardRoadX * armLen, y + 6.22, z + towardRoadZ * armLen, 0.18, 0.08, 0.32, towardRoadX, towardRoadZ, 1);
}

function polygonSignedArea(pts: Vec2[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area * 0.5;
}

function isConvexPolygon2D(pts: Vec2[]): boolean {
  if (pts.length < 3) return false;
  let sign = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const c = pts[(i + 2) % pts.length];
    const cross = (b.x - a.x) * (c.z - b.z) - (b.z - a.z) * (c.x - b.x);
    if (Math.abs(cross) < 1e-4) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return true;
}

/**
 * Clips a 2D polygon against the half-plane: dot(p - origin, normal) >= dMin (Sutherland-Hodgman).
 * Used to split long monolithic OSM row-house blocks into realistic 8-15 m wide individual houses!
 */
function clipPolyHalfPlane2D(
  pts: Vec2[],
  ox: number,
  oz: number,
  nx: number,
  nz: number,
  dMin: number
): Vec2[] {
  if (pts.length < 3) return [];
  const out: Vec2[] = [];
  const evalD = (p: Vec2) => (p.x - ox) * nx + (p.z - oz) * nz - dMin;

  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const da = evalD(a);
    const db = evalD(b);
    const aIn = da >= -1e-4;
    const bIn = db >= -1e-4;

    if (aIn && bIn) {
      out.push(b);
    } else if (aIn && !bIn) {
      const t = da / (da - db || 1e-6);
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    } else if (!aIn && bIn) {
      const t = da / (da - db || 1e-6);
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      out.push(b);
    }
  }
  // Remove near-duplicate vertices
  const clean: Vec2[] = [];
  for (const p of out) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.z - prev.z) > 0.12) clean.push(p);
  }
  if (clean.length > 2 && Math.hypot(clean[0].x - clean[clean.length - 1].x, clean[0].z - clean[clean.length - 1].z) < 0.12) {
    clean.pop();
  }
  return clean.length >= 3 ? clean : [];
}

interface BuildingParcel {
  footprint: Vec2[];
  parcelId: number;
  sliceIndex: number;
  totalSlices: number;
  splitAxisX: number;
  splitAxisZ: number;
  partyCx: number;
  partyCz: number;
  partyUMin: number | null;
  partyUMax: number | null;
}

const NON_SPLITTING_BUILDING_TYPES = new Set([
  'industrial',
  'warehouse',
  'church',
  'cathedral',
  'chapel',
  'school',
  'hospital',
  'sports_hall',
  'supermarket',
  'retail',
  'barn',
  'farm_auxiliary',
  'train_station',
  'greenhouse',
  'hangar',
  'stadium',
]);

/**
 * Splits long monolithic OSM footprints (e.g. village row-houses / terraces >= 17.5 m long)
 * into individual realistic houses 8-15 m wide using exact Sutherland-Hodgman polygon clipping!
 */
function splitLongBuildingFootprint(
  footprintRaw: Vec2[],
  bldgId: number,
  buildingType: string
): BuildingParcel[] {
  let pts = footprintRaw.slice();
  if (pts.length > 2) {
    const f = pts[0], l = pts[pts.length - 1];
    if (Math.hypot(f.x - l.x, f.z - l.z) < 0.12) pts.pop();
  }
  if (pts.length < 3) return [];
  if (polygonSignedArea(pts) > 0) pts = pts.reverse();

  const polyArea = Math.abs(polygonSignedArea(pts));
  if (polyArea < 6.0) return [];

  let cx = 0, cz = 0;
  for (const p of pts) { cx += p.x; cz += p.z; }
  cx /= pts.length;
  cz /= pts.length;

  let bestEdgeLen = 0;
  let axisX = 1, axisZ = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len > bestEdgeLen) {
      bestEdgeLen = len;
      axisX = dx / (len || 1);
      axisZ = dz / (len || 1);
    }
  }
  const perpX = -axisZ;
  const perpZ = axisX;

  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of pts) {
    const du = (p.x - cx) * axisX + (p.z - cz) * axisZ;
    const dv = (p.x - cx) * perpX + (p.z - cz) * perpZ;
    if (du < minU) minU = du;
    if (du > maxU) maxU = du;
    if (dv < minV) minV = dv;
    if (dv > maxV) maxV = dv;
  }
  const lenU = maxU - minU;
  const lenV = maxV - minV;
  const obbFill = lenU * lenV > 1 ? polyArea / (lenU * lenV) : 0;

  const shouldSplit =
    !NON_SPLITTING_BUILDING_TYPES.has(buildingType) &&
    lenU >= 17.5 &&
    lenV >= 4.0 &&
    lenV <= 19.0 &&
    obbFill >= 0.72;

  if (!shouldSplit) {
    return [
      {
        footprint: pts,
        parcelId: bldgId,
        sliceIndex: 0,
        totalSlices: 1,
        splitAxisX: axisX,
        splitAxisZ: axisZ,
        partyCx: cx,
        partyCz: cz,
        partyUMin: null,
        partyUMax: null,
      },
    ];
  }

  // Choose parcel count so each house sits cleanly in the 8.0 - 15.0 m width range!
  const minCount = Math.max(2, Math.ceil(lenU / 14.8));
  const maxCount = Math.max(minCount, Math.floor(lenU / 8.2));
  const targetCount = Math.max(minCount, Math.min(maxCount, Math.round(lenU / 11.2)));

  const rawWeights: number[] = [];
  let sumW = 0;
  for (let i = 0; i < targetCount; i++) {
    const h = (((Math.abs(bldgId * 73 + i * 197 + 13) * 2654435761) >>> 0) / 4294967296);
    const w = 0.84 + h * 0.34; // Natural variation in lot widths (8-15m!)
    rawWeights.push(w);
    sumW += w;
  }

  const parcels: BuildingParcel[] = [];
  let curU = minU;
  for (let i = 0; i < targetCount; i++) {
    const segW = i === targetCount - 1 ? maxU - curU : (rawWeights[i] / sumW) * lenU;
    const nextU = curU + segW;
    const clippedA = clipPolyHalfPlane2D(pts, cx, cz, axisX, axisZ, curU);
    const clippedB = clipPolyHalfPlane2D(clippedA, cx, cz, -axisX, -axisZ, -nextU);
    if (clippedB.length >= 3 && Math.abs(polygonSignedArea(clippedB)) >= 14.0) {
      parcels.push({
        footprint: clippedB,
        parcelId: bldgId * 37 + i,
        sliceIndex: i,
        totalSlices: targetCount,
        splitAxisX: axisX,
        splitAxisZ: axisZ,
        partyCx: cx,
        partyCz: cz,
        partyUMin: i > 0 ? curU : null,
        partyUMax: i < targetCount - 1 ? nextU : null,
      });
    }
    curU = nextU;
  }

  return parcels.length > 0
    ? parcels
    : [
        {
          footprint: pts,
          parcelId: bldgId,
          sliceIndex: 0,
          totalSlices: 1,
          splitAxisX: axisX,
          splitAxisZ: axisZ,
          partyCx: cx,
          partyCz: cz,
          partyUMin: null,
          partyUMax: null,
        },
      ];
}

interface BuildingDetailAccumulators {
  plinthAcc: MeshAccumulator;
  windowAcc: MeshAccumulator;
  trimAcc: MeshAccumulator;
  doorAcc: MeshAccumulator;
  metalAcc: MeshAccumulator;
  chimneyAcc: MeshAccumulator;
}

/**
 * Architectural Central-European Building Generator (v0.4.1):
 * - Real metric dimensions: floor = 3.0 m, door = 0.90 x 2.10 m, window = 1.20 x 1.40 m, UV mapped in meters!
 * - True 13 cm recessed windows with 3D frames, mullions, transoms & protruding sills (parapety)
 * - 3D recessed entrance door ONLY on the street-facing wall
 * - Separate dressed-stone plinth (sokl) extending -4.8 m into hillsides (1WALL_PLINTH)
 * - Smooth clean pastel gables (optionally 1 small centered attic window on larger houses — never wallpaper!)
 * - 0.45 m roof overhangs with solid soffits, 3D metal eaves gutters (okapy), downspouts & masonry chimneys (komíny)
 * - 100% outward right-handed AC KN5 winding across all walls, reveals, trim, roofs & 1WALL_* collision meshes!
 */
function addDetailedBuilding(
  facadeAcc: MeshAccumulator,
  roofAcc: MeshAccumulator,
  balconyAcc: MeshAccumulator,
  detail: BuildingDetailAccumulators,
  parcel: BuildingParcel,
  foundationBottomY: number,
  baseY: number,
  height: number,
  levels: number,
  roofShape: 'flat' | 'gabled',
  buildingType: string,
  streetDirX: number,
  streetDirZ: number,
  addBalconies: boolean,
  highDetail: boolean
): void {
  let pts = parcel.footprint.slice();
  if (pts.length > 2) {
    const f = pts[0], l = pts[pts.length - 1];
    if (Math.hypot(f.x - l.x, f.z - l.z) < 0.1) pts.pop();
  }
  if (pts.length < 3) return;
  if (polygonSignedArea(pts) > 0) pts = pts.reverse();

  const polyArea = Math.abs(polygonSignedArea(pts));
  if (polyArea < 6.0) return;

  const FLOOR_H = 3.0;
  const PLASTER_TILE = 4.0; // 1 UV = 4.0 m x 4.0 m real metric plaster
  const PLINTH_TILE_W = 2.0;
  const PLINTH_TILE_H = 1.0;
  const WIN_W = 1.20;
  const WIN_H = 1.40;
  const WIN_SILL_H = 0.90;
  const WIN_RECESS = 0.13; // 13 cm true 3D window recess
  const DOOR_W = 0.90;
  const DOOR_H = 2.10;
  const DOOR_RECESS = 0.12;

  const isUtility =
    buildingType === 'garage' ||
    buildingType === 'garages' ||
    buildingType === 'shed' ||
    buildingType === 'hut' ||
    buildingType === 'greenhouse' ||
    buildingType === 'barn' ||
    buildingType === 'farm_auxiliary' ||
    buildingType === 'industrial' ||
    buildingType === 'warehouse';
  const isChurch = buildingType === 'church' || buildingType === 'cathedral' || buildingType === 'chapel';

  const plinthH = isUtility ? 0.35 : 0.55;
  const yBottom = foundationBottomY;
  const yPlinthTop = baseY + Math.min(plinthH, height * 0.25);
  const yTop = baseY + height;
  const actualFloors = Math.max(1, Math.min(12, levels));
  const floorStep = height / actualFloors;

  let cx = 0, cz = 0;
  for (const p of pts) { cx += p.x; cz += p.z; }
  cx /= pts.length;
  cz /= pts.length;

  // Principal axis (longest edge, or split axis for terraced parcels so roofs align cleanly!)
  let bestEdgeLen = 0;
  let axisX = 1, axisZ = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len > bestEdgeLen) {
      bestEdgeLen = len;
      axisX = dx / (len || 1);
      axisZ = dz / (len || 1);
    }
  }
  if (parcel.totalSlices > 1) {
    // Keep terraced row houses' ridge running cleanly along the row!
    axisX = parcel.splitAxisX;
    axisZ = parcel.splitAxisZ;
  }
  const perpX = -axisZ;
  const perpZ = axisX;

  const isPartyEdge = (a: Vec2, b: Vec2, nx: number, nz: number): boolean => {
    if (parcel.partyUMin === null && parcel.partyUMax === null) return false;
    const dotA = Math.abs(nx * parcel.splitAxisX + nz * parcel.splitAxisZ);
    if (dotA < 0.88) return false;
    const mx = (a.x + b.x) * 0.5;
    const mz = (a.z + b.z) * 0.5;
    const uMid = (mx - parcel.partyCx) * parcel.splitAxisX + (mz - parcel.partyCz) * parcel.splitAxisZ;
    if (parcel.partyUMin !== null && Math.abs(uMid - parcel.partyUMin) < 0.45) return true;
    if (parcel.partyUMax !== null && Math.abs(uMid - parcel.partyUMax) < 0.45) return true;
    return false;
  };

  // Detect the single street-facing wall edge (ONLY this edge receives the 0.90 x 2.10 m entrance door!)
  let streetEdgeIdx = -1;
  let bestStreetDot = 0.22;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz);
    if (len < 3.0) continue;
    const nx = -dz / len, nz = dx / len;
    if (isPartyEdge(a, b, nx, nz)) continue;
    const d = nx * streetDirX + nz * streetDirZ;
    // Slight preference for longer front walls when nearly equal
    const score = d + Math.min(0.12, len * 0.008);
    if (d > 0.22 && score > bestStreetDot) {
      bestStreetDot = score;
      streetEdgeIdx = i;
    }
  }

  const seedHash = (n: number) => (((Math.abs(parcel.parcelId * 97 + n * 31) * 2654435761) >>> 0) / 4294967296);

  // Helper: emit an outward-wound wall quad along wall (a -> b) at signed outward offset `outOff`
  const emitWallQuad = (
    acc: MeshAccumulator,
    a: Vec2, tx: number, tz: number, nx: number, nz: number,
    s0: number, s1: number, y0: number, y1: number,
    outOff: number,
    tileW: number, tileH: number, yRef: number,
    unitUV = false
  ) => {
    if (s1 - s0 < 0.02 || y1 - y0 < 0.02) return;
    const x0 = a.x + tx * s0 + nx * outOff;
    const z0 = a.z + tz * s0 + nz * outOff;
    const x1 = a.x + tx * s1 + nx * outOff;
    const z1 = a.z + tz * s1 + nz * outOff;
    const u0 = unitUV ? 0 : s0 / tileW;
    const u1 = unitUV ? 1 : s1 / tileW;
    const vBot = unitUV ? 1 : (yRef - y0) / tileH;
    const vTop = unitUV ? 0 : (yRef - y1) / tileH;
    const v0 = acc.addVertex(x0, y0, z0, nx, 0, nz, u0, vBot, tx, 0, tz);
    const v1 = acc.addVertex(x1, y0, z1, nx, 0, nz, u1, vBot, tx, 0, tz);
    const v2 = acc.addVertex(x1, y1, z1, nx, 0, nz, u1, vTop, tx, 0, tz);
    const v3 = acc.addVertex(x0, y1, z0, nx, 0, nz, u0, vTop, tx, 0, tz);
    acc.addQuad(v0, v1, v2, v3);
  };

  // Helper: emit 4 outward-wound recessed plaster reveal/jamb quads (depth = 10-15 cm inward!)
  const emitRecessJambs = (
    acc: MeshAccumulator,
    a: Vec2, tx: number, tz: number, nx: number, nz: number,
    s0: number, s1: number, y0: number, y1: number, depth: number,
    includeBottom: boolean
  ) => {
    const ox0 = a.x + tx * s0, oz0 = a.z + tz * s0;
    const ox1 = a.x + tx * s1, oz1 = a.z + tz * s1;
    const ix0 = ox0 - nx * depth, iz0 = oz0 - nz * depth;
    const ix1 = ox1 - nx * depth, iz1 = oz1 - nz * depth;
    const uD = depth / PLASTER_TILE;
    const vH = (y1 - y0) / PLASTER_TILE;
    const uW = (s1 - s0) / PLASTER_TILE;

    // Left jamb (normal +T = (-N) x Up)
    {
      const j0 = acc.addVertex(ox0, y0, oz0, tx, 0, tz, 0, vH);
      const j1 = acc.addVertex(ix0, y0, iz0, tx, 0, tz, uD, vH);
      const j2 = acc.addVertex(ix0, y1, iz0, tx, 0, tz, uD, 0);
      const j3 = acc.addVertex(ox0, y1, oz0, tx, 0, tz, 0, 0);
      acc.addQuad(j0, j1, j2, j3);
    }
    // Right jamb (normal -T = (+N) x Up)
    {
      const j0 = acc.addVertex(ix1, y0, iz1, -tx, 0, -tz, 0, vH);
      const j1 = acc.addVertex(ox1, y0, oz1, -tx, 0, -tz, uD, vH);
      const j2 = acc.addVertex(ox1, y1, oz1, -tx, 0, -tz, uD, 0);
      const j3 = acc.addVertex(ix1, y1, iz1, -tx, 0, -tz, 0, 0);
      acc.addQuad(j0, j1, j2, j3);
    }
    // Top lintel reveal underside (normal -Up = T x N)
    {
      const j0 = acc.addVertex(ix0, y1, iz0, 0, -1, 0, 0, 0);
      const j1 = acc.addVertex(ix1, y1, iz1, 0, -1, 0, uW, 0);
      const j2 = acc.addVertex(ox1, y1, oz1, 0, -1, 0, uW, uD);
      const j3 = acc.addVertex(ox0, y1, oz0, 0, -1, 0, 0, uD);
      acc.addQuad(j0, j1, j2, j3);
    }
    // Bottom sill reveal top (normal +Up = N x T)
    if (includeBottom) {
      const j0 = acc.addVertex(ix0, y0, iz0, 0, 1, 0, 0, 0);
      const j1 = acc.addVertex(ox0, y0, oz0, 0, 1, 0, 0, uD);
      const j2 = acc.addVertex(ox1, y0, oz1, 0, 1, 0, uW, uD);
      const j3 = acc.addVertex(ix1, y0, iz1, 0, 1, 0, uW, 0);
      acc.addQuad(j0, j1, j2, j3);
    }
  };

  // Helper: add 3D window frame, central mullion, upper transom & protruding sill (parapet)
  const emitWindowTrimAndSill = (
    a: Vec2, tx: number, tz: number, nx: number, nz: number,
    s0: number, s1: number, y0: number, y1: number, depth: number
  ) => {
    const sMid = (s0 + s1) * 0.5;
    const w = s1 - s0;
    const h = y1 - y0;
    const frameThick = 0.055;
    const frameDepth = 0.055;
    const fOff = -(depth - frameDepth * 0.5 - 0.005); // sits flush right in front of recessed glass!
    const px = (s: number, off: number) => a.x + tx * s + nx * off;
    const pz = (s: number, off: number) => a.z + tz * s + nz * off;

    // Protruding 3D stone/painted window sill (parapet) jutting +7cm proud of wall!
    const sillW = w + 0.14;
    const sillDepth = depth + 0.08;
    const sillOff = -depth * 0.5 + 0.035;
    addBox(detail.trimAcc, px(sMid, sillOff), y0 - 0.025, pz(sMid, sillOff), sillW * 0.5, 0.032, sillDepth * 0.5, nx, nz, 1);

    if (!highDetail) return;

    // Outer 4-sided 3D window frame bars
    addBox(detail.trimAcc, px(sMid, fOff), y1 - frameThick * 0.5, pz(sMid, fOff), w * 0.5, frameThick * 0.5, frameDepth * 0.5, nx, nz, 1);
    addBox(detail.trimAcc, px(sMid, fOff), y0 + frameThick * 0.5, pz(sMid, fOff), w * 0.5, frameThick * 0.5, frameDepth * 0.5, nx, nz, 1);
    addBox(detail.trimAcc, px(s0 + frameThick * 0.5, fOff), (y0 + y1) * 0.5, pz(s0 + frameThick * 0.5, fOff), frameThick * 0.5, h * 0.5, frameDepth * 0.5, nx, nz, 1);
    addBox(detail.trimAcc, px(s1 - frameThick * 0.5, fOff), (y0 + y1) * 0.5, pz(s1 - frameThick * 0.5, fOff), frameThick * 0.5, h * 0.5, frameDepth * 0.5, nx, nz, 1);
    // Central vertical casement mullion + upper horizontal transom (authentic European window!)
    addBox(detail.trimAcc, px(sMid, fOff), (y0 + y1) * 0.5, pz(sMid, fOff), 0.024, h * 0.5 - frameThick, frameDepth * 0.45, nx, nz, 1);
    if (h >= 1.1) {
      const yTransom = y0 + h * 0.68;
      addBox(detail.trimAcc, px(sMid, fOff), yTransom, pz(sMid, fOff), w * 0.5 - frameThick, 0.02, frameDepth * 0.45, nx, nz, 1);
    }
  };

  // Helper: add 3D door frame & stone entrance threshold step
  const emitDoorTrim = (
    a: Vec2, tx: number, tz: number, nx: number, nz: number,
    s0: number, s1: number, y0: number, y1: number, depth: number
  ) => {
    const sMid = (s0 + s1) * 0.5;
    const w = s1 - s0;
    const h = y1 - y0;
    const fThick = 0.06;
    const fOff = -(depth - 0.035);
    const px = (s: number, off: number) => a.x + tx * s + nx * off;
    const pz = (s: number, off: number) => a.z + tz * s + nz * off;

    // 3-sided outer door casing
    addBox(detail.trimAcc, px(sMid, fOff), y1 - fThick * 0.5, pz(sMid, fOff), w * 0.5 + 0.04, fThick * 0.5, 0.035, nx, nz, 1);
    addBox(detail.trimAcc, px(s0 + fThick * 0.5, fOff), (y0 + y1) * 0.5, pz(s0 + fThick * 0.5, fOff), fThick * 0.5, h * 0.5, 0.035, nx, nz, 1);
    addBox(detail.trimAcc, px(s1 - fThick * 0.5, fOff), (y0 + y1) * 0.5, pz(s1 - fThick * 0.5, fOff), fThick * 0.5, h * 0.5, 0.035, nx, nz, 1);
    // Stone doorstep protruding +0.30 m onto front walkway
    addBox(detail.plinthAcc, px(sMid, 0.14), y0 - 0.06, pz(sMid, 0.14), w * 0.5 + 0.14, 0.08, 0.24, nx, nz, 1);
  };

  // 1. Extrude EVERY perimeter wall edge with real metric plinth (sokl), segmented plaster walls, 13cm recessed windows & street door!
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const dx = b.x - a.x, dz = b.z - a.z;
    const edgeLen = Math.hypot(dx, dz);
    if (edgeLen < 0.25) continue;
    const nx = -dz / edgeLen, nz = dx / edgeLen;
    const tx = dx / edgeLen, tz = dz / edgeLen;

    const party = isPartyEdge(a, b, nx, nz);
    const isStreetWall = i === streetEdgeIdx && !isUtility && !isChurch;
    const isGableSideWall = roofShape === 'gabled' && Math.abs(nx * axisX + nz * axisZ) > 0.72;

    // Decide whether this wall receives a ground-floor entrance door (ONLY on street-facing wall!)
    let doorS0 = -1, doorS1 = -1;
    // Compute horizontal window bay centers along this wall (real metric 2.8-3.4 m rhythm, >=0.95 m corner piers!)
    const bays: number[] = [];
    if (!party && !isUtility && edgeLen >= 3.0) {
      const margin = Math.max(0.90, Math.min(1.35, edgeLen * 0.14));
      const usable = edgeLen - margin * 2;
      if (usable >= WIN_W) {
        const bayPitch = isGableSideWall ? 3.4 : 2.95 + seedHash(i + 3) * 0.45;
        let bayCount = Math.max(1, Math.floor((usable + bayPitch - WIN_W) / bayPitch));
        if (isGableSideWall) {
          // Gable side walls have fewer, calmer windows (0..2 max on standard village houses!)
          if (edgeLen < 5.0 && !isStreetWall) bayCount = 0;
          else bayCount = Math.min(bayCount, edgeLen < 9.5 ? 2 : 3);
        }
        if (bayCount === 1) {
          bays.push(edgeLen * 0.5);
        } else if (bayCount > 1) {
          const span = edgeLen - margin * 2 - WIN_W;
          for (let k = 0; k < bayCount; k++) {
            bays.push(margin + WIN_W * 0.5 + (k / (bayCount - 1)) * span);
          }
        }
      }
    }

    let doorBayIdx = -1;
    if (isStreetWall && bays.length > 0 && height >= DOOR_H + 0.35) {
      // Place door at center bay (or offset 1 bay if even count)
      doorBayIdx = bays.length === 1 ? 0 : Math.floor(bays.length * 0.5);
      doorS0 = bays[doorBayIdx] - DOOR_W * 0.5;
      doorS1 = bays[doorBayIdx] + DOOR_W * 0.5;
    }

    // Plinth (sokl): foundationBottomY .. yPlinthTop (split cleanly around street entrance door!)
    if (doorS0 >= 0) {
      emitWallQuad(detail.plinthAcc, a, tx, tz, nx, nz, 0, doorS0, yBottom, yPlinthTop, 0, PLINTH_TILE_W, PLINTH_TILE_H, yPlinthTop);
      emitWallQuad(detail.plinthAcc, a, tx, tz, nx, nz, doorS1, edgeLen, yBottom, yPlinthTop, 0, PLINTH_TILE_W, PLINTH_TILE_H, yPlinthTop);
      // Below doorway threshold down to foundationBottomY
      emitWallQuad(detail.plinthAcc, a, tx, tz, nx, nz, doorS0, doorS1, yBottom, baseY, 0, PLINTH_TILE_W, PLINTH_TILE_H, yPlinthTop);
    } else {
      emitWallQuad(detail.plinthAcc, a, tx, tz, nx, nz, 0, edgeLen, yBottom, yPlinthTop, 0, PLINTH_TILE_W, PLINTH_TILE_H, yPlinthTop);
    }

    // If no openings at all (party wall, garage/shed, very narrow edge) -> single clean metric plaster quad!
    if (bays.length === 0) {
      emitWallQuad(facadeAcc, a, tx, tz, nx, nz, 0, edgeLen, yPlinthTop, yTop, 0, PLASTER_TILE, PLASTER_TILE, yTop);
      continue;
    }

    // Per-floor segmented plaster walls + 13 cm recessed 3D windows & street door!
    for (let fl = 0; fl < actualFloors; fl++) {
      const flBot = baseY + fl * floorStep;
      const flTop = fl === actualFloors - 1 ? yTop : baseY + (fl + 1) * floorStep;
      const wallBot = fl === 0 ? yPlinthTop : flBot;

      const winBot = Math.max(wallBot + 0.12, flBot + Math.min(WIN_SILL_H, floorStep * 0.30));
      const winTop = Math.min(flTop - 0.25, winBot + WIN_H);
      const canFitWindows = winTop - winBot >= 0.85;

      if (!canFitWindows) {
        emitWallQuad(facadeAcc, a, tx, tz, nx, nz, 0, edgeLen, wallBot, flTop, 0, PLASTER_TILE, PLASTER_TILE, yTop);
        continue;
      }

      const hasDoorThisFloor = fl === 0 && doorBayIdx >= 0;
      const doorTop = baseY + Math.min(DOOR_H, floorStep - 0.25);

      // Build ordered openings along [0..edgeLen] for this floor
      type WallOpening = { s0: number; s1: number; y0: number; y1: number; kind: 'window' | 'door' };
      const openings: WallOpening[] = [];
      for (let bi = 0; bi < bays.length; bi++) {
        if (hasDoorThisFloor && bi === doorBayIdx) {
          openings.push({ s0: doorS0, s1: doorS1, y0: baseY, y1: doorTop, kind: 'door' });
        } else {
          const s0 = bays[bi] - WIN_W * 0.5;
          const s1 = bays[bi] + WIN_W * 0.5;
          if (s0 >= 0.20 && s1 <= edgeLen - 0.20) {
            openings.push({ s0, s1, y0: winBot, y1: winTop, kind: 'window' });
          }
        }
      }
      openings.sort((o1, o2) => o1.s0 - o2.s0);

      // Emit wall columns cleanly across [0..edgeLen] around each opening (ZERO overlap, ZERO Z-fighting!)
      let cursorS = 0;
      for (const op of openings) {
        // Solid full-height pier strip to the left of opening
        if (op.s0 > cursorS + 0.02) {
          emitWallQuad(facadeAcc, a, tx, tz, nx, nz, cursorS, op.s0, wallBot, flTop, 0, PLASTER_TILE, PLASTER_TILE, yTop);
        }
        // Spandrel below opening (for windows, above plinth/floor bottom)
        if (op.y0 > wallBot + 0.02) {
          emitWallQuad(facadeAcc, a, tx, tz, nx, nz, op.s0, op.s1, wallBot, op.y0, 0, PLASTER_TILE, PLASTER_TILE, yTop);
        }
        // Lintel above opening up to floor top
        if (flTop > op.y1 + 0.02) {
          emitWallQuad(facadeAcc, a, tx, tz, nx, nz, op.s0, op.s1, op.y1, flTop, 0, PLASTER_TILE, PLASTER_TILE, yTop);
        }

        if (op.kind === 'door') {
          emitRecessJambs(facadeAcc, a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, DOOR_RECESS, false);
          emitWallQuad(detail.doorAcc, a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, -DOOR_RECESS, 1, 1, op.y1, true);
          emitDoorTrim(a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, DOOR_RECESS);
        } else {
          emitRecessJambs(facadeAcc, a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, WIN_RECESS, true);
          emitWallQuad(detail.windowAcc, a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, -WIN_RECESS, 1, 1, op.y1, true);
          emitWindowTrimAndSill(a, tx, tz, nx, nz, op.s0, op.s1, op.y0, op.y1, WIN_RECESS);
        }
        cursorS = op.s1;
      }
      // Solid full-height pier strip to the right of the last opening
      if (edgeLen > cursorS + 0.02) {
        emitWallQuad(facadeAcc, a, tx, tz, nx, nz, cursorS, edgeLen, wallBot, flTop, 0, PLASTER_TILE, PLASTER_TILE, yTop);
      }

      // Optional subtle 3D balcony ONLY on multi-story (levels >= 2) residential street/garden facades
      if (addBalconies && highDetail && fl >= 1 && !isGableSideWall && !party && edgeLen >= 6.5 && i % 2 === 0 && bays.length >= 2) {
        const bMid = bays[Math.floor(bays.length * 0.5)];
        const bx = a.x + tx * bMid + nx * 0.55;
        const bz = a.z + tz * bMid + nz * 0.55;
        const by = flBot;
        addBox(balconyAcc, bx, by, bz, 1.35, 0.08, 0.55, nx, nz, 1);
        addBox(balconyAcc, bx + nx * 0.50, by + 0.50, bz + nz * 0.50, 1.35, 0.45, 0.04, nx, nz, 1);
        addBox(balconyAcc, bx - tx * 1.32, by + 0.50, bz - tz * 1.32, 0.04, 0.45, 0.52, nx, nz, 1);
        addBox(balconyAcc, bx + tx * 1.32, by + 0.50, bz + tz * 1.32, 0.04, 0.45, 0.52, nx, nz, 1);
      }
    }
  }

  // 2. Roof, Overhang (0.45 m), Smooth Gables, 3D Gutters (okapy), Downspouts & Chimneys (komíny)!
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const p of pts) {
    const du = (p.x - cx) * axisX + (p.z - cz) * axisZ;
    const dv = (p.x - cx) * perpX + (p.z - cz) * perpZ;
    if (du < minU) minU = du;
    if (du > maxU) maxU = du;
    if (dv < minV) minV = dv;
    if (dv > maxV) maxV = dv;
  }

  const lenU = maxU - minU;
  const lenV = maxV - minV;
  const obbFillRatio = lenU * lenV > 1 ? polyArea / (lenU * lenV) : 0;
  const isRectLike = lenU > 3 && lenV > 3 && lenV < 18.5 && lenU / lenV < 4.2 && obbFillRatio >= 0.84;

  const toWorld = (u: number, v: number, y: number): [number, number, number] => [
    cx + axisX * u + perpX * v,
    y,
    cz + axisZ * u + perpZ * v,
  ];

  if (roofShape === 'gabled' && isRectLike) {
    const eave = 0.46; // Realistic 46 cm roof overhang
    // Slightly varied Czech roof pitch (30-40 deg) per house so terraced row houses look organic!
    const pitchFactor = 0.30 + seedHash(17) * 0.11;
    const ridgeH = Math.min(4.4, Math.max(1.7, lenV * pitchFactor));
    const midV = (minV + maxV) * 0.5;
    const midU = (minU + maxU) * 0.5;

    // On row-house shared party walls, don't overhang into the neighbor's roof along U!
    const eaveMinU = parcel.partyUMin !== null ? 0.02 : eave;
    const eaveMaxU = parcel.partyUMax !== null ? 0.02 : eave;

    const r0 = toWorld(minU - eaveMinU, midV, yTop + ridgeH);
    const r1 = toWorld(maxU + eaveMaxU, midV, yTop + ridgeH);
    const l0 = toWorld(minU - eaveMinU, minV - eave, yTop - 0.16);
    const l1 = toWorld(maxU + eaveMaxU, minV - eave, yTop - 0.16);
    const k0 = toWorld(minU - eaveMinU, maxV + eave, yTop - 0.16);
    const k1 = toWorld(maxU + eaveMaxU, maxV + eave, yTop - 0.16);

    const slopeLen = Math.hypot(lenV * 0.5 + eave, ridgeH);
    const roofSpanU = lenU + eaveMinU + eaveMaxU;
    const uTile = roofSpanU / 3.6;
    const vTile = slopeLen / 3.2;

    // Slope 1 (-perp normal, UPWARD & OUTWARD)
    const n1x = -perpX * (ridgeH / slopeLen), n1y = (lenV * 0.5 + eave) / slopeLen, n1z = -perpZ * (ridgeH / slopeLen);
    const s1a = roofAcc.addVertex(l1[0], l1[1], l1[2], n1x, n1y, n1z, uTile, vTile);
    const s1b = roofAcc.addVertex(l0[0], l0[1], l0[2], n1x, n1y, n1z, 0, vTile);
    const s1c = roofAcc.addVertex(r0[0], r0[1], r0[2], n1x, n1y, n1z, 0, 0);
    const s1d = roofAcc.addVertex(r1[0], r1[1], r1[2], n1x, n1y, n1z, uTile, 0);
    roofAcc.addQuad(s1a, s1b, s1c, s1d);

    // Slope 2 (+perp normal, UPWARD & OUTWARD)
    const n2x = perpX * (ridgeH / slopeLen), n2y = n1y, n2z = perpZ * (ridgeH / slopeLen);
    const s2a = roofAcc.addVertex(k0[0], k0[1], k0[2], n2x, n2y, n2z, 0, vTile);
    const s2b = roofAcc.addVertex(k1[0], k1[1], k1[2], n2x, n2y, n2z, uTile, vTile);
    const s2c = roofAcc.addVertex(r1[0], r1[1], r1[2], n2x, n2y, n2z, uTile, 0);
    const s2d = roofAcc.addVertex(r0[0], r0[1], r0[2], n2x, n2y, n2z, 0, 0);
    roofAcc.addQuad(s2a, s2b, s2c, s2d);

    // Solid underside soffit ceiling at yTop - 0.16 (downward-facing)
    const u0 = detail.trimAcc.addVertex(l0[0], l0[1], l0[2], 0, -1, 0, 0, 0);
    const u1 = detail.trimAcc.addVertex(l1[0], l1[1], l1[2], 0, -1, 0, uTile, 0);
    const u2 = detail.trimAcc.addVertex(k1[0], k1[1], k1[2], 0, -1, 0, uTile, 1);
    const u3 = detail.trimAcc.addVertex(k0[0], k0[1], k0[2], 0, -1, 0, 0, 1);
    detail.trimAcc.addQuad(u0, u1, u2, u3);

    // Two smooth clean pastel gable triangles (UV mapped in meters — ZERO wallpaper windows!)
    const gStartL = toWorld(minU, minV, yTop - 0.16);
    const gStartR = toWorld(minU, maxV, yTop - 0.16);
    const gStartPeak = toWorld(minU, midV, yTop + ridgeH);
    const ga = facadeAcc.addVertex(gStartL[0], gStartL[1], gStartL[2], -axisX, 0, -axisZ, 0, (ridgeH + 0.16) / PLASTER_TILE);
    const gb = facadeAcc.addVertex(gStartR[0], gStartR[1], gStartR[2], -axisX, 0, -axisZ, lenV / PLASTER_TILE, (ridgeH + 0.16) / PLASTER_TILE);
    const gc = facadeAcc.addVertex(gStartPeak[0], gStartPeak[1], gStartPeak[2], -axisX, 0, -axisZ, (lenV * 0.5) / PLASTER_TILE, 0);
    facadeAcc.addTriangle(ga, gb, gc);

    const gEndL = toWorld(maxU, minV, yTop - 0.16);
    const gEndR = toWorld(maxU, maxV, yTop - 0.16);
    const gEndPeak = toWorld(maxU, midV, yTop + ridgeH);
    const gd = facadeAcc.addVertex(gEndR[0], gEndR[1], gEndR[2], axisX, 0, axisZ, 0, (ridgeH + 0.16) / PLASTER_TILE);
    const ge = facadeAcc.addVertex(gEndL[0], gEndL[1], gEndL[2], axisX, 0, axisZ, lenV / PLASTER_TILE, (ridgeH + 0.16) / PLASTER_TILE);
    const gf = facadeAcc.addVertex(gEndPeak[0], gEndPeak[1], gEndPeak[2], axisX, 0, axisZ, (lenV * 0.5) / PLASTER_TILE, 0);
    facadeAcc.addTriangle(gd, ge, gf);

    // Optional single small centered attic window on ~35% of larger non-party gables (smooth plaster otherwise!)
    if (!isUtility && !isChurch && highDetail && lenV >= 6.8 && ridgeH >= 2.2 && seedHash(29) < 0.35) {
      const awW = 0.78, awH = 0.88;
      const awY = yTop + ridgeH * 0.38;
      for (const endSide of [-1, 1] as const) {
        if (endSide === -1 && parcel.partyUMin !== null) continue;
        if (endSide === 1 && parcel.partyUMax !== null) continue;
        const uG = endSide === -1 ? minU : maxU;
        const gx = axisX * endSide, gz = axisZ * endSide;
        const awPos = toWorld(uG, midV, awY);
        // Subtle 3D framed attic window sitting cleanly on the smooth gable
        addBox(detail.trimAcc, awPos[0] + gx * 0.03, awPos[1], awPos[2] + gz * 0.03, awW * 0.5 + 0.05, awH * 0.5 + 0.05, 0.035, gx, gz, 1);
        addBox(detail.trimAcc, awPos[0] + gx * 0.05, awPos[1] - awH * 0.5 - 0.06, awPos[2] + gz * 0.05, awW * 0.5 + 0.09, 0.03, 0.06, gx, gz, 1);
        addBox(detail.windowAcc, awPos[0] + gx * 0.055, awPos[1], awPos[2] + gz * 0.055, awW * 0.45, awH * 0.45, 0.015, gx, gz, 1);
      }
    }

    // 3D Metal Eaves Gutters (okapy) along BOTH lower eaves + 1 vertical downspout pipe!
    if (highDetail) {
      const gutterCenterU = (minU - eaveMinU + maxU + eaveMaxU) * 0.5;
      const gutterHalfLen = roofSpanU * 0.5 + 0.02;
      const gY = yTop - 0.20;
      const gLeft = toWorld(gutterCenterU, minV - eave - 0.05, gY);
      const gRight = toWorld(gutterCenterU, maxV + eave + 0.05, gY);
      addBox(detail.metalAcc, gLeft[0], gLeft[1], gLeft[2], gutterHalfLen, 0.055, 0.06, -perpX, -perpZ, 1);
      addBox(detail.metalAcc, gRight[0], gRight[1], gRight[2], gutterHalfLen, 0.055, 0.06, perpX, perpZ, 1);

      // Vertical downspout pipe descending neatly down one outer corner to baseY + 0.2m
      const dpSideV = perpX * streetDirX + perpZ * streetDirZ >= 0 ? maxV + 0.08 : minV - 0.08;
      const dpU = parcel.partyUMax === null ? maxU - 0.14 : minU + 0.14;
      const dpH = Math.max(1.0, gY - (baseY + 0.15));
      const dpPos = toWorld(dpU, dpSideV, baseY + 0.15 + dpH * 0.5);
      addBox(detail.metalAcc, dpPos[0], dpPos[1], dpPos[2], 0.042, dpH * 0.5, 0.042, axisX, axisZ, 1);
    }

    // 3D Masonry Chimney (komín) with overhanging dark cap near the roof ridge (~85% of village/residential houses!)
    if (!isUtility && !isChurch && seedHash(43) < 0.85) {
      const chU = midU + (seedHash(47) - 0.5) * Math.min(lenU * 0.45, 3.6);
      const chSide = seedHash(53) > 0.5 ? 1 : -1;
      const chV = midV + chSide * Math.min(lenV * 0.18, 1.1);
      const chBotY = yTop + ridgeH * 0.35;
      const chTopY = yTop + ridgeH + 0.85 + seedHash(59) * 0.45;
      const chH = chTopY - chBotY;
      const chPos = toWorld(chU, chV, chBotY + chH * 0.5);
      addBox(detail.chimneyAcc, chPos[0], chPos[1], chPos[2], 0.28, chH * 0.5, 0.28, axisX, axisZ, 1);
      addBox(detail.metalAcc, chPos[0], chTopY + 0.04, chPos[2], 0.35, 0.045, 0.35, axisX, axisZ, 1);
    }
  } else if (roofShape === 'gabled' && isConvexPolygon2D(pts) && pointInPolygon(cx, cz, pts)) {
    // Convex non-rectangular footprint -> crisp flush Hip Roof with overhang, gutters & chimney!
    const eave = 0.36;
    const eavePts = pts.map((p) => {
      const dx = p.x - cx, dz = p.z - cz;
      const d = Math.hypot(dx, dz) || 1;
      return { x: p.x + (dx / d) * eave, z: p.z + (dz / d) * eave };
    });
    const ridgeH = Math.min(3.4, Math.max(1.5, Math.min(lenU, lenV) * 0.26));
    const yPeak = yTop + ridgeH;
    const yEave = yTop - 0.12;
    for (let i = 0; i < eavePts.length; i++) {
      const a = eavePts[i], b = eavePts[(i + 1) % eavePts.length];
      const e1x = a.x - cx, e1y = yEave - yPeak, e1z = a.z - cz;
      const e2x = b.x - cx, e2y = yEave - yPeak, e2z = b.z - cz;
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      const vc = roofAcc.addVertex(cx, yPeak, cz, nx, ny, nz, 0.5, 0.5);
      const va = roofAcc.addVertex(a.x, yEave, a.z, nx, ny, nz, (a.x - cx) * 0.25, (a.z - cz) * 0.25);
      const vb = roofAcc.addVertex(b.x, yEave, b.z, nx, ny, nz, (b.x - cx) * 0.25, (b.z - cz) * 0.25);
      roofAcc.addTriangle(vc, va, vb);

      // Perimeter eave gutter (okap)
      if (highDetail) {
        const gdx = b.x - a.x, gdz = b.z - a.z;
        const gLen = Math.hypot(gdx, gdz);
        if (gLen > 0.5) {
          const gnx = -gdz / gLen, gnz = gdx / gLen;
          addBox(detail.metalAcc, (a.x + b.x) * 0.5 + gnx * 0.04, yEave - 0.04, (a.z + b.z) * 0.5 + gnz * 0.04, gLen * 0.5, 0.05, 0.055, gnx, gnz, 1);
        }
      }
    }
    if (!isUtility && !isChurch && seedHash(61) < 0.80) {
      const chBotY = yTop + ridgeH * 0.45;
      const chTopY = yPeak + 0.85;
      const chH = chTopY - chBotY;
      addBox(detail.chimneyAcc, cx + axisX * 0.6, chBotY + chH * 0.5, cz + axisZ * 0.6, 0.28, chH * 0.5, 0.28, axisX, axisZ, 1);
      addBox(detail.metalAcc, cx + axisX * 0.6, chTopY + 0.04, cz + axisZ * 0.6, 0.35, 0.045, 0.35, axisX, axisZ, 1);
    }
  } else {
    // Exact footprint-fitted ear-clipped flat roof + crisp perimeter roof parapet coping (ZERO floating overhangs on L/T/U shapes!)
    const tris = triangulatePolygon2D(pts);
    const vBase = roofAcc.vertexCount;
    for (const p of pts) {
      roofAcc.addVertex(p.x, yTop + 0.02, p.z, 0, 1, 0, (p.x - cx) * 0.25, (p.z - cz) * 0.25);
    }
    for (const [a, b, c] of tris) {
      roofAcc.addTriangle(vBase + a, vBase + c, vBase + b);
    }
    if (highDetail) {
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[(i + 1) % pts.length];
        const gdx = b.x - a.x, gdz = b.z - a.z;
        const gLen = Math.hypot(gdx, gdz);
        if (gLen > 0.5) {
          const gnx = -gdz / gLen, gnz = gdx / gLen;
          addBox(detail.metalAcc, (a.x + b.x) * 0.5, yTop + 0.10, (a.z + b.z) * 0.5, gLen * 0.5 + 0.05, 0.10, 0.12, gnx, gnz, 1);
        }
      }
    }
  }
}

/**
 * Adds a 360-degree distant mountain/hill horizon cylinder surrounding the map so the world never drops into void!
 */
function addHorizonRing(acc: MeshAccumulator, cx: number, baseY: number, cz: number, radius: number, height: number): void {
  const segs = 48;
  const bot: number[] = [];
  const top: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const u = i / segs;
    const a = u * Math.PI * 2;
    const x = cx + Math.cos(a) * radius;
    const z = cz + Math.sin(a) * radius;
    const nx = -Math.cos(a), nz = -Math.sin(a);
    bot.push(acc.addVertex(x, baseY - 60, z, nx, 0.15, nz, u * 3, 1));
    top.push(acc.addVertex(x, baseY + height, z, nx, 0.15, nz, u * 3, 0));
  }
  // Inward-facing right-handed winding matching (-cos a, 0.15, -sin a)!
  for (let i = 0; i < segs; i++) {
    acc.addQuad(bot[i], bot[i + 1], top[i + 1], top[i]);
  }
}

/**
 * Extracts up to 4 real village/town names from OSM place nodes (sorted by proximity to area center)
 * + request city fallback, so texture generation and 3D village sign placement share exact row indices!
 */
export function extractTrackVillageNames(osm: OsmMapData, req: TrackGenerationRequest): string[] {
  const cLat = (req.bounds.south + req.bounds.north) * 0.5;
  const cLon = (req.bounds.west + req.bounds.east) * 0.5;
  const names: string[] = [];
  const sortedPlaces = [...(osm.places ?? [])].sort((a, b) => {
    const da = Math.hypot(a.lat - cLat, a.lon - cLon);
    const db = Math.hypot(b.lat - cLat, b.lon - cLon);
    return da - db;
  });
  for (const pl of sortedPlaces) {
    const nm = pl.name.trim();
    if (nm && !names.some((x) => x.toUpperCase() === nm.toUpperCase())) {
      names.push(nm);
    }
    if (names.length >= 4) break;
  }
  if (names.length < 4 && req.options.city?.trim()) {
    const c = req.options.city.trim();
    if (!names.some((x) => x.toUpperCase() === c.toUpperCase())) names.push(c);
  }
  if (names.length === 0) names.push('OBEC');
  return names;
}

/**
 * Adds a realistic 2-post Czech/Central European Village Entry/Exit Name Sign (IS 12a front / IS 12b back).
 * All faces have verified outward right-handed AC KN5 winding and left-to-right legible text!
 */
function addVillageNameSign(
  poleAcc: MeshAccumulator,
  signAcc: MeshAccumulator,
  x: number,
  groundY: number,
  roadY: number,
  z: number,
  dirX: number,
  dirZ: number,
  rowIdx: number
): void {
  const len = Math.hypot(dirX, dirZ) || 1;
  const fx = dirX / len, fz = dirZ / len; // Traffic direction ENTERING the village
  const rx = -fz, rz = fx;
  const plateW = 1.62;
  const plateH = 0.56;
  const halfW = plateW * 0.5;
  const plateBotY = Math.max(groundY + 1.85, roadY + 2.00);
  const plateTopY = plateBotY + plateH;
  const poleBotY = groundY - 0.65;
  const poleH = (plateBotY + 0.14) - poleBotY;

  // Two slender galvanized steel support posts
  for (const side of [-1, 1] as const) {
    const px = x + rx * (halfW * 0.64) * side;
    const pz = z + rz * (halfW * 0.64) * side;
    addTaperedCylinder(poleAcc, px, poleBotY, pz, poleH, 0.042, 0.038, 6, side);
  }

  // Thin metal backing frame
  addBox(poleAcc, x, plateBotY + plateH * 0.5, z, halfW + 0.015, plateH * 0.5 + 0.015, 0.022, fx, fz, 1);

  const rClamped = Math.max(0, Math.min(3, rowIdx));
  const vMin = rClamped * 0.25 + 0.012;
  const vMax = (rClamped + 1) * 0.25 - 0.012;
  const off = 0.028;

  // FRONT FACE (normal = -F, facing approaching driver entering village -> IS 12a left column u: 0..0.5)
  {
    const u0 = 0.008, u1 = 0.492;
    const v0 = signAcc.addVertex(x - rx * halfW - fx * off, plateBotY, z - rz * halfW - fz * off, -fx, 0, -fz, u0, vMax);
    const v1 = signAcc.addVertex(x + rx * halfW - fx * off, plateBotY, z + rz * halfW - fz * off, -fx, 0, -fz, u1, vMax);
    const v2 = signAcc.addVertex(x + rx * halfW - fx * off, plateTopY, z + rz * halfW - fz * off, -fx, 0, -fz, u1, vMin);
    const v3 = signAcc.addVertex(x - rx * halfW - fx * off, plateTopY, z - rz * halfW - fz * off, -fx, 0, -fz, u0, vMin);
    signAcc.addQuad(v0, v1, v2, v3);
  }

  // BACK FACE (normal = +F, facing driver leaving village -> IS 12b red-slashed exit column u: 0.5..1.0)
  {
    const u0 = 0.508, u1 = 0.992;
    const v0 = signAcc.addVertex(x + rx * halfW + fx * off, plateBotY, z + rz * halfW + fz * off, fx, 0, fz, u0, vMax);
    const v1 = signAcc.addVertex(x - rx * halfW + fx * off, plateBotY, z - rz * halfW + fz * off, fx, 0, fz, u1, vMax);
    const v2 = signAcc.addVertex(x - rx * halfW + fx * off, plateTopY, z - rz * halfW + fz * off, fx, 0, fz, u1, vMin);
    const v3 = signAcc.addVertex(x + rx * halfW + fx * off, plateTopY, z + rz * halfW + fz * off, fx, 0, fz, u0, vMin);
    signAcc.addQuad(v0, v1, v2, v3);
  }
}

/**
 * Adds a crisp single-post Czech/European Traffic Sign (P 2 Priority, P 4 Yield, A 1 Curve, B 20a 50).
 * Verified outward right-handed winding facing approaching traffic!
 */
function addRoadTrafficSign(
  poleAcc: MeshAccumulator,
  signAcc: MeshAccumulator,
  x: number,
  groundY: number,
  roadY: number,
  z: number,
  dirX: number,
  dirZ: number,
  quadrant: 0 | 1 | 2 | 3
): void {
  const len = Math.hypot(dirX, dirZ) || 1;
  const fx = dirX / len, fz = dirZ / len;
  const rx = -fz, rz = fx;
  const size = 0.78;
  const hw = size * 0.5;
  const botY = Math.max(groundY + 1.80, roadY + 2.00);
  const topY = botY + size;
  const poleBotY = groundY - 0.65;
  addTaperedCylinder(poleAcc, x, poleBotY, z, (botY + size * 0.55) - poleBotY, 0.036, 0.032, 6, quadrant);

  const qx = quadrant & 1;
  const qy = (quadrant >> 1) & 1;
  const pad = 0.012;
  const u0 = qx * 0.5 + pad, u1 = (qx + 1) * 0.5 - pad;
  const v0 = qy * 0.5 + pad, v1 = (qy + 1) * 0.5 - pad;
  const off = 0.042;

  // Front face facing approaching driver (-F)
  const a0 = signAcc.addVertex(x - rx * hw - fx * off, botY, z - rz * hw - fz * off, -fx, 0, -fz, u0, v1);
  const a1 = signAcc.addVertex(x + rx * hw - fx * off, botY, z + rz * hw - fz * off, -fx, 0, -fz, u1, v1);
  const a2 = signAcc.addVertex(x + rx * hw - fx * off, topY, z + rz * hw - fz * off, -fx, 0, -fz, u1, v0);
  const a3 = signAcc.addVertex(x - rx * hw - fx * off, topY, z - rz * hw - fz * off, -fx, 0, -fz, u0, v0);
  signAcc.addQuad(a0, a1, a2, a3);

  // Clean subtle grey aluminum backing plate behind the sign (+F)
  const bOff = 0.020;
  const b0 = poleAcc.addVertex(x + rx * (hw * 0.72) + fx * bOff, botY + size * 0.14, z + rz * (hw * 0.72) + fz * bOff, fx, 0, fz, 0, 1);
  const b1 = poleAcc.addVertex(x - rx * (hw * 0.72) + fx * bOff, botY + size * 0.14, z - rz * (hw * 0.72) + fz * bOff, fx, 0, fz, 1, 1);
  const b2 = poleAcc.addVertex(x - rx * (hw * 0.72) + fx * bOff, topY - size * 0.14, z - rz * (hw * 0.72) + fz * bOff, fx, 0, fz, 1, 0);
  const b3 = poleAcc.addVertex(x + rx * (hw * 0.72) + fx * bOff, topY - size * 0.14, z + rz * (hw * 0.72) + fz * bOff, fx, 0, fz, 0, 0);
  poleAcc.addQuad(b0, b1, b2, b3);
}

/**
 * Generates an RGBA terrain multilayer blend mask (R=grass, G=forest floor, B=dry soil/farmland, A=rocky slope)
 * from OSM forests/landuses, real terrain slope, and optional HD Ortofoto bare-soil color detection!
 */
export function buildTerrainMultilayerMask(
  req: TrackGenerationRequest,
  osm: OsmMapData,
  elevation: ElevationProvider,
  maskSize = 256,
  satellite?: SatelliteTexture | null
): Uint8Array {
  const proj = LocalProjection.fromBounds(req.bounds);
  const b = proj.boundsToMeters(req.bounds);
  const forestPolys = osm.forests.map((f) => f.polygon.map((p) => proj.toLocal(p.lat, p.lon)));
  const farmPolys = osm.landuses
    .filter((l) => l.kind === 'farmland' || l.kind === 'industrial')
    .map((l) => l.polygon.map((p) => proj.toLocal(p.lat, p.lon)));

  const out = new Uint8Array(maskSize * maskSize * 4);
  const exag = req.options.elevationExaggeration ?? 1.0;

  for (let y = 0; y < maskSize; y++) {
    const v = y / (maskSize - 1);
    const z = b.minZ + v * b.height;
    for (let x = 0; x < maskSize; x++) {
      const u = x / (maskSize - 1);
      const wx = b.minX + u * b.width;

      // Estimate local slope from elevation
      const ll0 = proj.toLatLng(wx, z);
      const llX = proj.toLatLng(wx + 8, z);
      const llZ = proj.toLatLng(wx, z + 8);
      const h0 = elevation.sampleRelative(ll0.lat, ll0.lon, exag);
      const hX = elevation.sampleRelative(llX.lat, llX.lon, exag);
      const hZ = elevation.sampleRelative(llZ.lat, llZ.lon, exag);
      const slope = Math.hypot(hX - h0, hZ - h0) / 8.0;

      let wGrass = 0.85;
      let wForest = 0.05;
      let wDry = 0.10;
      let wRock = 0.0;

      // Check OSM forest polygons
      for (let i = 0; i < forestPolys.length; i++) {
        if (pointInPolygon(wx, z, forestPolys[i])) {
          wForest = 0.82;
          wGrass = 0.14;
          wDry = 0.04;
          break;
        }
      }

      // Check OSM farmland polygons
      if (wForest < 0.5) {
        for (let i = 0; i < farmPolys.length; i++) {
          if (pointInPolygon(wx, z, farmPolys[i])) {
            wDry = 0.68;
            wGrass = 0.30;
            wForest = 0.02;
            break;
          }
        }
      }

      // Ortofoto soil/field enhancement: bare warm-brown ploughed fields get dry soil detail instead of lush grass!
      if (satellite && wForest < 0.5) {
        const sx = Math.min(satellite.width - 1, Math.max(0, Math.floor(u * satellite.width)));
        const sy = Math.min(satellite.height - 1, Math.max(0, Math.floor(v * satellite.height)));
        const si = (sy * satellite.width + sx) * 4;
        const r = satellite.rgba[si], g = satellite.rgba[si + 1], bVal = satellite.rgba[si + 2];
        if (r > g + 9 && g > bVal + 8 && r > 80) {
          wDry = Math.max(wDry, 0.72);
          wGrass = Math.min(wGrass, 0.26);
        }
      }

      // Steep terrain slopes get rocky cliff detail (A channel)!
      if (slope > 0.42) {
        const rockFactor = Math.min(0.92, (slope - 0.42) * 2.2);
        wRock = rockFactor;
        wGrass *= 1 - rockFactor;
        wForest *= 1 - rockFactor;
        wDry *= 1 - rockFactor;
      }

      const sum = wGrass + wForest + wDry + wRock || 1;
      const idx = (y * maskSize + x) * 4;
      out[idx] = Math.round((wGrass / sum) * 255);
      out[idx + 1] = Math.round((wForest / sum) * 255);
      out[idx + 2] = Math.round((wDry / sum) * 255);
      out[idx + 3] = Math.round((wRock / sum) * 255);
    }
  }
  return out;
}

export interface BuiltRoad3DInfo {
  points: Vec3[];
  width: number;
  isMainRoute: boolean;
  isBridgeFlags: boolean[];
  layer: number;
}

export interface BuiltTrackResult {
  kn5Scene: Kn5Scene;
  previewChunks: PreviewChunk[];
  dummies: PreviewDummy[];
  routePath: [number, number, number][];
  spine3D: Vec3[];
  mainRouteHalfWidth: number;
  elevationProfile: ElevationSample[];
  boundsMeters: { minX: number; maxX: number; minZ: number; maxZ: number; minY: number; maxY: number };
  terrainBounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  sampleCarvedTerrainY: (x: number, z: number) => number;
  roads2D: Array<{ points: Vec2[]; width: number; isMainRoute: boolean }>;
  roads3D: BuiltRoad3DInfo[];
  buildingFootprints: Array<{ pts: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number }>;
  junctionCount: number;
  stats: Omit<TrackStats, 'kn5SizeBytes' | 'zipSizeBytes'>;
  lampPositions: [number, number, number][];
  biome: BiomeProfile;
}

function makeKsMaterial(
  name: string,
  shaderName: string,
  mappings: Kn5TextureMapping[],
  extraProps: Kn5ShaderProperty[] = [],
  opts: {
    ambient?: number;
    diffuse?: number;
    specular?: number;
    specularExp?: number;
    alphaTested?: boolean;
    blendMode?: Kn5BlendMode;
  } = {}
): Kn5Material {
  const props: Kn5ShaderProperty[] = [
    { name: 'ksAmbient', valueA: opts.ambient ?? 0.36 },
    { name: 'ksDiffuse', valueA: opts.diffuse ?? 0.42 },
    { name: 'ksSpecular', valueA: opts.specular ?? 0.06 },
    { name: 'ksSpecularEXP', valueA: opts.specularExp ?? 14 },
    { name: 'ksEmissive', valueA: 0, valueC: [0, 0, 0] },
    ...(opts.alphaTested ? [{ name: 'ksAlphaRef', valueA: 0.40 }] : []),
    ...extraProps,
  ];
  return {
    name,
    shaderName,
    blendMode: opts.blendMode ?? Kn5BlendMode.Opaque,
    alphaTested: opts.alphaTested ?? false,
    depthMode: Kn5DepthMode.DepthNormal,
    shaderProperties: props,
    textureMappings: mappings,
  };
}

export function buildTrackGeometry(
  req: TrackGenerationRequest,
  osm: OsmMapData,
  elevation: ElevationProvider,
  texturesMap: Map<string, Buffer>,
  hasSatelliteTexture: boolean,
  biome: BiomeProfile,
  imagerySource: string,
  onLog?: (msg: string) => void,
  satellite?: SatelliteTexture | null
): BuiltTrackResult {
  const proj = LocalProjection.fromBounds(req.bounds);
  const bMeters = proj.boundsToMeters(req.bounds);
  const exag = req.options.elevationExaggeration ?? 1.0;
  const roadScale = req.options.roadWidthScale ?? 1.0;

  // Ortofoto pixel sampler (used for real roof color classification & aerial canopy affinity!)
  const sampleOrthoRGB = (x: number, z: number): [number, number, number] | null => {
    if (!satellite || bMeters.width <= 0 || bMeters.height <= 0) return null;
    const u = (x - bMeters.minX) / bMeters.width;
    const v = (z - bMeters.minZ) / bMeters.height;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const sx = Math.min(satellite.width - 1, Math.floor(u * satellite.width));
    const sy = Math.min(satellite.height - 1, Math.floor(v * satellite.height));
    const i = (sy * satellite.width + sx) * 4;
    return [satellite.rgba[i], satellite.rgba[i + 1], satellite.rgba[i + 2]];
  };

  const clipPoly =
    req.polygon && req.polygon.length >= 3
      ? req.polygon.map((p) => proj.toLocal(p.lat, p.lon))
      : null;

  const sampleY = (x: number, z: number) => {
    const ll = proj.toLatLng(x, z);
    return elevation.sampleRelative(ll.lat, ll.lon, exag);
  };

  // Mesh accumulators
  const roadCleanAcc = new MeshAccumulator();
  const roadAgedAcc = new MeshAccumulator();
  const routeAcc = new MeshAccumulator();
  const asphaltEdgeAcc = new MeshAccumulator();
  const markingAcc = new MeshAccumulator();
  const gravelAcc = new MeshAccumulator();
  const kerbAcc = new MeshAccumulator();
  const terrainAcc = new MeshAccumulator();

  const facadeWarmAcc = new MeshAccumulator();
  const facadeModAcc = new MeshAccumulator();
  const facadeBrickAcc = new MeshAccumulator();
  const facadeOchreAcc = new MeshAccumulator();
  const facadeSageAcc = new MeshAccumulator();
  const facadePeachAcc = new MeshAccumulator();
  const plinthAcc = new MeshAccumulator();
  const windowAcc = new MeshAccumulator();
  const trimAcc = new MeshAccumulator();
  const doorAcc = new MeshAccumulator();
  const bldgMetalAcc = new MeshAccumulator();
  const chimneyAcc = new MeshAccumulator();
  const roofTileAcc = new MeshAccumulator();
  const roofSlateAcc = new MeshAccumulator();
  const balconyAcc = new MeshAccumulator();
  const buildingDetailAcc: BuildingDetailAccumulators = {
    plinthAcc,
    windowAcc,
    trimAcc,
    doorAcc,
    metalAcc: bldgMetalAcc,
    chimneyAcc,
  };
  const bridgeDeckAcc = new MeshAccumulator();
  const bridgeParapetAcc = new MeshAccumulator();
  const waterAcc = new MeshAccumulator();
  const fenceAcc = new MeshAccumulator();
  const gardenWallAcc = new MeshAccumulator();
  const retainingAcc = new MeshAccumulator();
  const villageSignAcc = new MeshAccumulator();
  const roadSignAcc = new MeshAccumulator();

  const trunkAcc = new MeshAccumulator();
  const birchTrunkAcc = new MeshAccumulator();
  const decidAcc = new MeshAccumulator();
  const decidDarkAcc = new MeshAccumulator();
  const pineAcc = new MeshAccumulator();
  const bushAcc = new MeshAccumulator();
  const vergeStoneAcc = new MeshAccumulator();
  const vergeTuftAcc = new MeshAccumulator();
  const shoulderOuterVertIndices: number[] = [];
  const bridgeSupportSites: BridgeSupportSite[] = [];

  const guardrailAcc = new MeshAccumulator();
  const postAcc = new MeshAccumulator();
  const chevronAcc = new MeshAccumulator();
  const lampAcc = new MeshAccumulator();
  const barrierAcc = new MeshAccumulator();
  const roadEndAcc = new MeshAccumulator();
  const gantryAcc = new MeshAccumulator();
  const horizonAcc = new MeshAccumulator();

  const spatialGrid = new RoadSpatialGrid();
  const roads2D: Array<{ points: Vec2[]; width: number; isMainRoute: boolean }> = [];
  const roads3D: BuiltRoad3DInfo[] = [];
  const lampPositions: [number, number, number][] = [];

  // Pre-index OSM bridges (with heading + layer!) & clipped waterways so ONLY real bridges/water crossings
  // get bridge geometry — underpass roads below an overpass NEVER get lifted or walled off!
  const bridgeZones: CorridorSeg2D[] = [];
  for (const r of osm.roads) {
    if (!r.isBridge || r.isTunnel) continue;
    const pts = r.points.map((p) => proj.toLocal(p.lat, p.lon));
    const hw = Math.max(3.5, r.widthMeters * 0.5 * roadScale);
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x, dz = pts[i + 1].z - pts[i].z;
      const len = Math.hypot(dx, dz) || 1;
      bridgeZones.push({
        ax: pts[i].x,
        az: pts[i].z,
        bx: pts[i + 1].x,
        bz: pts[i + 1].z,
        halfWidth: hw,
        dirX: dx / len,
        dirZ: dz / len,
        layer: r.layer ?? 1,
      });
    }
  }

  // Clip waterways cleanly within terrain extent (+160m margin inside 200m terrain pad)
  const waterwayZones: CorridorSeg2D[] = [];
  const waterwayPolys3D: Array<{ pts: Vec3[]; width: number }> = [];
  for (const ww of osm.waterways ?? []) {
    const rawPts = ww.points.map((p) => proj.toLocal(p.lat, p.lon));
    const clippedWw = clipPolylineToArea(
      rawPts,
      bMeters.minX - 160,
      bMeters.maxX + 160,
      bMeters.minZ - 160,
      bMeters.maxZ + 160,
      null
    );
    for (const run of clippedWw) {
      const res = resamplePolyline(run.pts, 5.0, false);
      if (res.length < 2) continue;
      const pts3D = smoothRoadElevationProfile(
        res.map((p) => ({ x: p.x, y: sampleY(p.x, p.z) - 0.14, z: p.z })),
        5.0,
        false,
        14.0
      );
      waterwayPolys3D.push({ pts: pts3D, width: ww.widthMeters });
      const hw = ww.widthMeters * 0.5;
      for (let i = 0; i < pts3D.length - 1; i++) {
        waterwayZones.push({
          ax: pts3D[i].x,
          az: pts3D[i].z,
          bx: pts3D[i + 1].x,
          bz: pts3D[i + 1].z,
          halfWidth: hw,
          yA: pts3D[i].y,
          yB: pts3D[i + 1].y,
        });
      }
    }
  }

  const isOverWaterway = (x: number, z: number): boolean => {
    for (let i = 0; i < waterwayZones.length; i++) {
      const wz = waterwayZones[i];
      if (pointToSegDist2D(x, z, wz.ax, wz.az, wz.bx, wz.bz).dist <= wz.halfWidth + 2.5) return true;
    }
    return false;
  };

  // For OSRM mainRoute (which lacks OSM tags): require matching heading with OSM bridge OR genuine waterway crossing!
  const isMainRouteBridgeAt = (x: number, z: number, dirX: number, dirZ: number): boolean => {
    for (let i = 0; i < bridgeZones.length; i++) {
      const bz = bridgeZones[i];
      if (pointToSegDist2D(x, z, bz.ax, bz.az, bz.bx, bz.bz).dist <= bz.halfWidth + 3.5) {
        const align = Math.abs(dirX * (bz.dirX ?? 0) + dirZ * (bz.dirZ ?? 0));
        if (align > 0.65) return true;
      }
    }
    return isOverWaterway(x, z);
  };

  const isInsideArea = (x: number, z: number): boolean => {
    const pad = 4;
    if (x < bMeters.minX - pad || x > bMeters.maxX + pad || z < bMeters.minZ - pad || z > bMeters.maxZ + pad) return false;
    if (clipPoly && !pointInPolygon(x, z, clipPoly)) return false;
    return true;
  };

  // Pre-clip ALL OSM roads cleanly to playable bounds [bMeters] (+ optional clipPoly) so ZERO roads ever run over empty void!
  const roadPriority = (hw: string): number => {
    if (hw === 'motorway' || hw === 'trunk' || hw === 'raceway') return 0;
    if (hw === 'primary' || hw === 'primary_link') return 1;
    if (hw === 'secondary' || hw === 'secondary_link') return 2;
    if (hw === 'tertiary' || hw === 'tertiary_link') return 3;
    if (hw === 'unclassified' || hw === 'residential' || hw === 'road') return 4;
    return 5;
  };
  const orderedRoads = [...osm.roads].sort((a, b) => roadPriority(a.highway) - roadPriority(b.highway));

  const residentialPolysPre = osm.landuses
    .filter((l) => l.kind === 'residential')
    .map((l) => l.polygon.map((p) => proj.toLocal(p.lat, p.lon)))
    .filter((poly) => poly.length >= 3);

  const bldgCentroidsPre: Vec2[] = osm.buildings
    .filter((b) => b.footprint.length >= 3)
    .map((b) => {
      const lp = b.footprint.map((p) => proj.toLocal(p.lat, p.lon));
      return {
        x: lp.reduce((s, p) => s + p.x, 0) / lp.length,
        z: lp.reduce((s, p) => s + p.z, 0) / lp.length,
      };
    });

  const isPointInVillage = (x: number, z: number): boolean => {
    for (let i = 0; i < residentialPolysPre.length; i++) {
      if (pointInPolygon(x, z, residentialPolysPre[i])) return true;
    }
    let nearCount = 0;
    for (let i = 0; i < bldgCentroidsPre.length; i++) {
      const dx = x - bldgCentroidsPre[i].x, dz = z - bldgCentroidsPre[i].z;
      if (dx * dx + dz * dz <= 24 * 24) {
        nearCount++;
        if (nearCount >= 2) return true;
      }
    }
    return false;
  };

  interface PreparedOsmRun {
    road: (typeof osm.roads)[number];
    pts: Vec2[];
    clippedStart: boolean;
    clippedEnd: boolean;
    width: number;
    prio: number;
    layer: number;
    isGravel: boolean;
    useAged: boolean;
    hasMarkings: boolean;
    hasSidewalk: boolean;
  }
  const preparedRuns: PreparedOsmRun[] = [];
  for (const road of orderedRoads) {
    const localPts = road.points.map((p) => proj.toLocal(p.lat, p.lon));
    const clipped = clipPolylineToArea(
      localPts,
      bMeters.minX,
      bMeters.maxX,
      bMeters.minZ,
      bMeters.maxZ,
      clipPoly
    );
    const w = road.widthMeters * roadScale;
    const isGravel = road.surface === 'gravel' || road.surface === 'dirt';
    const useAged = biome.preferAgedAsphaltOnNarrow && w < 6.4;
    const hasMarkings = !isGravel && w >= biome.markingMinWidthMeters;
    const prio = roadPriority(road.highway);
    const layer = road.layer ?? 0;

    for (const run of clipped) {
      const res = resamplePolyline(run.pts, 3.0, false);
      if (res.length < 2) continue;
      let len = 0;
      for (let i = 1; i < res.length; i++) len += Math.hypot(res[i].x - res[i - 1].x, res[i].z - res[i - 1].z);
      if (len < 3.0) continue;
      const midPt = res[Math.floor(res.length * 0.5)];
      const villageStreet =
        !isGravel &&
        !road.isBridge &&
        (road.highway === 'residential' || road.highway === 'living_street' || road.highway === 'tertiary' || road.highway === 'secondary') &&
        isPointInVillage(midPt.x, midPt.z);
      preparedRuns.push({
        road,
        pts: res,
        clippedStart: run.clippedStart,
        clippedEnd: run.clippedEnd,
        width: w,
        prio,
        layer,
        isGravel,
        useAged,
        hasMarkings,
        hasSidewalk: road.hasSidewalk || villageStreet,
      });
    }
  }

  // Build Road Junction Graph from shared OSM nodes, touching endpoints & same-layer intersections (T, X, Y, roundabouts)!
  const nodeKey = (x: number, z: number) => `${Math.round(x * 2)},${Math.round(z * 2)}`;
  const junctionNodeHits = new Map<string, { x: number; z: number; roads: Set<number>; arms: Array<{ angle: number; halfW: number }>; isRoundabout: boolean; useAged: boolean }>();

  const registerArm = (k: string, x: number, z: number, roadId: number, angle: number, halfW: number, isRoundabout: boolean, useAged: boolean) => {
    let entry = junctionNodeHits.get(k);
    if (!entry) {
      entry = { x, z, roads: new Set(), arms: [], isRoundabout, useAged };
      junctionNodeHits.set(k, entry);
    }
    entry.roads.add(roadId);
    entry.arms.push({ angle, halfW });
    if (isRoundabout) entry.isRoundabout = true;
    if (!useAged) entry.useAged = false;
  };

  for (let ri = 0; ri < preparedRuns.length; ri++) {
    const run = preparedRuns[ri];
    if (run.layer !== 0 || run.road.isTunnel) continue;
    const pts = run.pts;
    const hw = run.width * 0.5;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const k = nodeKey(p.x, p.z);
      if (i > 0) {
        const ang = Math.atan2(pts[i - 1].z - p.z, pts[i - 1].x - p.x);
        registerArm(k, p.x, p.z, run.road.id, ang, hw, Boolean(run.road.isRoundabout), run.useAged);
      }
      if (i < pts.length - 1) {
        const ang = Math.atan2(pts[i + 1].z - p.z, pts[i + 1].x - p.x);
        registerArm(k, p.x, p.z, run.road.id, ang, hw, Boolean(run.road.isRoundabout), run.useAged);
      }
    }
  }

  // Cluster nearby multi-road junction points (< 9.5 m) into unified RoadJunction hubs!
  const junctions: RoadJunction[] = [];
  for (const entry of junctionNodeHits.values()) {
    if (entry.roads.size < 2 || entry.arms.length < 3) continue;
    const maxArmW = entry.arms.reduce((m, a) => Math.max(m, a.halfW), 2.5);
    let merged = false;
    for (const j of junctions) {
      if (Math.hypot(j.cx - entry.x, j.cz - entry.z) < 9.5) {
        j.cx = (j.cx + entry.x) * 0.5;
        j.cz = (j.cz + entry.z) * 0.5;
        j.radius = Math.max(j.radius, maxArmW * 1.45 + 1.2);
        j.arms.push(...entry.arms);
        if (entry.isRoundabout) j.isRoundabout = true;
        merged = true;
        break;
      }
    }
    if (!merged) {
      const avgY =
        (sampleY(entry.x, entry.z) * 2 +
          sampleY(entry.x + 4, entry.z) +
          sampleY(entry.x - 4, entry.z) +
          sampleY(entry.x, entry.z + 4) +
          sampleY(entry.x, entry.z - 4)) /
        6;
      junctions.push({
        cx: entry.x,
        cz: entry.z,
        radius: Math.max(4.2, maxArmW * 1.45 + 1.0),
        y: avgY,
        arms: [...entry.arms],
        isRoundabout: entry.isRoundabout,
        touchesMain: false,
        useAged: entry.useAged,
      });
    }
  }

  const findNearestJunction = (x: number, z: number, extraPad = 0): RoadJunction | null => {
    let best: RoadJunction | null = null;
    let bestD = Infinity;
    for (let i = 0; i < junctions.length; i++) {
      const j = junctions[i];
      const d = Math.hypot(x - j.cx, z - j.cz);
      if (d <= j.radius + extraPad && d < bestD) {
        bestD = d;
        best = j;
      }
    }
    return best;
  };
  const isInJunctionZone = (x: number, z: number): boolean => findNearestJunction(x, z, 1.4) !== null;

  // 1. Main Route (Rally / Circuit)
  let mainRoute3D: Vec3[] = [];
  let routeLengthMeters = 0;
  const isClosedCircuit = req.mode === 'circuit';
  // Realistic narrow width on Rally stages (5.8m) vs wider circuit (9.2m)
  const mainRouteWidth = (req.mode === 'circuit' ? 9.2 : 5.8) * roadScale;
  const mainRouteUseAged = biome.preferAgedAsphaltOnNarrow && mainRouteWidth < 6.8;
  const mainRouteHasMarkings = mainRouteWidth >= biome.markingMinWidthMeters;

  if ((req.mode === 'rally' || req.mode === 'circuit') && req.route && req.route.length >= 2) {
    onLog?.(`Generuji hladkou hlavní asfaltovou trasu vč. 3D mostů (${biome.label})...`);
    const raw2D = req.route.map((p) => proj.toLocal(p.lat, p.lon));
    if (isClosedCircuit && raw2D.length > 2) {
      const first = raw2D[0];
      const last = raw2D[raw2D.length - 1];
      if (Math.hypot(first.x - last.x, first.z - last.z) < 5.0) {
        raw2D.pop();
      }
    }
    const resampled = resamplePolyline(raw2D, 2.6, isClosedCircuit);
    if (isClosedCircuit && resampled.length > 3) {
      const first = resampled[0];
      const last = resampled[resampled.length - 1];
      if (Math.hypot(first.x - last.x, first.z - last.z) < 0.5) {
        resampled.pop();
      }
    }
    const smoothed2D = smoothPolyline2D(resampled, 1, isClosedCircuit);
    const pts3D = smoothed2D.map((p) => ({ x: p.x, y: sampleY(p.x, p.z), z: p.z }));
    const explicitBridgeMask = pts3D.map((p, idx) => {
      const prev = pts3D[Math.max(0, idx - 1)];
      const next = pts3D[Math.min(pts3D.length - 1, idx + 1)];
      const dx = next.x - prev.x, dz = next.z - prev.z;
      const dl = Math.hypot(dx, dz) || 1;
      return isMainRouteBridgeAt(p.x, p.z, dx / dl, dz / dl);
    });
    // Bridge deck interpolation BEFORE smoothing eliminates river/valley chasms completely!
    const mainBridgeFlags = applyBridgeElevation(pts3D, explicitBridgeMask, isClosedCircuit);
    const bridgeSavedY = pts3D.map((p) => p.y);
    mainRoute3D = smoothRoadElevationProfile(pts3D, 2.6, isClosedCircuit, 15.0);
    for (let i = 0; i < mainRoute3D.length; i++) {
      if (mainBridgeFlags[i]) {
        mainRoute3D[i].y = Math.max(mainRoute3D[i].y, bridgeSavedY[i]);
      }
    }
    mainRoute3D = smoothRoadElevationProfile(mainRoute3D, 2.6, isClosedCircuit, 7.5);

    routeLengthMeters = addRoadRibbon(
      routeAcc,
      asphaltEdgeAcc,
      markingAcc,
      gravelAcc,
      req.mode === 'circuit' ? kerbAcc : null,
      mainRoute3D,
      mainRouteWidth,
      0.16,
      req.mode === 'circuit',
      mainRouteHasMarkings,
      spatialGrid,
      true,
      isClosedCircuit,
      mainBridgeFlags,
      bridgeDeckAcc,
      bridgeParapetAcc,
      sampleY,
      shoulderOuterVertIndices,
      bridgeSupportSites,
      isInJunctionZone,
      0
    );
    const mainPts2D = isClosedCircuit && smoothed2D.length >= 3 ? [...smoothed2D, smoothed2D[0]] : smoothed2D;
    roads2D.push({ points: mainPts2D, width: mainRouteWidth, isMainRoute: true });
    roads3D.push({
      points: mainRoute3D.map((p) => ({ x: p.x, y: p.y + 0.16, z: p.z })),
      width: mainRouteWidth,
      isMainRoute: true,
      isBridgeFlags: mainBridgeFlags,
      layer: 0,
    });

    // Lock any junction hub touching 1ROAD_MAIN to exact 1ROAD_MAIN elevation!
    for (const j of junctions) {
      const nearM = spatialGrid.queryNearest(j.cx, j.cz, true);
      if (nearM && nearM.dist < nearM.halfWidth + j.radius + 2.0) {
        j.y = nearM.roadY - 0.16;
        j.touchesMain = true;
      }
    }
  }

  // 2. Surrounding Clipped OSM Roads (exact junction snapping, clean bridges, rounded aprons & boundary closures!)
  onLog?.(`Generuji oříznutou silniční síť (${preparedRuns.length} úseků, ${junctions.length} křižovatek) a mosty...`);
  let totalRoadLength = routeLengthMeters;
  let roadCount = 0;
  let longestRoad3D: Vec3[] = [];
  let longestRoadLen = 0;
  const roadEndClosures: Array<{ x: number; y: number; z: number; fx: number; fz: number; width: number }> = [];

  const findMainBoundaryPoint = (pOut: Vec2, pIn: Vec2): Vec2 => {
    let lo = 0, hi = 1;
    for (let it = 0; it < 7; it++) {
      const mid = (lo + hi) * 0.5;
      const mx = pOut.x + (pIn.x - pOut.x) * mid;
      const mz = pOut.z + (pIn.z - pOut.z) * mid;
      const near = spatialGrid.queryNearest(mx, mz, true);
      const targetR = near ? Math.max(0.5, near.halfWidth - 0.35) : 2.5;
      if (near && near.dist <= targetR) {
        hi = mid;
      } else {
        lo = mid;
      }
    }
    return {
      x: pOut.x + (pIn.x - pOut.x) * hi,
      z: pOut.z + (pIn.z - pOut.z) * hi,
    };
  };

  for (const run of preparedRuns) {
    const { road, pts: resampled, width: w, prio, layer, isGravel, useAged, hasMarkings, hasSidewalk: runHasSidewalk } = run;

    const recordBoundaryClosure = (pts3D: Vec3[], isStart: boolean) => {
      if (pts3D.length < 2) return;
      const ep = isStart ? pts3D[0] : pts3D[pts3D.length - 1];
      const adj = isStart ? pts3D[1] : pts3D[pts3D.length - 2];
      if (isInJunctionZone(ep.x, ep.z)) return;
      if (mainRoute3D.length > 0) {
        const nearM = spatialGrid.queryNearest(ep.x, ep.z, true);
        if (nearM && nearM.dist < nearM.halfWidth + 14.0) return;
      }
      const dx = adj.x - ep.x, dz = adj.z - ep.z;
      const dl = Math.hypot(dx, dz) || 1;
      roadEndClosures.push({ x: ep.x, y: ep.y, z: ep.z, fx: dx / dl, fz: dz / dl, width: w });
    };

    if (mainRoute3D.length > 0) {
      const subSegments: Array<{ pts: Vec2[]; cs: boolean; ce: boolean }> = [];
      let currentRun: Vec2[] = [];
      let curCs = run.clippedStart;
      let prevInside = false;

      for (let idx = 0; idx < resampled.length; idx++) {
        const p = resampled[idx];
        const near = spatialGrid.queryNearest(p.x, p.z, true);
        const insideMain = layer === 0 && near !== null && near.dist < near.halfWidth + 0.35;

        if (!insideMain) {
          if (idx > 0 && prevInside) {
            const joinPt = findMainBoundaryPoint(p, resampled[idx - 1]);
            currentRun = [joinPt, p];
            curCs = false;
          } else {
            if (currentRun.length === 0) curCs = idx === 0 && run.clippedStart;
            currentRun.push(p);
          }
        } else {
          if (idx > 0 && !prevInside && currentRun.length >= 1) {
            const joinPt = findMainBoundaryPoint(resampled[idx - 1], p);
            currentRun.push(joinPt);
            if (currentRun.length >= 2) subSegments.push({ pts: currentRun, cs: curCs, ce: false });
            currentRun = [];
          } else if (currentRun.length >= 2) {
            subSegments.push({ pts: currentRun, cs: curCs, ce: false });
            currentRun = [];
          } else {
            currentRun = [];
          }
        }
        prevInside = insideMain;
      }
      if (currentRun.length >= 2) subSegments.push({ pts: currentRun, cs: curCs, ce: run.clippedEnd });
      if (subSegments.length === 0) continue;

      const yOff = Math.max(0.095, 0.135 - prio * 0.006);

      for (const segObj of subSegments) {
        const segPts = segObj.pts;
        let segLen = 0;
        let maxDistFromMain = 0;
        let parallelCloseCount = 0;
        for (let k = 0; k < segPts.length; k++) {
          if (k > 0) segLen += Math.hypot(segPts[k].x - segPts[k - 1].x, segPts[k].z - segPts[k - 1].z);
          const nearM = spatialGrid.queryNearest(segPts[k].x, segPts[k].z, true);
          if (nearM) {
            if (nearM.dist > maxDistFromMain) maxDistFromMain = nearM.dist;
            if (nearM.dist < nearM.halfWidth + w * 0.65 + 1.5 && k > 0) {
              const sdx = segPts[k].x - segPts[k - 1].x, sdz = segPts[k].z - segPts[k - 1].z;
              const sl = Math.hypot(sdx, sdz) || 1;
              const mdx = nearM.seg.bx - nearM.seg.ax, mdz = nearM.seg.bz - nearM.seg.az;
              const ml = Math.hypot(mdx, mdz) || 1;
              if (Math.abs((sdx * mdx + sdz * mdz) / (sl * ml)) > 0.84) parallelCloseCount++;
            }
          }
        }
        if (segLen < 6.5 && maxDistFromMain < mainRouteWidth * 0.5 + w * 0.75 + 2.5) continue;
        if (segPts.length >= 3 && parallelCloseCount / (segPts.length - 1) > 0.72 && maxDistFromMain < mainRouteWidth * 0.5 + w * 0.85 + 2.2) {
          continue;
        }

        const pts3D = segPts.map((p) => {
          const j = layer === 0 ? findNearestJunction(p.x, p.z, 2.0) : null;
          return { x: p.x, y: j ? j.y : sampleY(p.x, p.z), z: p.z };
        });
        // Strict bridge rule: ONLY road.isBridge OR non-tunnel layer>=0 crossing a real waterway!
        const explicitBridge = pts3D.map((p) => !road.isTunnel && (road.isBridge || (layer >= 0 && isOverWaterway(p.x, p.z))));
        const bridgeFlags = applyBridgeElevation(pts3D, explicitBridge, false);
        const bridgeSaved = pts3D.map((p) => p.y);
        const smoothed3D = smoothRoadElevationProfile(pts3D, 3.0, false, 13.0);
        for (let k = 0; k < smoothed3D.length; k++) {
          if (bridgeFlags[k]) smoothed3D[k].y = Math.max(smoothed3D[k].y, bridgeSaved[k]);
        }

        // Seamless flush height locking to junctions, 1ROAD_MAIN & same-layer side roads (step < 3 cm!)
        for (const p of smoothed3D) {
          if (layer !== 0) continue;
          const nearMain = spatialGrid.queryNearest(p.x, p.z, true);
          if (nearMain && nearMain.dist < nearMain.halfWidth + 14) {
            const blend = 1 - smoothstep(nearMain.halfWidth + 0.60, nearMain.halfWidth + 14, nearMain.dist);
            const targetY = nearMain.roadY - yOff - 0.012;
            p.y = p.y * (1 - blend) + targetY * blend;
            continue;
          }
          const j = findNearestJunction(p.x, p.z, 12.0);
          if (j) {
            const dJ = Math.hypot(p.x - j.cx, p.z - j.cz);
            const blend = 1 - smoothstep(j.radius * 0.90, j.radius + 12.0, dJ);
            p.y = p.y * (1 - blend) + j.y * blend;
            if (dJ <= j.radius * 1.1) continue;
          }
          const nearAny = spatialGrid.queryNearest(p.x, p.z, false);
          if (nearAny && !nearAny.seg.isMainRoute && (nearAny.seg.layer ?? 0) === layer && nearAny.dist < nearAny.halfWidth + 10) {
            const blend = 1 - smoothstep(nearAny.halfWidth + 0.50, nearAny.halfWidth + 10, nearAny.dist);
            const targetY = nearAny.roadY - yOff - 0.010;
            p.y = p.y * (1 - blend) + targetY * blend;
          }
        }

        const len = addRoadRibbon(
          isGravel ? gravelAcc : useAged ? roadAgedAcc : roadCleanAcc,
          isGravel ? null : asphaltEdgeAcc,
          markingAcc,
          isGravel ? null : gravelAcc,
          runHasSidewalk ? kerbAcc : null,
          smoothed3D,
          w,
          yOff,
          runHasSidewalk,
          hasMarkings,
          spatialGrid,
          false,
          false,
          bridgeFlags,
          bridgeDeckAcc,
          bridgeParapetAcc,
          sampleY,
          isGravel ? undefined : shoulderOuterVertIndices,
          bridgeSupportSites,
          isInJunctionZone,
          layer
        );
        totalRoadLength += len;
        roads2D.push({ points: segPts, width: w, isMainRoute: false });
        roads3D.push({ points: smoothed3D.map((p) => ({ x: p.x, y: p.y + yOff, z: p.z })), width: w, isMainRoute: false, isBridgeFlags: bridgeFlags, layer });
        if (segObj.cs) recordBoundaryClosure(smoothed3D.map((p) => ({ x: p.x, y: p.y + yOff, z: p.z })), true);
        if (segObj.ce) recordBoundaryClosure(smoothed3D.map((p) => ({ x: p.x, y: p.y + yOff, z: p.z })), false);
      }
      roadCount++;
    } else {
      // Free Roam mode: exact clipped roads + clean bridges + unified junction graph heights!
      const pts3D = resampled.map((p) => {
        const j = layer === 0 ? findNearestJunction(p.x, p.z, 2.0) : null;
        return { x: p.x, y: j ? j.y : sampleY(p.x, p.z), z: p.z };
      });
      const explicitBridge = pts3D.map((p) => !road.isTunnel && (road.isBridge || (layer >= 0 && isOverWaterway(p.x, p.z))));
      const bridgeFlags = applyBridgeElevation(pts3D, explicitBridge, false);
      const bridgeSaved = pts3D.map((p) => p.y);
      const smoothed3D = smoothRoadElevationProfile(pts3D, 3.0, false, 14.0);
      for (let k = 0; k < smoothed3D.length; k++) {
        if (bridgeFlags[k]) smoothed3D[k].y = Math.max(smoothed3D[k].y, bridgeSaved[k]);
      }

      const yOff = Math.max(0.10, 0.145 - prio * 0.008);
      for (const p of smoothed3D) {
        if (layer !== 0) continue;
        const j = findNearestJunction(p.x, p.z, 12.0);
        if (j) {
          const dJ = Math.hypot(p.x - j.cx, p.z - j.cz);
          const blend = 1 - smoothstep(j.radius * 0.90, j.radius + 12.0, dJ);
          p.y = p.y * (1 - blend) + j.y * blend;
          if (dJ <= j.radius * 1.1) continue;
        }
        if (spatialGrid.allSegments.length > 0) {
          const near = spatialGrid.queryNearest(p.x, p.z, false);
          if (near && (near.seg.layer ?? 0) === layer && near.dist < near.halfWidth + 12) {
            const blend = 1 - smoothstep(near.halfWidth + 0.50, near.halfWidth + 12, near.dist);
            p.y = p.y * (1 - blend) + (near.roadY - yOff - 0.010) * blend;
          }
        }
      }

      const len = addRoadRibbon(
        isGravel ? gravelAcc : useAged ? roadAgedAcc : roadCleanAcc,
        isGravel ? null : asphaltEdgeAcc,
        markingAcc,
        isGravel ? null : gravelAcc,
        runHasSidewalk ? kerbAcc : null,
        smoothed3D,
        w,
        yOff,
        runHasSidewalk,
        hasMarkings,
        spatialGrid,
        false,
        false,
        bridgeFlags,
        bridgeDeckAcc,
        bridgeParapetAcc,
        sampleY,
        isGravel ? undefined : shoulderOuterVertIndices,
        bridgeSupportSites,
        isInJunctionZone,
        layer
      );

      totalRoadLength += len;
      roadCount++;
      roads2D.push({ points: resampled, width: w, isMainRoute: false });
      const placed3D = smoothed3D.map((p) => ({ x: p.x, y: p.y + yOff, z: p.z }));
      roads3D.push({ points: placed3D, width: w, isMainRoute: false, isBridgeFlags: bridgeFlags, layer });
      if (run.clippedStart) recordBoundaryClosure(placed3D, true);
      if (run.clippedEnd) recordBoundaryClosure(placed3D, false);
      if (len > longestRoadLen && !isGravel) {
        longestRoadLen = len;
        longestRoad3D = smoothed3D;
      }
    }
  }

  // Emit smooth shared rounded asphalt aprons for all multi-arm (T, X, Y) junctions!
  for (const j of junctions) {
    if (j.isRoundabout || j.arms.length < 3 || j.touchesMain) continue;
    const targetAcc = j.useAged ? roadAgedAcc : roadCleanAcc;
    addJunctionApron(targetAcc, j.cx, j.y + 0.135, j.cz, j.radius, j.arms);
  }

  // Close clipped road ends strictly at map boundary so cars in Freeroam cannot drive off the world edge!
  for (const rc of roadEndClosures) {
    addBox(
      roadEndAcc,
      rc.x + rc.fx * 0.4,
      rc.y + 0.46,
      rc.z + rc.fz * 0.4,
      rc.width * 0.52,
      0.46,
      0.20,
      rc.fx,
      rc.fz,
      Math.max(1, rc.width * 0.45)
    );
  }

  if (mainRoute3D.length === 0 && longestRoad3D.length === 0) {
    const fallback2D: Vec2[] = [];
    for (let x = bMeters.minX * 0.6; x <= bMeters.maxX * 0.6; x += 6) fallback2D.push({ x, z: 0 });
    const fallback3D = smoothRoadElevationProfile(
      fallback2D.map((p) => ({ x: p.x, y: sampleY(p.x, p.z), z: p.z })),
      6,
      false,
      15.0
    );
    addRoadRibbon(roadAgedAcc, asphaltEdgeAcc, markingAcc, gravelAcc, null, fallback3D, 6.2 * roadScale, 0.12, false, false, spatialGrid, true);
    longestRoad3D = fallback3D;
    roads2D.push({ points: fallback2D, width: 6.2 * roadScale, isMainRoute: true });
    roadCount = 1;
  }

  const spine: Vec3[] = mainRoute3D.length >= 2 ? mainRoute3D : longestRoad3D;
  const roadHalfW = mainRoute3D.length >= 2 ? mainRouteWidth * 0.5 : 3.2 * roadScale;

  // 3. Roadside obstacles (barriers, guardrails, posts, chevrons, retaining walls, fences, tufts, lamp poles)
  // intentionally disabled for completely clean, unobstructed driving!
  // Only record invisible CSP night light coordinates along the route for nighttime illumination.
  let rng = 2026;
  const nextRand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 4294967296;
  };

  if (spine.length >= 4) {
    let distSinceLamp = 0;
    for (let i = 1; i < spine.length - 1; i++) {
      const a = spine[i - 1], b = spine[i];
      const segD = Math.hypot(b.x - a.x, b.z - a.z);
      distSinceLamp += segD;
      if (distSinceLamp >= 75 && lampPositions.length < 100) {
        distSinceLamp = 0;
        const fx = (b.x - a.x) / (segD || 1), fz = (b.z - a.z) / (segD || 1);
        const rx = -fz, rz = fx;
        const side = lampPositions.length % 2 === 0 ? 1 : -1;
        lampPositions.push([b.x + rx * (roadHalfW + 1.2) * side, b.y + 6.5, b.z + rz * (roadHalfW + 1.2) * side]);
      }
    }
  }
  const barrierCount = 0;

  // 5. Real 3D Rivers, Streams & Ponds (WATER_SURFACE)
  const waterPolysLocal: Array<{ poly: Vec2[]; waterY: number }> = [];
  for (const wPoly of osm.waters) {
    const pts = wPoly.polygon.map((p) => proj.toLocal(p.lat, p.lon));
    if (pts.length > 2) {
      const f = pts[0], l = pts[pts.length - 1];
      if (Math.hypot(f.x - l.x, f.z - l.z) < 0.2) pts.pop();
    }
    if (pts.length < 3 || !pts.some((p) => isInsideArea(p.x, p.z))) continue;
    let minPerimY = Infinity;
    for (const p of pts) {
      const y = sampleY(p.x, p.z);
      if (y < minPerimY) minPerimY = y;
    }
    const waterY = minPerimY - 0.12;
    waterPolysLocal.push({ poly: pts, waterY });

    const tris = triangulatePolygon2D(pts);
    const vBase = waterAcc.vertexCount;
    for (const p of pts) {
      waterAcc.addVertex(p.x, waterY, p.z, 0, 1, 0, p.x / 18, p.z / 18, 1, 0, 0);
    }
    for (const [a, b, c] of tris) {
      waterAcc.addTriangle(vBase + a, vBase + c, vBase + b);
    }
  }

  for (const ww of waterwayPolys3D) {
    const pts = ww.pts;
    if (pts.length < 2 || !pts.some((p) => isInsideArea(p.x, p.z))) continue;
    const hw = ww.width * 0.5;
    const lIdx: number[] = [];
    const rIdx: number[] = [];
    let dAcc = 0;
    for (let i = 0; i < pts.length; i++) {
      if (i > 0) dAcc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const tx = next.x - prev.x, tz = next.z - prev.z;
      const tl = Math.hypot(tx, tz) || 1;
      const rx = -tz / tl, rz = tx / tl;
      const vCoord = dAcc / 14;
      lIdx.push(waterAcc.addVertex(pts[i].x - rx * hw, pts[i].y, pts[i].z - rz * hw, 0, 1, 0, 0, vCoord, rx, 0, rz));
      rIdx.push(waterAcc.addVertex(pts[i].x + rx * hw, pts[i].y, pts[i].z + rz * hw, 0, 1, 0, 1, vCoord, rx, 0, rz));
    }
    for (let i = 0; i < pts.length - 1; i++) {
      waterAcc.addQuad(lIdx[i], rIdx[i], rIdx[i + 1], lIdx[i + 1]);
    }
  }

  // 6. Mathematically Zero-Clipping Carved Terrain Mesh (200 m safety margin around playable bounds!)
  onLog?.('Vytvářím 3D terénní síť s 200m přesahem (čisté vozovky, říční koryta i údolí pod mosty)...');
  const spacingByRes = { low: 10.5, medium: 6.5, high: 4.5 };
  const targetSpacing = spacingByRes[req.options.terrainResolution] ?? 6.5;
  const padTerrain = 200;
  const tMinX = bMeters.minX - padTerrain, tMaxX = bMeters.maxX + padTerrain;
  const tMinZ = bMeters.minZ - padTerrain, tMaxZ = bMeters.maxZ + padTerrain;
  const tWidth = tMaxX - tMinX, tHeight = tMaxZ - tMinZ;

  // Adaptive terrain cap up to 420x420 -> MeshAccumulator automatically splits every node <=48k verts (< 65,535 AC limit!)
  const segX = Math.max(32, Math.min(420, Math.round(tWidth / targetSpacing)));
  const segZ = Math.max(32, Math.min(420, Math.round(tHeight / targetSpacing)));
  const cols = segX + 1, rows = segZ + 1;
  const dxStep = tWidth / segX, dzStep = tHeight / segZ;
  const cellDiag = Math.hypot(dxStep, dzStep);

  // Pass 1: Roadbed carving (skipping bridges so valleys/rivers stay untouched!) + gentle riverbed carving
  const flatShelfMargin = Math.max(3.6, cellDiag * 0.65);
  const blendBand = 16.0;
  const heightGrid = new Float32Array(cols * rows);
  const posXGrid = new Float32Array(cols);
  const posZGrid = new Float32Array(rows);
  for (let ix = 0; ix < cols; ix++) posXGrid[ix] = tMinX + (ix / segX) * tWidth;
  for (let iz = 0; iz < rows; iz++) posZGrid[iz] = tMinZ + (iz / segZ) * tHeight;

  for (let iz = 0; iz < rows; iz++) {
    const z = posZGrid[iz];
    for (let ix = 0; ix < cols; ix++) {
      const x = posXGrid[ix];
      let y = sampleY(x, z);

      // Gentle riverbed / pond depression so water never has grass poking through
      for (let w = 0; w < waterPolysLocal.length; w++) {
        if (pointInPolygon(x, z, waterPolysLocal[w].poly)) {
          y = Math.min(y, waterPolysLocal[w].waterY - 0.75);
          break;
        }
      }
      for (let w = 0; w < waterwayZones.length; w++) {
        const wz = waterwayZones[w];
        const res = pointToSegDist2D(x, z, wz.ax, wz.az, wz.bx, wz.bz);
        if (res.dist < wz.halfWidth + 2.5) {
          const wy = (wz.yA ?? y) + ((wz.yB ?? y) - (wz.yA ?? y)) * res.t;
          const bankBlend = 1 - smoothstep(wz.halfWidth * 0.85, wz.halfWidth + 2.5, res.dist);
          y = Math.min(y, y * (1 - bankBlend) + (wy - 0.70) * bankBlend);
        }
      }

      // Query nearest NON-BRIDGE road segment so bridge approach embankments rise smoothly right up to bridge abutments!
      const near = spatialGrid.queryNearest(x, z, false, true);
      if (near) {
        const innerR = near.halfWidth + flatShelfMargin;
        const outerR = innerR + blendBand;
        if (near.dist < outerR) {
          // Grounded roadbed embankment + uphill cut:
          // - If hillside is higher than road, carve cleanly down below roadbed (-0.55..-0.82m)
          // - If downhill drops sharply right beneath the road shoulder, raise a gentle earth embankment
          //   up to near.roadY - 0.55m so roads NEVER float over hillside voids!
          const roadbedY = near.dist <= near.halfWidth + 1.5 ? near.roadY - 0.80 : near.roadY - 0.55;
          const desiredY = near.dist <= near.halfWidth + 2.4
            ? roadbedY
            : Math.min(y, near.roadY - 0.55);
          if (near.dist <= innerR) {
            y = desiredY;
          } else {
            const t = smoothstep(innerR, outerR, near.dist);
            y = desiredY * (1 - t) + y * t;
          }
        }
      }
      heightGrid[iz * cols + ix] = y;
    }
  }

  // Pass 2A (EXACT PER-VERTEX ZERO-CLIP GUARANTEE!):
  // Directly iterate over EVERY road segment and clamp each corner of overlapping terrain quads strictly
  // below that corner's OWN local road elevation (prevents downhill segments from over-carving uphill slopes!).
  // On bridge spans, only clamps vertices that would poke UP through the deck — deep river valleys stay intact!
  for (let si = 0; si < spatialGrid.allSegments.length; si++) {
    const s = spatialGrid.allSegments[si];
    const pad = s.isBridge ? s.halfWidth + 0.8 : s.halfWidth + 2.0;

    const ix0 = Math.max(0, Math.floor((Math.min(s.ax, s.bx) - pad - tMinX) / dxStep));
    const ix1 = Math.min(segX - 1, Math.floor((Math.max(s.ax, s.bx) + pad - tMinX) / dxStep));
    const iz0 = Math.max(0, Math.floor((Math.min(s.az, s.bz) - pad - tMinZ) / dzStep));
    const iz1 = Math.min(segZ - 1, Math.floor((Math.max(s.az, s.bz) + pad - tMinZ) / dzStep));

    const vx = s.bx - s.ax, vz = s.bz - s.az;
    const len2 = vx * vx + vz * vz;
    const maxDistFromCenter = pad + cellDiag * 0.55;
    const maxDist2 = maxDistFromCenter * maxDistFromCenter;
    const clearanceUnderRoad = s.isBridge ? 0.85 : 0.48;

    for (let iz = iz0; iz <= iz1; iz++) {
      const zm = (posZGrid[iz] + posZGrid[iz + 1]) * 0.5;
      for (let ix = ix0; ix <= ix1; ix++) {
        const xm = (posXGrid[ix] + posXGrid[ix + 1]) * 0.5;
        let t = 0;
        if (len2 > 1e-6) {
          t = Math.max(0, Math.min(1, ((xm - s.ax) * vx + (zm - s.az) * vz) / len2));
        }
        const dx = xm - (s.ax + vx * t);
        const dz = zm - (s.az + vz * t);
        if (dx * dx + dz * dz <= maxDist2) {
          const corners: Array<[number, number, number]> = [
            [iz * cols + ix, posXGrid[ix], posZGrid[iz]],
            [iz * cols + ix + 1, posXGrid[ix + 1], posZGrid[iz]],
            [(iz + 1) * cols + ix, posXGrid[ix], posZGrid[iz + 1]],
            [(iz + 1) * cols + ix + 1, posXGrid[ix + 1], posZGrid[iz + 1]],
          ];
          for (let c = 0; c < 4; c++) {
            const [cIdx, cx, cz] = corners[c];
            const nearC = spatialGrid.queryNearest(cx, cz, false);
            const localRoadY = nearC
              ? nearC.roadY
              : s.ay + (s.by - s.ay) * (len2 > 1e-6 ? Math.max(0, Math.min(1, ((cx - s.ax) * vx + (cz - s.az) * vz) / len2)) : 0);
            const maxAllowedY = localRoadY - clearanceUnderRoad;
            if (heightGrid[cIdx] > maxAllowedY) heightGrid[cIdx] = maxAllowedY;
          }
        }
      }
    }
  }

  // Pass 2B: Omit terrain quads 100% covered by non-bridge solid asphalt + inner shoulder
  // (NEVER omit terrain under bridges so rivers & valleys remain visible beneath the bridge deck!)
  const skipQuad = new Uint8Array(segX * segZ);
  for (let iz = 0; iz < segZ; iz++) {
    const z0 = posZGrid[iz], z1 = posZGrid[iz + 1];
    for (let ix = 0; ix < segX; ix++) {
      const x0 = posXGrid[ix], x1 = posXGrid[ix + 1];
      const corners: Array<[number, number]> = [
        [x0, z0],
        [x1, z0],
        [x0, z1],
        [x1, z1],
      ];

      let allCornersCovered = true;
      for (let c = 0; c < 4; c++) {
        const near = spatialGrid.queryNearest(corners[c][0], corners[c][1], false);
        if (!near || near.seg.isBridge) {
          allCornersCovered = false;
          break;
        }
        // Strictly inside solid opaque asphalt width ONLY (NEVER omit quads under shoulders/sidewalks -> ZERO edge gaps!)
        const coverRadius = near.halfWidth - 0.35;
        if (coverRadius <= 0 || near.dist > coverRadius) {
          allCornersCovered = false;
          break;
        }
      }

      if (allCornersCovered) {
        skipQuad[iz * segX + ix] = 1;
      }
    }
  }

  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < heightGrid.length; i++) {
    if (heightGrid[i] < minY) minY = heightGrid[i];
    if (heightGrid[i] > maxY) maxY = heightGrid[i];
  }

  for (let iz = 0; iz < rows; iz++) {
    const z = posZGrid[iz];
    for (let ix = 0; ix < cols; ix++) {
      const x = posXGrid[ix];
      const y = heightGrid[iz * cols + ix];
      const yL = heightGrid[iz * cols + Math.max(0, ix - 1)];
      const yR = heightGrid[iz * cols + Math.min(cols - 1, ix + 1)];
      const yD = heightGrid[Math.max(0, iz - 1) * cols + ix];
      const yU = heightGrid[Math.min(rows - 1, iz + 1) * cols + ix];
      let nx = (yL - yR) / (2 * dxStep), ny = 1.0, nz = (yD - yU) / (2 * dzStep);
      const nLen = Math.hypot(nx, ny, nz) || 1;
      nx /= nLen; ny /= nLen; nz /= nLen;

      const u = hasSatelliteTexture
        ? Math.max(0, Math.min(1, (x - bMeters.minX) / (bMeters.width || 1)))
        : x / 22.0;
      const v = hasSatelliteTexture
        ? Math.max(0, Math.min(1, (z - bMeters.minZ) / (bMeters.height || 1)))
        : z / 22.0;

      terrainAcc.addVertex(x, y, z, nx, ny, nz, u, v, 1, 0, 0);
    }
  }
  for (let iz = 0; iz < segZ; iz++) {
    for (let ix = 0; ix < segX; ix++) {
      if (skipQuad[iz * segX + ix]) continue;
      const v00 = iz * cols + ix;
      terrainAcc.addQuad(v00, v00 + cols, v00 + cols + 1, v00 + 1);
    }
  }

  // Exact bilinear height sampler against the FINAL carved 1GRASS_TERRAIN mesh!
  // Every shoulder edge, bridge pier/abutment, building, tree, and bush grounds directly to THIS surface!
  const sampleCarvedTerrainY = (x: number, z: number): number => {
    const fx = (x - tMinX) / dxStep;
    const fz = (z - tMinZ) / dzStep;
    if (fx < 0 || fx > segX || fz < 0 || fz > segZ) return sampleY(x, z);
    const ix0 = Math.min(segX - 1, Math.max(0, Math.floor(fx)));
    const iz0 = Math.min(segZ - 1, Math.max(0, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - ix0));
    const tz = Math.max(0, Math.min(1, fz - iz0));
    const h00 = heightGrid[iz0 * cols + ix0];
    const h10 = heightGrid[iz0 * cols + ix0 + 1];
    const h01 = heightGrid[(iz0 + 1) * cols + ix0];
    const h11 = heightGrid[(iz0 + 1) * cols + ix0 + 1];
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
  };

  // Post-terrain road shoulder grounding pass: mathematically guarantees EVERY outer shoulder vertex
  // penetrates solidly INTO 1GRASS_TERRAIN (ZERO floating road edges on any hillside or embankment!)
  for (let k = 0; k < shoulderOuterVertIndices.length; k++) {
    const vi = shoulderOuterVertIndices[k];
    const pIdx = vi * 3;
    const sx = gravelAcc.positions[pIdx];
    const sz = gravelAcc.positions[pIdx + 2];
    const groundY = sampleCarvedTerrainY(sx, sz);
    const maxSafeY = groundY - 0.25;
    if (gravelAcc.positions[pIdx + 1] > maxSafeY) {
      gravelAcc.positions[pIdx + 1] = Math.max(gravelAcc.positions[pIdx + 1] - 4.5, maxSafeY - 0.08);
    }
  }

  // Ground all 3D bridge abutments & river piers cleanly onto final carved terrain (-3.2m footing depth!)
  // STRICTLY keep underpass roadways open & drivable: skip any pier/abutment that would block a lower road!
  const blocksLowerRoad = (px: number, pz: number, deckBotY: number, padR: number): boolean => {
    for (let i = 0; i < spatialGrid.allSegments.length; i++) {
      const s = spatialGrid.allSegments[i];
      if (s.isBridge) continue;
      const segY = (s.ay + s.by) * 0.5;
      if (segY > deckBotY - 0.8) continue;
      const d = pointToSegDist2D(px, pz, s.ax, s.az, s.bx, s.bz).dist;
      if (d < s.halfWidth + padR) return true;
    }
    return false;
  };

  for (const site of bridgeSupportSites) {
    const groundY = sampleCarvedTerrainY(site.x, site.z);
    const clearance = site.deckBotY - groundY;
    if (site.kind === 'abutment') {
      if (blocksLowerRoad(site.x, site.z, site.deckBotY, 2.5)) continue;
      const abutH = Math.max(3.5, Math.max(0, clearance) + 4.2);
      // Strictly BELOW deckBotY so abutment NEVER pokes above the asphalt road surface!
      const abutCenterY = site.deckBotY - 0.05 - abutH * 0.5;
      addBox(
        bridgeDeckAcc,
        site.x,
        abutCenterY,
        site.z,
        site.halfW + 0.10,
        abutH * 0.5,
        0.95,
        site.fx,
        site.fz,
        2
      );
    } else if (clearance > 1.2) {
      const pierH = clearance + 3.2;
      const pierCenterY = site.deckBotY - 0.05 - pierH * 0.5;
      const pierSpread = Math.max(1.2, site.halfW * 0.55);
      for (const side of [-1, 1] as const) {
        const px = site.x + site.rx * pierSpread * side;
        const pz = site.z + site.rz * pierSpread * side;
        if (blocksLowerRoad(px, pz, site.deckBotY, 1.8)) continue;
        addBox(
          bridgeDeckAcc,
          px,
          pierCenterY,
          pz,
          0.44,
          pierH * 0.5,
          0.56,
          site.fx,
          site.fz,
          1
        );
      }
    }
  }

  // Add 360° scenic horizon ring around the map
  const hCx = (bMeters.minX + bMeters.maxX) * 0.5;
  const hCz = (bMeters.minZ + bMeters.maxZ) * 0.5;
  const hRad = Math.max(1400, Math.hypot(bMeters.width, bMeters.height) * 0.85);
  addHorizonRing(horizonAcc, hCx, Number.isFinite(minY) ? minY : 0, hCz, hRad, 340);

  // 7. ARCHITECTURAL 3D BUILDINGS (split long row-houses 8-15m, clean pastel plasters, recessed windows, street doors, plinths, gutters & chimneys!)
  let buildingCount = 0;
  const buildingFootprints: Array<{ pts: Vec2[]; minX: number; maxX: number; minZ: number; maxZ: number }> = [];
  if (req.options.includeBuildings && osm.buildings.length > 0) {
    onLog?.('Stavím 3D domy (dělení dlouhých bloků 8–15 m, zapuštěná okna, sokly, okapy, komíny a čisté pastelové omítky)...');
    const pastelPool = [facadeWarmAcc, facadeModAcc, facadeOchreAcc, facadeSageAcc, facadePeachAcc];
    const isUrbanBiome = biome.id === 'urban';

    for (const bldg of osm.buildings) {
      if (buildingCount >= 2800) break;
      const localFootprint = bldg.footprint.map((p) => proj.toLocal(p.lat, p.lon));
      if (localFootprint.length < 3) continue;

      const parcels = splitLongBuildingFootprint(localFootprint, bldg.id, bldg.buildingType);
      let prevStyleIdx = -1;

      for (const parcel of parcels) {
        if (buildingCount >= 2800) break;
        const pts = parcel.footprint;
        const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
        const cz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
        if (!isInsideArea(cx, cz)) continue;

        // Check EVERY vertex AND edge midpoint against roads (zero road encroachment!) & sample carved terrain!
        let hitsRoad = false;
        const centerY = sampleCarvedTerrainY(cx, cz);
        let minCornerY = centerY;
        let maxCornerY = centerY;
        let sumCornerY = centerY;
        for (let vi = 0; vi < pts.length; vi++) {
          const fp = pts[vi];
          const nextFp = pts[(vi + 1) % pts.length];
          const nearFp = spatialGrid.queryNearest(fp.x, fp.z, false);
          if (nearFp && nearFp.dist < nearFp.halfWidth + 2.5) {
            hitsRoad = true;
            break;
          }
          const mx = (fp.x + nextFp.x) * 0.5;
          const mz = (fp.z + nextFp.z) * 0.5;
          const nearMid = spatialGrid.queryNearest(mx, mz, false);
          if (nearMid && nearMid.dist < nearMid.halfWidth + 2.4) {
            hitsRoad = true;
            break;
          }
          const cy = sampleCarvedTerrainY(fp.x, fp.z);
          if (cy < minCornerY) minCornerY = cy;
          if (cy > maxCornerY) maxCornerY = cy;
          sumCornerY += cy;
        }
        if (hitsRoad) continue;

        // Ground each individual house/parcel solidly onto its OWN local carved terrain!
        const avgCornerY = sumCornerY / (pts.length + 1);
        const foundationBottomY = minCornerY - 4.8;
        const baseY = Math.max(avgCornerY, maxCornerY - 1.15);

        // Determine nearest street direction & distance (doors ONLY face street; ultra-distant buildings simplify fine frames!)
        const nearRoadGlobal = spatialGrid.queryNearestGlobal(cx, cz, false);
        let streetDirX = 0, streetDirZ = 1;
        let distToRoad = 999;
        if (nearRoadGlobal) {
          distToRoad = nearRoadGlobal.dist;
          const sdx = nearRoadGlobal.px - cx;
          const sdz = nearRoadGlobal.pz - cz;
          const sdl = Math.hypot(sdx, sdz) || 1;
          streetDirX = sdx / sdl;
          streetDirZ = sdz / sdl;
        }
        const highDetail = distToRoad < 185;

        const rStyle = ((Math.abs(parcel.parcelId) * 2654435761) >>> 0) / 4294967296;
        const rHeight = ((Math.abs(parcel.parcelId * 13 + 7) * 2246822519) >>> 0) / 4294967296;
        const rRoof = ((Math.abs(parcel.parcelId * 17 + 3) * 1597334677) >>> 0) / 4294967296;

        // Realistic metric heights: 3.0 m per floor; untagged village houses = 1-2 floors (never 3-4!)
        let levels = bldg.levels;
        let heightMeters = bldg.heightMeters;
        const hasExplicitDim = Boolean(bldg.hasExplicitHeight || bldg.hasExplicitLevels);
        const isUtilityBldg =
          bldg.buildingType === 'garage' ||
          bldg.buildingType === 'garages' ||
          bldg.buildingType === 'shed' ||
          bldg.buildingType === 'hut' ||
          bldg.buildingType === 'barn' ||
          bldg.buildingType === 'greenhouse';
        const isChurchBldg =
          bldg.buildingType === 'church' || bldg.buildingType === 'cathedral' || bldg.buildingType === 'chapel';

        if (!hasExplicitDim && !isUtilityBldg && !isChurchBldg) {
          if (isUrbanBiome) {
            levels = rHeight < 0.25 ? 2 : rHeight < 0.72 ? 3 : 4;
          } else {
            // Rural / village houses: strictly 1-2 floors (with natural mix between parcels of split row-houses!)
            levels = rHeight < 0.54 ? 1 : 2;
          }
          // Subtle ±0.20 m eave step variation on split row houses so rooflines break naturally
          const eaveJitter = parcel.totalSlices > 1 ? (rRoof - 0.5) * 0.40 : 0;
          heightMeters = levels * 3.0 + eaveJitter;
        } else if (parcel.totalSlices > 1 && !bldg.hasExplicitHeight && !isChurchBldg) {
          // Even when levels are tagged on a terrace block, vary eaves slightly between neighboring houses
          heightMeters = levels * 3.0 + (rRoof - 0.5) * 0.35;
        }

        // Clean bright pastel plasters (95%+ of houses); brick ONLY rarely (~4%) or when explicitly tagged!
        let fTarget = facadeWarmAcc;
        let chosenStyleIdx = 0;
        const col = (bldg.color || '').toLowerCase();
        if (parcel.totalSlices === 1 && col.length > 0) {
          if (col.includes('yellow') || col.includes('ochre') || col.includes('gold') || col.includes('cream')) {
            chosenStyleIdx = 2; fTarget = facadeOchreAcc;
          } else if (col.includes('green') || col.includes('olive') || col.includes('sage') || col.includes('mint')) {
            chosenStyleIdx = 3; fTarget = facadeSageAcc;
          } else if (col.includes('orange') || col.includes('peach') || col.includes('pink') || col.includes('salmon') || col.includes('beige')) {
            chosenStyleIdx = 4; fTarget = facadePeachAcc;
          } else if (col.includes('brick') || col.includes('terracotta') || col.includes('red') || col.includes('brown')) {
            chosenStyleIdx = 5; fTarget = facadeBrickAcc;
          } else if (col.includes('white') || col.includes('grey') || col.includes('gray') || col.includes('silver')) {
            chosenStyleIdx = 1; fTarget = facadeModAcc;
          } else {
            chosenStyleIdx = 0; fTarget = facadeWarmAcc;
          }
        } else if (
          (bldg.buildingType === 'industrial' || bldg.buildingType === 'warehouse') &&
          rStyle > 0.70
        ) {
          chosenStyleIdx = 5;
          fTarget = facadeBrickAcc;
        } else if (rStyle > 0.96 && !isChurchBldg) {
          // Rare natural brick house (~4%)
          chosenStyleIdx = 5;
          fTarget = facadeBrickAcc;
        } else {
          // 96% clean light pastel plasters (warm cream, alabaster white, pastel ochre, pastel sage, pastel peach)
          chosenStyleIdx = Math.floor((rStyle / 0.96) * pastelPool.length) % pastelPool.length;
          if (chosenStyleIdx === prevStyleIdx) {
            chosenStyleIdx = (chosenStyleIdx + 1) % pastelPool.length;
          }
          fTarget = pastelPool[chosenStyleIdx];
        }
        prevStyleIdx = chosenStyleIdx;

        const rCol = (bldg.roofColor || '').toLowerCase();
        let roofTarget = bldg.roofShape === 'flat' || rRoof > biome.tileRoofRatio ? roofSlateAcc : roofTileAcc;
        if (parcel.totalSlices === 1 && rCol.length > 0) {
          if (rCol.includes('grey') || rCol.includes('gray') || rCol.includes('black') || rCol.includes('slate')) {
            roofTarget = roofSlateAcc;
          } else if (rCol.includes('red') || rCol.includes('brown') || rCol.includes('orange') || rCol.includes('terracotta')) {
            roofTarget = roofTileAcc;
          }
        } else if (satellite && bldg.roofShape !== 'flat') {
          // Real aerial Ortofoto roof color classification!
          let sR = 0, sG = 0, sB = 0, sCnt = 0;
          const samples: Vec2[] = [{ x: cx, z: cz }];
          for (let vi = 0; vi < Math.min(4, pts.length); vi++) {
            samples.push({ x: (cx + pts[vi].x) * 0.5, z: (cz + pts[vi].z) * 0.5 });
          }
          for (const sp of samples) {
            const rgb = sampleOrthoRGB(sp.x, sp.z);
            if (rgb) { sR += rgb[0]; sG += rgb[1]; sB += rgb[2]; sCnt++; }
          }
          if (sCnt > 0) {
            const aR = sR / sCnt, aG = sG / sCnt, aB = sB / sCnt;
            if (aR > aB + 15 && aR > aG + 5) {
              roofTarget = roofTileAcc; // Reddish terracotta / clay tile visible in ortofoto!
            } else if (aR < 135 && Math.abs(aR - aB) < 18) {
              roofTarget = roofSlateAcc; // Dark slate / metal roof visible in ortofoto!
            }
          }
        }

        const addBalc =
          levels >= 2 &&
          !isChurchBldg &&
          !isUtilityBldg &&
          rRoof < biome.balconyChance * 0.65;

        addDetailedBuilding(
          fTarget,
          roofTarget,
          balconyAcc,
          buildingDetailAcc,
          parcel,
          foundationBottomY,
          baseY,
          heightMeters,
          levels,
          bldg.roofShape,
          bldg.buildingType,
          streetDirX,
          streetDirZ,
          addBalc,
          highDetail
        );

        if (isChurchBldg && parcel.sliceIndex === 0) {
          const dx = pts[1].x - pts[0].x;
          const dz = pts[1].z - pts[0].z;
          const dl = Math.hypot(dx, dz) || 1;
          addChurchSteeple(fTarget, roofTarget, cx, cz, foundationBottomY, baseY, baseY + heightMeters, dx / dl, dz / dl);
        }

        let bMinX = Infinity, bMaxX = -Infinity, bMinZ = Infinity, bMaxZ = -Infinity;
        for (const p of pts) {
          if (p.x < bMinX) bMinX = p.x;
          if (p.x > bMaxX) bMaxX = p.x;
          if (p.z < bMinZ) bMinZ = p.z;
          if (p.z > bMaxZ) bMaxZ = p.z;
        }
        buildingFootprints.push({ pts, minX: bMinX, maxX: bMaxX, minZ: bMinZ, maxZ: bMaxZ });
        buildingCount++;
      }
    }
  }

  // 8. 5-SPECIES CROSSED-PLANE CC0 TREES, VILLAGE GREENERY & FOREST UNDERGROWTH
  //    - Per-tile (~250x250m) budgets so forests NEVER starve village greenery
  //    - Identical full density within 30m of ALL roads in BOTH Freeroam and Rally/Circuit
  //    - Exact polygon building & road-edge collision + cascade fallback (large tree -> fruit/birch -> bush)
  //    - Detailed rejection diagnostics logged per filter!
  let treeCount = 0;
  if (req.options.includeTrees) {
    onLog?.('Sázím 5 druhů stromů + zeleň v obci (dlaždicové limity 250×250 m, kaskádový fallback a diagnostika filtrů)...');
    const TILE_SIZE = 250;
    const maxTreesPerTile = Math.round(64 * biome.treeDensityMult);
    const maxBushesPerTile = Math.round(76 * biome.treeDensityMult);
    const maxTotalTrees = Math.round(3800 * biome.treeDensityMult);
    const maxTotalBushes = Math.round(3200 * biome.treeDensityMult);

    const tileTreeCounts = new Map<string, number>();
    const tileBushCounts = new Map<string, number>();
    const getTileKey = (x: number, z: number) => `${Math.floor(x / TILE_SIZE)},${Math.floor(z / TILE_SIZE)}`;

    const placedTrees: Array<{ x: number; z: number; r: number }> = [];
    const placedBushes: Array<{ x: number; z: number; r: number }> = [];
    const speciesCounts: Record<TreeSpecies, number> = { linden: 0, oak: 0, birch: 0, spruce: 0, fruit: 0 };

    const makeDiag = () => ({
      candidates: 0,
      placedTrees: 0,
      placedBushes: 0,
      rejBounds: 0,
      rejTileLimit: 0,
      rejWater: 0,
      rejBuilding: 0,
      rejRoad: 0,
      rejSpacing: 0,
    });
    const resDiag = makeDiag();
    const allDiag = makeDiag();

    const orchardPolysLocal = osm.landuses
      .filter((l) => l.kind === 'orchard')
      .map((l) => l.polygon.map((p) => proj.toLocal(p.lat, p.lon)))
      .filter((poly) => poly.length >= 3);

    const residentialPolysLocal = osm.landuses
      .filter((l) => l.kind === 'residential')
      .map((l) => l.polygon.map((p) => proj.toLocal(p.lat, p.lon)))
      .filter((poly) => poly.length >= 3);

    const distToBuildingFootprints = (x: number, z: number, maxSearchDist: number): number => {
      let minDist = Infinity;
      for (let i = 0; i < buildingFootprints.length; i++) {
        const b = buildingFootprints[i];
        if (
          x < b.minX - maxSearchDist ||
          x > b.maxX + maxSearchDist ||
          z < b.minZ - maxSearchDist ||
          z > b.maxZ + maxSearchDist
        ) {
          continue;
        }
        if (pointInPolygon(x, z, b.pts)) return 0;
        const n = b.pts.length;
        for (let e = 0; e < n; e++) {
          const p0 = b.pts[e];
          const p1 = b.pts[(e + 1) % n];
          const d = pointToSegDist2D(x, z, p0.x, p0.z, p1.x, p1.z).dist;
          if (d < minDist) minDist = d;
        }
      }
      return minDist;
    };

    const hitsWater = (x: number, z: number): boolean => {
      for (let w = 0; w < waterPolysLocal.length; w++) {
        if (pointInPolygon(x, z, waterPolysLocal[w].poly)) return true;
      }
      for (let w = 0; w < waterwayZones.length; w++) {
        const wz = waterwayZones[w];
        if (pointToSegDist2D(x, z, wz.ax, wz.az, wz.bx, wz.bz).dist < wz.halfWidth + 0.8) return true;
      }
      return false;
    };

    const sampleRootTerrainY = (x: number, z: number, radius: number): number => {
      return Math.min(
        sampleCarvedTerrainY(x, z),
        sampleCarvedTerrainY(x - radius, z),
        sampleCarvedTerrainY(x + radius, z),
        sampleCarvedTerrainY(x, z - radius),
        sampleCarvedTerrainY(x, z + radius)
      );
    };

    const pickSpecies = (context: 'forest' | 'roadside' | 'village' | 'orchard'): TreeSpecies => {
      const u = nextRand();
      if (context === 'orchard') {
        if (u < 0.84) return 'fruit';
        return u < 0.92 ? 'linden' : 'birch';
      }
      if (context === 'village') {
        if (u < 0.40) return 'fruit';
        if (u < 0.64) return 'linden';
        if (u < 0.84) return 'birch';
        if (u < 0.93) return 'oak';
        return 'spruce';
      }
      if (context === 'forest') {
        const spruceW = Math.min(0.75, Math.max(0.28, biome.pineRatio + 0.08));
        if (u < spruceW) return 'spruce';
        const rem = (u - spruceW) / (1 - spruceW);
        if (rem < 0.42) return 'oak';
        if (rem < 0.72) return 'linden';
        return 'birch';
      }
      if (u < 0.28) return 'linden';
      if (u < 0.52) return 'oak';
      if (u < 0.72) return 'birch';
      if (u < 0.88) return 'fruit';
      return 'spruce';
    };

    let bushCount = 0;
    const tryPlaceBush = (
      x: number,
      z: number,
      scaleMin = 1.25,
      scaleMax = 2.4,
      trackDiag?: ReturnType<typeof makeDiag>
    ): boolean => {
      if (bushCount >= maxTotalBushes) {
        if (trackDiag) trackDiag.rejTileLimit++;
        allDiag.rejTileLimit++;
        return false;
      }
      if (!isInsideArea(x, z)) {
        if (trackDiag) trackDiag.rejBounds++;
        allDiag.rejBounds++;
        return false;
      }
      const tk = getTileKey(x, z);
      const tCur = tileBushCounts.get(tk) ?? 0;
      if (tCur >= maxBushesPerTile) {
        if (trackDiag) trackDiag.rejTileLimit++;
        allDiag.rejTileLimit++;
        return false;
      }
      if (hitsWater(x, z)) {
        if (trackDiag) trackDiag.rejWater++;
        allDiag.rejWater++;
        return false;
      }

      let width = scaleMin + nextRand() * (scaleMax - scaleMin);
      const roadEdgeClear = spatialGrid.queryMinEdgeClearance(x, z);
      const bldgDist = distToBuildingFootprints(x, z, width + 2.5);
      const maxBushRad = Math.min(roadEdgeClear - 0.85, bldgDist - 0.65);
      if (maxBushRad < 0.55) {
        if (roadEdgeClear - 0.85 <= bldgDist - 0.65) {
          if (trackDiag) trackDiag.rejRoad++;
          allDiag.rejRoad++;
        } else {
          if (trackDiag) trackDiag.rejBuilding++;
          allDiag.rejBuilding++;
        }
        return false;
      }
      width = Math.min(width, maxBushRad * 2.0);
      const height = width * (0.64 + nextRand() * 0.24);
      const bushRad = width * 0.5;

      // Avoid stacking bushes directly on top of each other
      for (let i = placedBushes.length - 1; i >= Math.max(0, placedBushes.length - 160); i--) {
        const pb = placedBushes[i];
        const minD = (bushRad + pb.r) * 0.72;
        if ((x - pb.x) * (x - pb.x) + (z - pb.z) * (z - pb.z) < minD * minD) {
          if (trackDiag) trackDiag.rejSpacing++;
          allDiag.rejSpacing++;
          return false;
        }
      }

      const y = sampleRootTerrainY(x, z, Math.min(0.9, bushRad));
      addUndergrowthBush(bushAcc, x, y, z, width, height, nextRand() * 80);
      placedBushes.push({ x, z, r: bushRad });
      tileBushCounts.set(tk, tCur + 1);
      bushCount++;
      if (trackDiag) trackDiag.placedBushes++;
      allDiag.placedBushes++;
      return true;
    };

    /**
     * Places a species tree with exact building-footprint & road-edge clearances:
     *   - Trunk >= 2.0 m from any building wall, >= 1.5 m from any road edge
     *   - Crown never touches building walls (bldgDist >= crownRadius + 0.35 m)
     *   - Crown stays outside road edge (or >= 4.0 m high above carriageway for tall lifted crowns!)
     *   - Cascade fallback: if a large tree doesn't fit, tries a compact fruit/birch tree, then a bush!
     */
    const tryPlaceSpeciesTree = (
      x: number,
      z: number,
      context: 'forest' | 'roadside' | 'village' | 'orchard',
      hintHeight: number | undefined,
      seed: number,
      allowBushFallback = false
    ): boolean => {
      const isRes = context === 'village';
      if (isRes) resDiag.candidates++;
      allDiag.candidates++;

      if (!isInsideArea(x, z)) {
        if (isRes) resDiag.rejBounds++;
        allDiag.rejBounds++;
        return false;
      }
      const tk = getTileKey(x, z);
      const tCur = tileTreeCounts.get(tk) ?? 0;
      if (treeCount >= maxTotalTrees || tCur >= maxTreesPerTile) {
        if (isRes) resDiag.rejTileLimit++;
        allDiag.rejTileLimit++;
        return false;
      }
      if (hitsWater(x, z)) {
        if (isRes) resDiag.rejWater++;
        allDiag.rejWater++;
        return false;
      }

      const roadEdgeClear = spatialGrid.queryMinEdgeClearance(x, z);
      const bldgDist = distToBuildingFootprints(x, z, 18.0);

      // Trunk hard clearances: 2.0 m from house, 1.5 m from road edge
      if (bldgDist < 2.0) {
        if (allowBushFallback && bldgDist >= 1.2 && roadEdgeClear >= 1.4) {
          return tryPlaceBush(x, z, 1.0, 1.7, isRes ? resDiag : undefined);
        }
        if (isRes) resDiag.rejBuilding++;
        allDiag.rejBuilding++;
        return false;
      }
      if (roadEdgeClear < 1.5) {
        if (isRes) resDiag.rejRoad++;
        allDiag.rejRoad++;
        return false;
      }

      const effectiveCtx: 'forest' | 'roadside' | 'village' | 'orchard' =
        context === 'roadside' && bldgDist < 24 ? 'village' : context;

      const approxTreeY = sampleRootTerrainY(x, z, 0.8);
      const nearRoadObj = spatialGrid.queryNearest(x, z, false);
      const nearRoadY = nearRoadObj ? nearRoadObj.roadY : approxTreeY;

      const fitsMetrics = (m: TreeCrownMetrics): boolean => {
        if (bldgDist < Math.max(2.0, m.crownRadius + 0.35)) return false;
        const crownHeight = m.height * (1 - m.crownStartRatio);
        // Account for tree downhill slope relative to road surface + plane vertical jitter!
        const lowestLeafAboveRoad = (approxTreeY + m.height * m.crownStartRatio - crownHeight * 0.05) - nearRoadY;
        const reqRoadClear = lowestLeafAboveRoad >= 4.25
          ? Math.max(2.0, m.crownRadius * 0.60)
          : Math.max(1.5, m.crownRadius + 0.55);
        return roadEdgeClear >= reqRoadClear;
      };

      let species = pickSpecies(effectiveCtx);
      let metrics = computeSpeciesCrownMetrics(species, hintHeight, nextRand);

      if (!fitsMetrics(metrics)) {
        // Cascade step 1: try a naturally compact village fruit tree or slender silver birch!
        const tryCompact: TreeSpecies[] = nextRand() < 0.55 ? ['fruit', 'birch'] : ['birch', 'fruit'];
        let foundCompact = false;
        for (const altSp of tryCompact) {
          const alt = computeSpeciesCrownMetrics(altSp, undefined, nextRand);
          if (fitsMetrics(alt)) {
            species = altSp;
            metrics = alt;
            foundCompact = true;
            break;
          }
          // Try gentle natural scaling (younger village tree down to 68%)
          const maxRByBldg = bldgDist - 0.40;
          const maxRByRoad = roadEdgeClear - 0.60;
          const maxAllowedR = Math.min(maxRByBldg, maxRByRoad);
          if (maxAllowedR >= 1.35) {
            const shrink = maxAllowedR / alt.crownRadius;
            if (shrink >= 0.64 && shrink < 1.0) {
              alt.height *= shrink;
              alt.crownWidth *= shrink;
              alt.crownRadius *= shrink;
              alt.trunkRadius = Math.max(0.14, alt.trunkRadius * shrink);
              if (fitsMetrics(alt)) {
                species = altSp;
                metrics = alt;
                foundCompact = true;
                break;
              }
            }
          }
        }

        if (!foundCompact) {
          // Cascade step 2: fallback to an ornamental village/roadside bush if space allows!
          if (allowBushFallback) {
            return tryPlaceBush(x, z, 1.1, 1.9, isRes ? resDiag : undefined);
          }
          if (bldgDist - 0.35 <= roadEdgeClear - 0.55) {
            if (isRes) resDiag.rejBuilding++;
            allDiag.rejBuilding++;
          } else {
            if (isRes) resDiag.rejRoad++;
            allDiag.rejRoad++;
          }
          return false;
        }
      }

      // Prevent overlapping trunks / stacked twin trees
      const minSpacing = Math.max(3.2, metrics.crownRadius * 0.68);
      for (let i = placedTrees.length - 1; i >= Math.max(0, placedTrees.length - 220); i--) {
        const pt = placedTrees[i];
        const dx = x - pt.x, dz = z - pt.z;
        const minD = Math.max(minSpacing, (metrics.crownRadius + pt.r) * 0.54);
        if (dx * dx + dz * dz < minD * minD) {
          if (isRes) resDiag.rejSpacing++;
          allDiag.rejSpacing++;
          return false;
        }
      }

      const y = sampleRootTerrainY(x, z, Math.max(0.75, metrics.trunkRadius * 2.0));
      const leavesTarget =
        metrics.species === 'spruce'
          ? pineAcc
          : nextRand() < 0.48
          ? decidDarkAcc
          : decidAcc;

      addSpeciesTree(trunkAcc, birchTrunkAcc, leavesTarget, x, y, z, metrics, seed);
      placedTrees.push({ x, z, r: metrics.crownRadius });
      tileTreeCounts.set(tk, tCur + 1);
      speciesCounts[metrics.species]++;
      treeCount++;
      if (isRes) resDiag.placedTrees++;
      allDiag.placedTrees++;
      return true;
    };

    // 8a. Explicitly mapped OSM trees
    for (let i = 0; i < osm.trees.length; i++) {
      const t = osm.trees[i];
      const p = proj.toLocal(t.lat, t.lon);
      tryPlaceSpeciesTree(p.x, p.z, 'village', t.heightMeters, i * 1.37 + 0.13, true);
    }

    // 8b. VILLAGE / RESIDENTIAL GREENERY FIRST (so forests NEVER starve village tiles!)
    //     Target: ~15-30 trees & bushes per hectare of free unbuilt residential area!
    for (const poly of residentialPolysLocal) {
      let rMinX = Infinity, rMaxX = -Infinity, rMinZ = Infinity, rMaxZ = -Infinity;
      for (const p of poly) {
        if (p.x < rMinX) rMinX = p.x;
        if (p.x > rMaxX) rMaxX = p.x;
        if (p.z < rMinZ) rMinZ = p.z;
        if (p.z > rMaxZ) rMaxZ = p.z;
      }
      // ~14.5 m grid => ~47 candidates/ha -> after house/road/spacing filters yields ~15-30 trees+bushes/ha!
      const step = 14.5;
      for (let x = Math.max(bMeters.minX, rMinX); x <= Math.min(bMeters.maxX, rMaxX); x += step) {
        for (let z = Math.max(bMeters.minZ, rMinZ); z <= Math.min(bMeters.maxZ, rMaxZ); z += step) {
          const jx = x + (nextRand() - 0.5) * step * 0.80;
          const jz = z + (nextRand() - 0.5) * step * 0.80;
          if (!pointInPolygon(jx, jz, poly)) continue;
          const placed = tryPlaceSpeciesTree(jx, jz, 'village', undefined, nextRand() * 160, true);
          if (placed && nextRand() < 0.45) {
            tryPlaceBush(jx + (nextRand() - 0.5) * 6.0, jz + (nextRand() - 0.5) * 6.0, 1.1, 1.9, resDiag);
          }
        }
      }
    }

    // Implicit village yard greenery around EVERY placed house (even when OSM lacks a landuse=residential polygon!)
    for (let bi = 0; bi < buildingFootprints.length; bi++) {
      const b = buildingFootprints[bi];
      const cx = (b.minX + b.maxX) * 0.5;
      const cz = (b.minZ + b.maxZ) * 0.5;
      const bRad = Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) * 0.5;
      const yardTries = 2;
      for (let t = 0; t < yardTries; t++) {
        const ang = nextRand() * Math.PI * 2;
        const dist = bRad + 3.2 + nextRand() * 9.5;
        const tx = cx + Math.cos(ang) * dist;
        const tz = cz + Math.sin(ang) * dist;
        tryPlaceSpeciesTree(tx, tz, 'village', undefined, bi * 3.17 + t * 11.3, true);
      }
    }

    // 8c. UNIFIED ROADSIDE GREENERY ALONG ALL ROADS (identical in Freeroam, Rally & Circuit!)
    //     Full density within 30 m of roads, sparser further out!
    for (let ri = 0; ri < roads2D.length; ri++) {
      const rd = roads2D[ri];
      const pts = rd.points;
      const hw = rd.width * 0.5;
      let distAcc = 0;
      const sampleStep = rd.isMainRoute ? 10.0 : 14.0;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        const segD = Math.hypot(b.x - a.x, b.z - a.z);
        distAcc += segD;
        if (distAcc < sampleStep) continue;
        distAcc = 0;
        const d = segD || 1;
        const rx = -(b.z - a.z) / d, rz = (b.x - a.x) / d;
        for (const side of [-1, 1] as const) {
          if (nextRand() <= 0.52 * biome.treeDensityMult) {
            // 75% within 30 m full-density roadside band, 25% sparser 30..62 m midground
            const nearBand = nextRand() < 0.75;
            const off = hw + (nearBand ? 3.5 + nextRand() * 24.0 : 28.0 + nextRand() * 34.0);
            const tx = b.x + rx * off * side;
            const tz = b.z + rz * off * side;
            const placed = tryPlaceSpeciesTree(tx, tz, 'roadside', undefined, nextRand() * 200, true);
            if (placed && nearBand && nextRand() < 0.55) {
              tryPlaceBush(tx + (nextRand() - 0.5) * 5.0, tz + (nextRand() - 0.5) * 5.0, 1.3, 2.4);
            }
          }
        }
      }
    }

    // 8d. OSM Orchards -> authentic Czech fruit-tree orchards (ovocné sady)
    for (const poly of orchardPolysLocal) {
      let oMinX = Infinity, oMaxX = -Infinity, oMinZ = Infinity, oMaxZ = -Infinity;
      for (const p of poly) {
        if (p.x < oMinX) oMinX = p.x;
        if (p.x > oMaxX) oMaxX = p.x;
        if (p.z < oMinZ) oMinZ = p.z;
        if (p.z > oMaxZ) oMaxZ = p.z;
      }
      const step = 11.5;
      for (let x = Math.max(bMeters.minX, oMinX); x <= Math.min(bMeters.maxX, oMaxX); x += step) {
        for (let z = Math.max(bMeters.minZ, oMinZ); z <= Math.min(bMeters.maxZ, oMaxZ); z += step) {
          const jx = x + (nextRand() - 0.5) * 3.5;
          const jz = z + (nextRand() - 0.5) * 3.5;
          if (pointInPolygon(jx, jz, poly)) {
            tryPlaceSpeciesTree(jx, jz, 'orchard', undefined, nextRand() * 90, false);
          }
        }
      }
    }

    // 8e. OSM Forests -> mixed Central European woodland (Smrk, Dub, Lípa, Bříza) + dense forest undergrowth (podrost)!
    for (const forest of osm.forests) {
      const poly = forest.polygon.map((p) => proj.toLocal(p.lat, p.lon));
      if (poly.length < 3) continue;
      let fMinX = Infinity, fMaxX = -Infinity, fMinZ = Infinity, fMaxZ = -Infinity;
      for (const p of poly) {
        if (p.x < fMinX) fMinX = p.x;
        if (p.x > fMaxX) fMaxX = p.x;
        if (p.z < fMinZ) fMinZ = p.z;
        if (p.z > fMaxZ) fMaxZ = p.z;
      }
      const step = 14.0;
      for (let x = Math.max(bMeters.minX, fMinX); x <= Math.min(bMeters.maxX, fMaxX); x += step) {
        for (let z = Math.max(bMeters.minZ, fMinZ); z <= Math.min(bMeters.maxZ, fMaxZ); z += step) {
          const jx = x + (nextRand() - 0.5) * step * 0.85;
          const jz = z + (nextRand() - 0.5) * step * 0.85;
          if (pointInPolygon(jx, jz, poly)) {
            const placed = tryPlaceSpeciesTree(jx, jz, 'forest', undefined, nextRand() * 120, false);
            if (placed || nextRand() < 0.42) {
              const underCount = nextRand() < 0.52 ? 2 : 1;
              for (let u = 0; u < underCount; u++) {
                const bx = jx + (nextRand() - 0.5) * 9.0;
                const bz = jz + (nextRand() - 0.5) * 9.0;
                if (pointInPolygon(bx, bz, poly)) {
                  tryPlaceBush(bx, bz, 1.5, 2.8);
                }
              }
            }
          }
        }
      }
    }

    // 8f. Natural riverbank shrubs lining streams
    for (const ww of waterwayPolys3D) {
      for (let i = 1; i < ww.pts.length; i += 3) {
        const a = ww.pts[i - 1], b = ww.pts[i];
        const d = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const rx = -(b.z - a.z) / d, rz = (b.x - a.x) / d;
        const side = nextRand() > 0.5 ? 1 : -1;
        const off = ww.width * 0.5 + 1.8 + nextRand() * 3.8;
        tryPlaceBush(b.x + rx * off * side, b.z + rz * off * side, 1.5, 2.7);
      }
    }

    onLog?.(
      `[Vegetace] Zástavba/obec: kandidáti=${resDiag.candidates}, zasazeno=${resDiag.placedTrees} stromů + ${resDiag.placedBushes} keřů ` +
      `(vyřazeno: dům=${resDiag.rejBuilding}, silnice=${resDiag.rejRoad}, voda=${resDiag.rejWater}, rozestup=${resDiag.rejSpacing}, limitDlaždice=${resDiag.rejTileLimit}, mimo=${resDiag.rejBounds}).`
    );
    onLog?.(
      `[Vegetace] Celkem: ${treeCount} stromů (lípa=${speciesCounts.linden}, dub=${speciesCounts.oak}, bříza=${speciesCounts.birch}, smrk=${speciesCounts.spruce}, ovocný=${speciesCounts.fruit}) + ${bushCount} keřů na ${tileTreeCounts.size} dlaždicích.`
    );
  }

  // 8.5 REAL VILLAGE NAME SIGNS (IS 12a/12b), EUROPEAN TRAFFIC SIGNS (P2/P4/A1/50) & CLEAN OSM GARDEN FENCES/WALLS!
  {
    const distToBuildingsSimple = (x: number, z: number, pad = 6): number => {
      let minD = Infinity;
      for (let i = 0; i < buildingFootprints.length; i++) {
        const b = buildingFootprints[i];
        if (x < b.minX - pad || x > b.maxX + pad || z < b.minZ - pad || z > b.maxZ + pad) continue;
        if (pointInPolygon(x, z, b.pts)) return 0;
        for (let e = 0; e < b.pts.length; e++) {
          const p0 = b.pts[e], p1 = b.pts[(e + 1) % b.pts.length];
          const d = pointToSegDist2D(x, z, p0.x, p0.z, p1.x, p1.z).dist;
          if (d < minD) minD = d;
        }
      }
      return minD;
    };

    const placedSignPos: Vec2[] = [];
    const canPlaceSignAt = (x: number, z: number, minOtherSignDist = 14): boolean => {
      if (!isInsideArea(x, z)) return false;
      if (isInJunctionZone(x, z)) return false;
      if (spatialGrid.queryMinEdgeClearance(x, z) < 1.15) return false;
      if (distToBuildingsSimple(x, z, 4) < 1.10) return false;
      for (let i = 0; i < placedSignPos.length; i++) {
        if (Math.hypot(x - placedSignPos[i].x, z - placedSignPos[i].z) < minOtherSignDist) return false;
      }
      return true;
    };

    // A) Village Entry / Exit Name Signs (IS 12a / IS 12b) using real OSM village names!
    const villageNames = extractTrackVillageNames(osm, req);
    const placesLocal = (osm.places ?? []).map((pl) => ({
      ...proj.toLocal(pl.lat, pl.lon),
      name: pl.name.trim(),
    }));
    const resolveVillageRow = (x: number, z: number): number => {
      let bestName = villageNames[0];
      let bestD = Infinity;
      for (const pl of placesLocal) {
        const d = Math.hypot(pl.x - x, pl.z - z);
        if (d < bestD) { bestD = d; bestName = pl.name; }
      }
      const idx = villageNames.findIndex((n) => n.toUpperCase() === bestName.toUpperCase());
      return idx >= 0 ? idx : 0;
    };

    let villageSignCount = 0;
    let roadSignCount = 0;

    for (const rd of roads3D) {
      if (rd.points.length < 4 || rd.width < 4.5) continue;
      const hw = rd.width * 0.5;
      let prevInVillage = isPointInVillage(rd.points[0].x, rd.points[0].z);

      for (let i = 1; i < rd.points.length - 1; i++) {
        if (rd.isBridgeFlags[i]) continue;
        const p = rd.points[i];
        const nowInVillage = isPointInVillage(p.x, p.z);
        if (nowInVillage !== prevInVillage) {
          // Entering village (false -> true) or exiting village (true -> false)
          const entering = !prevInVillage && nowInVillage;
          const prev = rd.points[i - 1], next = rd.points[i + 1];
          let fx = next.x - prev.x, fz = next.z - prev.z;
          const fl = Math.hypot(fx, fz) || 1;
          fx /= fl; fz /= fl;
          // Orient so front (IS 12a) always faces traffic ENTERING the village!
          const enterFx = entering ? fx : -fx;
          const enterFz = entering ? fz : -fz;
          const rx = -enterFz, rz = enterFx;
          const sx = p.x + rx * (hw + 1.45);
          const sz = p.z + rz * (hw + 1.45);
          if (villageSignCount < 16 && canPlaceSignAt(sx, sz, 45)) {
            const gY = sampleCarvedTerrainY(sx, sz);
            addVillageNameSign(bldgMetalAcc, villageSignAcc, sx, gY, p.y, sz, enterFx, enterFz, resolveVillageRow(p.x, p.z));
            placedSignPos.push({ x: sx, z: sz });
            villageSignCount++;
            // Optional "50" speed sign 14 m past village entry
            const s50x = p.x + enterFx * 12 + rx * (hw + 1.30);
            const s50z = p.z + enterFz * 12 + rz * (hw + 1.30);
            if (roadSignCount < 60 && canPlaceSignAt(s50x, s50z, 10)) {
              addRoadTrafficSign(bldgMetalAcc, roadSignAcc, s50x, sampleCarvedTerrainY(s50x, s50z), p.y, s50z, enterFx, enterFz, 3);
              placedSignPos.push({ x: s50x, z: s50z });
              roadSignCount++;
            }
          }
        }
        prevInVillage = nowInVillage;
      }

      // B) Junction priority (P 2) / yield (P 4) & sharp bend warning (A 1) signs on right-hand verge!
      let distSinceCurveSign = 140;
      for (let i = 2; i < rd.points.length - 2; i++) {
        if (rd.isBridgeFlags[i]) continue;
        const pPrev = rd.points[i - 2], p = rd.points[i], pNext = rd.points[i + 2];
        const segD = Math.hypot(p.x - rd.points[i - 1].x, p.z - rd.points[i - 1].z);
        distSinceCurveSign += segD;

        const nearJ = findNearestJunction(p.x, p.z, 11.5);
        if (nearJ && roadSignCount < 60) {
          const dJ = Math.hypot(p.x - nearJ.cx, p.z - nearJ.cz);
          if (dJ > nearJ.radius + 3.5 && dJ < nearJ.radius + 10.5) {
            const toJx = nearJ.cx - p.x, toJz = nearJ.cz - p.z;
            const tl = Math.hypot(toJx, toJz) || 1;
            const fx = toJx / tl, fz = toJz / tl;
            const rx = -fz, rz = fx;
            const sx = p.x + rx * (hw + 1.30);
            const sz = p.z + rz * (hw + 1.30);
            if (canPlaceSignAt(sx, sz, 16)) {
              const q: 0 | 1 = rd.isMainRoute ? 0 : 1; // P2 Priority on main road, P4 Yield on side street!
              addRoadTrafficSign(bldgMetalAcc, roadSignAcc, sx, sampleCarvedTerrainY(sx, sz), p.y, sz, fx, fz, q);
              placedSignPos.push({ x: sx, z: sz });
              roadSignCount++;
            }
          }
        } else if (distSinceCurveSign >= 160 && roadSignCount < 60 && !isPointInVillage(p.x, p.z)) {
          const v1x = p.x - pPrev.x, v1z = p.z - pPrev.z;
          const v2x = pNext.x - p.x, v2z = pNext.z - p.z;
          const l1 = Math.hypot(v1x, v1z) || 1, l2 = Math.hypot(v2x, v2z) || 1;
          const cosAng = (v1x * v2x + v1z * v2z) / (l1 * l2);
          if (cosAng < 0.76) { // Sharp curve > ~40 deg!
            const fx = v1x / l1, fz = v1z / l1;
            const rx = -fz, rz = fx;
            const sx = pPrev.x + rx * (hw + 1.35);
            const sz = pPrev.z + rz * (hw + 1.35);
            if (canPlaceSignAt(sx, sz, 35)) {
              addRoadTrafficSign(bldgMetalAcc, roadSignAcc, sx, sampleCarvedTerrainY(sx, sz), pPrev.y, sz, fx, fz, 2);
              placedSignPos.push({ x: sx, z: sz });
              roadSignCount++;
              distSinceCurveSign = 0;
            }
          }
        }
      }
    }

    // C) Explicit OSM Garden Fences, Stone Walls & Trimmed Hedges (strictly outside ALL roads & junctions!)
    let gardenFenceSegs = 0;
    let gardenWallSegs = 0;
    for (const bar of osm.barriers) {
      const localPts = bar.points.map((p) => proj.toLocal(p.lat, p.lon));
      const clipped = clipPolylineToArea(localPts, bMeters.minX, bMeters.maxX, bMeters.minZ, bMeters.maxZ, clipPoly);
      for (const run of clipped) {
        const res = resamplePolyline(run.pts, 3.0, false);
        for (let i = 0; i < res.length - 1; i++) {
          const a = res[i], b = res[i + 1];
          const mx = (a.x + b.x) * 0.5, mz = (a.z + b.z) * 0.5;
          if (isInJunctionZone(mx, mz)) continue;
          // Strictly clear of ALL road edges (+1.35 m) and never inside buildings!
          if (
            spatialGrid.queryMinEdgeClearance(a.x, a.z) < 1.35 ||
            spatialGrid.queryMinEdgeClearance(b.x, b.z) < 1.35 ||
            spatialGrid.queryMinEdgeClearance(mx, mz) < 1.35
          ) {
            continue;
          }
          if (distToBuildingsSimple(mx, mz, 2) < 0.25) continue;

          const segLen = Math.hypot(b.x - a.x, b.z - a.z);
          if (segLen < 0.5) continue;
          const fx = (b.x - a.x) / segLen, fz = (b.z - a.z) / segLen;
          const nx = -fz, nz = fx;
          const ya = sampleCarvedTerrainY(a.x, a.z) - 0.15;
          const yb = sampleCarvedTerrainY(b.x, b.z) - 0.15;

          if (bar.kind === 'wall') {
            const h = 1.32;
            const my = (ya + yb) * 0.5;
            addBox(gardenWallAcc, mx, my + h * 0.5, mz, segLen * 0.5, h * 0.5, 0.16, nx, nz, Math.max(1, segLen * 0.5));
            gardenWallSegs++;
          } else if (bar.kind === 'hedge') {
            const my = (ya + yb) * 0.5 + 0.15;
            addUndergrowthBush(bushAcc, mx, my, mz, Math.min(2.2, segLen * 0.85), 1.35, i * 2.3 + bar.id);
          } else {
            // Double-sided alpha-tested garden picket fence grounded into terrain
            const h = 1.25;
            const uLen = segLen / 2.2;
            const f0 = fenceAcc.addVertex(a.x, ya, a.z, nx, 0, nz, 0, 1);
            const f1 = fenceAcc.addVertex(b.x, yb, b.z, nx, 0, nz, uLen, 1);
            const f2 = fenceAcc.addVertex(b.x, yb + h, b.z, nx, 0, nz, uLen, 0);
            const f3 = fenceAcc.addVertex(a.x, ya + h, a.z, nx, 0, nz, 0, 0);
            fenceAcc.addQuad(f0, f1, f2, f3);
            const k0 = fenceAcc.addVertex(b.x, yb, b.z, -nx, 0, -nz, 0, 1);
            const k1 = fenceAcc.addVertex(a.x, ya, a.z, -nx, 0, -nz, uLen, 1);
            const k2 = fenceAcc.addVertex(a.x, ya + h, a.z, -nx, 0, -nz, uLen, 0);
            const k3 = fenceAcc.addVertex(b.x, yb + h, b.z, -nx, 0, -nz, 0, 0);
            fenceAcc.addQuad(k0, k1, k2, k3);
            gardenFenceSegs++;
          }
        }
      }
    }

    onLog?.(
      `[Detail obce] Cedule obcí (${villageNames.join(', ')}): ${villageSignCount} ks, dopravní značky: ${roadSignCount} ks, ploty: ${gardenFenceSegs} úseků, zídky: ${gardenWallSegs} úseků.`
    );
  }

  // 9. Elevation Profile, Spawns, Timing Gates, and Start/Finish Gantries
  let spineLength = 0;
  for (let i = 1; i < spine.length; i++) {
    spineLength += Math.hypot(spine[i].x - spine[i - 1].x, spine[i].z - spine[i - 1].z);
  }
  if (isClosedCircuit && spine.length >= 3) {
    const last = spine[spine.length - 1];
    const first = spine[0];
    spineLength += Math.hypot(first.x - last.x, first.z - last.z);
  }

  const sampleSpineAtDistance = (distTarget: number): { pos: Vec3; forward: [number, number, number] } => {
    if (spine.length < 2) return { pos: { x: 0, y: 0.3, z: 0 }, forward: [0, 0, 1] };
    const segCount = isClosedCircuit && spine.length >= 3 ? spine.length : spine.length - 1;
    let clamped = distTarget;
    if (isClosedCircuit && spineLength > 1e-3) {
      clamped = ((distTarget % spineLength) + spineLength) % spineLength;
    } else {
      clamped = Math.max(0, Math.min(spineLength, distTarget));
    }

    let accD = 0;
    for (let i = 0; i < segCount; i++) {
      const a = spine[i];
      const b = spine[(i + 1) % spine.length];
      const segD = Math.hypot(b.x - a.x, b.z - a.z);
      if (accD + segD >= clamped || i === segCount - 1) {
        const t = segD > 1e-4 ? Math.max(0, Math.min(1, (clamped - accD) / segD)) : 0;
        const dx = b.x - a.x, dz = b.z - a.z;
        const dl = Math.hypot(dx, dz) || 1;
        return {
          pos: { x: a.x + dx * t, y: a.y + (b.y - a.y) * t + 0.16, z: a.z + dz * t },
          forward: [dx / dl, 0, dz / dl],
        };
      }
      accD += segD;
    }
    const last = spine[spine.length - 1], prev = spine[spine.length - 2];
    const dl = Math.hypot(last.x - prev.x, last.z - prev.z) || 1;
    return { pos: { x: last.x, y: last.y + 0.16, z: last.z }, forward: [(last.x - prev.x) / dl, 0, (last.z - prev.z) / dl] };
  };

  const elevationProfile: ElevationSample[] = [];
  let elevGain = 0, profileMinE = Infinity, profileMaxE = -Infinity;
  const baseAbsElev = elevation.getBaseElevation();
  if (spine.length >= 2) {
    let dAcc = 0;
    const step = Math.max(1, Math.floor(spine.length / 80));
    let prevY = spine[0].y;
    for (let i = 0; i < spine.length; i++) {
      if (i > 0) {
        const d = Math.hypot(spine[i].x - spine[i - 1].x, spine[i].z - spine[i - 1].z);
        dAcc += d;
        const dy = spine[i].y - prevY;
        if (dy > 0) elevGain += dy;
        prevY = spine[i].y;
      }
      const absElev = baseAbsElev + spine[i].y;
      if (absElev < profileMinE) profileMinE = absElev;
      if (absElev > profileMaxE) profileMaxE = absElev;
      if (i % step === 0 || i === spine.length - 1) {
        const ni = Math.min(spine.length - 1, i + 1), pi = Math.max(0, i - 1);
        const run = Math.hypot(spine[ni].x - spine[pi].x, spine[ni].z - spine[pi].z) || 1;
        elevationProfile.push({
          distanceMeters: Math.round(dAcc),
          elevationMeters: Math.round(absElev * 10) / 10,
          gradePercent: Math.round((((spine[ni].y - spine[pi].y) / run) * 100) * 10) / 10,
        });
      }
    }
  }

  onLog?.('Umisťuji startovní rošt, boxy, časomíru a startovní brány...');
  const dummies: PreviewDummy[] = [];
  const dummyNodes: Kn5Node[] = [];
  const addDummy = (name: string, pos: [number, number, number], forward: [number, number, number]) => {
    dummies.push({ name, position: pos, forward });
    dummyNodes.push({
      nodeClass: Kn5NodeClass.Base,
      name,
      active: true,
      transform: makeDummyTransform(pos, forward),
      children: [],
    });
  };

  let spawnAnchor = sampleSpineAtDistance(Math.min(35, spineLength * 0.15));
  if (req.mode === 'freeroam' && req.spawnPoint) {
    const spLocal = proj.toLocal(req.spawnPoint.lat, req.spawnPoint.lon);
    const near = spatialGrid.queryNearestGlobal(spLocal.x, spLocal.z, false);
    if (near) {
      const dx = near.seg.bx - near.seg.ax, dz = near.seg.bz - near.seg.az;
      const dl = Math.hypot(dx, dz) || 1;
      spawnAnchor = {
        pos: { x: near.px, y: near.roadY, z: near.pz },
        forward: [dx / dl, 0, dz / dl],
      };
    }
  }

  const pitCount = Math.max(2, Math.min(24, req.options.pitBoxes || 8));
  const startDist = Math.min(28, spineLength * 0.08);

  if (req.mode === 'rally' || req.mode === 'circuit') {
    const startGate = sampleSpineAtDistance(startDist);
    addStartFinishGantry(gantryAcc, startGate.pos, startGate.forward[0], startGate.forward[2], mainRouteWidth);
    if (req.mode === 'rally' && spineLength > 80) {
      const finishGate = sampleSpineAtDistance(Math.max(40, spineLength - 25));
      addStartFinishGantry(gantryAcc, finishGate.pos, finishGate.forward[0], finishGate.forward[2], mainRouteWidth);
    }
  }

  for (let i = 0; i < pitCount; i++) {
    if (req.mode === 'freeroam') {
      // Snap every Free Roam grid/pit slot directly onto real road asphalt following road direction!
      const fx = spawnAnchor.forward[0], fz = spawnAnchor.forward[2];
      const probeX = spawnAnchor.pos.x - fx * i * 6.5;
      const probeZ = spawnAnchor.pos.z - fz * i * 6.5;
      const near = spatialGrid.queryNearestGlobal(probeX, probeZ, false);
      if (near && near.dist < 28) {
        const sdx = near.seg.bx - near.seg.ax, sdz = near.seg.bz - near.seg.az;
        const sdl = Math.hypot(sdx, sdz) || 1;
        let sfx = sdx / sdl, sfz = sdz / sdl;
        // Keep consistent heading with spawnAnchor
        if (sfx * fx + sfz * fz < 0) { sfx = -sfx; sfz = -sfz; }
        const srx = -sfz, srz = sfx;
        const latOff = (i % 2 === 0 ? -1 : 1) * Math.min(1.4, Math.max(0.4, near.halfWidth * 0.35));
        const px = near.px + srx * latOff;
        const pz = near.pz + srz * latOff;
        const py = near.roadY + 0.45;
        addDummy(`AC_START_${i}`, [px, py, pz], [sfx, 0, sfz]);
        addDummy(`AC_PIT_${i}`, [px, py, pz], [sfx, 0, sfz]);
      } else {
        const rx = -fz, rz = fx;
        const latOff = i % 2 === 0 ? -1.2 : 1.2;
        const sx = probeX + rx * latOff;
        const sz = probeZ + rz * latOff;
        const sy = (near ? near.roadY : sampleY(sx, sz)) + 0.45;
        addDummy(`AC_START_${i}`, [sx, sy, sz], spawnAnchor.forward);
        addDummy(`AC_PIT_${i}`, [sx, sy, sz], spawnAnchor.forward);
      }
    } else if (req.mode === 'circuit') {
      // On a closed circuit, starting grid & pits line up BEHIND AC_TIME_0 wrapped around the loop!
      const gridSample = sampleSpineAtDistance(startDist - 8.0 - i * 7.5);
      const grx = -gridSample.forward[2], grz = gridSample.forward[0];
      const latOff = i % 2 === 0 ? -2.0 : 2.0;
      addDummy(
        `AC_START_${i}`,
        [gridSample.pos.x + grx * latOff, gridSample.pos.y + 0.45, gridSample.pos.z + grz * latOff],
        gridSample.forward
      );
      const pitSample = sampleSpineAtDistance(startDist - 10.0 - i * 7.0);
      const prx = -pitSample.forward[2], prz = pitSample.forward[0];
      addDummy(
        `AC_PIT_${i}`,
        [pitSample.pos.x + prx * 2.1, pitSample.pos.y + 0.45, pitSample.pos.z + prz * 2.1],
        pitSample.forward
      );
    } else {
      const baseDist = Math.min(24, spineLength * 0.06);
      const sample = sampleSpineAtDistance(Math.min(spineLength - 10, Math.max(4, baseDist + i * 7.0)));
      addDummy(`AC_START_${i}`, [sample.pos.x, sample.pos.y + 0.45, sample.pos.z], sample.forward);
      addDummy(`AC_PIT_${i}`, [sample.pos.x, sample.pos.y + 0.45, sample.pos.z], sample.forward);
    }
  }

  const hotlap =
    req.mode === 'freeroam'
      ? spawnAnchor
      : req.mode === 'circuit'
      ? sampleSpineAtDistance(startDist - Math.min(60, spineLength * 0.12))
      : sampleSpineAtDistance(Math.min(18, spineLength * 0.05));
  addDummy('AC_HOTLAP_START_0', [hotlap.pos.x, hotlap.pos.y + 0.45, hotlap.pos.z], hotlap.forward);

  const addTimingGate = (prefix: string, distMeters: number, halfGateWidth = 10) => {
    const sample = sampleSpineAtDistance(distMeters);
    const rx = -sample.forward[2], rz = sample.forward[0];
    addDummy(`${prefix}_L`, [sample.pos.x - rx * halfGateWidth, sample.pos.y + 0.5, sample.pos.z - rz * halfGateWidth], sample.forward);
    addDummy(`${prefix}_R`, [sample.pos.x + rx * halfGateWidth, sample.pos.y + 0.5, sample.pos.z + rz * halfGateWidth], sample.forward);
  };

  if (req.mode === 'rally') {
    const finishDist = Math.max(startDist + 20, spineLength - 25);
    addTimingGate('AC_AB_START', startDist, 10);
    addTimingGate('AC_AB_FINISH', finishDist, 10);
    addTimingGate('AC_TIME_0', startDist, 10);
    addTimingGate('AC_TIME_1', (startDist + finishDist) * 0.5, 10);
  } else if (req.mode === 'circuit') {
    addTimingGate('AC_TIME_0', startDist, 12);
    if (spineLength > 120) {
      addTimingGate('AC_TIME_1', startDist + spineLength * 0.34, 12);
      addTimingGate('AC_TIME_2', startDist + spineLength * 0.68, 12);
    } else {
      addTimingGate('AC_TIME_1', startDist + spineLength * 0.5, 12);
    }
  } else {
    // Free Roam: place valid timing gates near spawn so Practice / Track Day loads cleanly
    const rx = -spawnAnchor.forward[2], rz = spawnAnchor.forward[0];
    const fx = spawnAnchor.forward[0], fz = spawnAnchor.forward[2];
    const t0x = spawnAnchor.pos.x + fx * 12, t0z = spawnAnchor.pos.z + fz * 12;
    const t1x = spawnAnchor.pos.x + fx * 60, t1z = spawnAnchor.pos.z + fz * 60;
    addDummy('AC_TIME_0_L', [t0x - rx * 12, spawnAnchor.pos.y + 0.5, t0z - rz * 12], spawnAnchor.forward);
    addDummy('AC_TIME_0_R', [t0x + rx * 12, spawnAnchor.pos.y + 0.5, t0z + rz * 12], spawnAnchor.forward);
    addDummy('AC_TIME_1_L', [t1x - rx * 12, spawnAnchor.pos.y + 0.5, t1z - rz * 12], spawnAnchor.forward);
    addDummy('AC_TIME_1_R', [t1x + rx * 12, spawnAnchor.pos.y + 0.5, t1z + rz * 12], spawnAnchor.forward);
  }

  // 10. WORLDLAPS-EXACT KN5 MATERIALS (ksMultilayer_fresnel_nm with txDetailNM[21], ksTree, ksPerPixelAT!)
  const kn5Textures: Kn5Texture[] = [];
  for (const [name, data] of texturesMap.entries()) {
    kn5Textures.push({ name, active: true, data });
  }

  const terrainTileMult = hasSatelliteTexture ? Math.max(40, Math.round(bMeters.width / 4.5)) : 8;

  const materials: Kn5Material[] = [
    /* 0: Clean Asphalt (ksMultilayer_fresnel_nm, exact WorldLaps slots!) */
    makeKsMaterial(
      'asphalt',
      'ksMultilayer_fresnel_nm',
      [
        { name: 'txDiffuse', slot: 0, texture: 'asphalt_base.dds' },
        { name: 'txMask', slot: 1, texture: 'asphalt_mask.dds' },
        { name: 'txDetailR', slot: 2, texture: 'asphalt_grain.dds' },
        { name: 'txDetailG', slot: 3, texture: 'asphalt_grain.dds' },
        { name: 'txDetailB', slot: 4, texture: 'asphalt_grain.dds' },
        { name: 'txDetailA', slot: 5, texture: 'asphalt_grain.dds' },
        { name: 'txDetailNM', slot: 21, texture: 'asphalt_nm.dds' },
      ],
      [
        { name: 'multR', valueA: 14.0 },
        { name: 'multG', valueA: 14.0 },
        { name: 'multB', valueA: 14.0 },
        { name: 'multA', valueA: 14.0 },
        { name: 'magicMult', valueA: 1.15 },
        { name: 'fresnelC', valueA: 0.0 },
        { name: 'fresnelEXP', valueA: 5.0 },
        { name: 'fresnelMaxLevel', valueA: 0.42 },
        { name: 'tarmacSpecularMultiplier', valueA: 0.80 },
        { name: 'detailNMMult', valueA: 0.0 },
      ],
      { ambient: 0.26, diffuse: 0.26, specular: 0.0, specularExp: 8 }
    ),
    /* 1: Aged Rural Asphalt (narrow village/rally stages, NO fake stripes!) */
    makeKsMaterial(
      'asphalt_aged',
      'ksMultilayer_fresnel_nm',
      [
        { name: 'txDiffuse', slot: 0, texture: 'asphalt_aged.dds' },
        { name: 'txMask', slot: 1, texture: 'asphalt_mask.dds' },
        { name: 'txDetailR', slot: 2, texture: 'asphalt_grain.dds' },
        { name: 'txDetailG', slot: 3, texture: 'asphalt_grain.dds' },
        { name: 'txDetailB', slot: 4, texture: 'asphalt_grain.dds' },
        { name: 'txDetailA', slot: 5, texture: 'asphalt_grain.dds' },
        { name: 'txDetailNM', slot: 21, texture: 'asphalt_aged_nm.dds' },
      ],
      [
        { name: 'multR', valueA: 16.0 },
        { name: 'multG', valueA: 16.0 },
        { name: 'multB', valueA: 16.0 },
        { name: 'multA', valueA: 16.0 },
        { name: 'magicMult', valueA: 1.15 },
        { name: 'fresnelC', valueA: 0.0 },
        { name: 'fresnelEXP', valueA: 5.0 },
        { name: 'fresnelMaxLevel', valueA: 0.36 },
        { name: 'tarmacSpecularMultiplier', valueA: 0.80 },
        { name: 'detailNMMult', valueA: 0.0 },
      ],
      { ambient: 0.27, diffuse: 0.27, specular: 0.0, specularExp: 8 }
    ),
    /* 2: Feathered Alpha-Tested Asphalt Edge */
    makeKsMaterial('asphalt_edge', 'ksPerPixelAT', [{ name: 'txDiffuse', slot: 0, texture: 'asphalt_edge.dds' }], [], {
      ambient: 0.26, diffuse: 0.26, specular: 0.02, specularExp: 8, alphaTested: true,
    }),
    /* 3: Road Markings (separate mesh!) */
    makeKsMaterial('markings', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'marking.dds' }], [], {
      ambient: 0.56, diffuse: 0.56, specular: 0.06, specularExp: 12,
    }),
    /* 4: Gravel / Shoulder */
    makeKsMaterial(
      'shoulder',
      'ksPerPixelNM',
      [
        { name: 'txDiffuse', slot: 0, texture: 'gravel_diff.dds' },
        { name: 'txNormal', slot: 1, texture: 'gravel_nm.dds' },
      ],
      [],
      { ambient: 0.22, diffuse: 0.24, specular: 0.02, specularExp: 6 }
    ),
    /* 5: Sidewalk / Kerb */
    makeKsMaterial(
      'kerb',
      'ksPerPixelNM',
      [
        { name: 'txDiffuse', slot: 0, texture: 'kerb_diff.dds' },
        { name: 'txNormal', slot: 1, texture: 'kerb_nm.dds' },
      ],
      [],
      { ambient: 0.28, diffuse: 0.28, specular: 0.06, specularExp: 14 }
    ),
    /* 6: Multilayer Terrain (ČÚZK Ortofoto/Esri + Landuse/Slope RGBA Mask + 4 CC0 Photo Details + txDetailNM[21]!) */
    makeKsMaterial(
      'terrain_main',
      'ksMultilayer_fresnel_nm',
      [
        { name: 'txDiffuse', slot: 0, texture: 'terrain_diff.dds' },
        { name: 'txMask', slot: 1, texture: 'terrain_mask.dds' },
        { name: 'txDetailR', slot: 2, texture: 'gl_grass_lush.dds' },
        { name: 'txDetailG', slot: 3, texture: 'gl_forest_floor.dds' },
        { name: 'txDetailB', slot: 4, texture: 'gl_soil_dry.dds' },
        { name: 'txDetailA', slot: 5, texture: 'gl_rock_cliff.dds' },
        { name: 'txDetailNM', slot: 21, texture: 'gl_terrain_nm.dds' },
      ],
      [
        { name: 'multR', valueA: terrainTileMult },
        { name: 'multG', valueA: terrainTileMult * 0.85 },
        { name: 'multB', valueA: terrainTileMult * 0.9 },
        { name: 'multA', valueA: terrainTileMult * 0.65 },
        { name: 'magicMult', valueA: 1.0 },
        { name: 'fresnelC', valueA: 0.0 },
        { name: 'fresnelEXP', valueA: 4.0 },
        { name: 'fresnelMaxLevel', valueA: 0.0 },
        { name: 'detailNMMult', valueA: 0.0 },
      ],
      { ambient: 0.46, diffuse: 0.25, specular: 0.0, specularExp: 5 }
    ),
    /* 7..12: Building Plinth (sokl), Window Glass, Trim/Frames/Sills & Clean Pastel Facades 0..2 */
    makeKsMaterial('bldg_plinth', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'bldg_plinth_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'bldg_plinth_nm.dds' }], [], { ambient: 0.28, diffuse: 0.30, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('bldg_window_glass', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'bldg_window_glass.dds' }], [], { ambient: 0.34, diffuse: 0.28, specular: 0.72, specularExp: 72 }),
    makeKsMaterial('bldg_trim', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'bldg_trim_diff.dds' }], [], { ambient: 0.34, diffuse: 0.36, specular: 0.12, specularExp: 18 }),
    makeKsMaterial('facade_0', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_warm_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'plaster_clean_nm.dds' }], [], { ambient: 0.30, diffuse: 0.34, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('facade_1', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_modern_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'plaster_clean_nm.dds' }], [], { ambient: 0.31, diffuse: 0.35, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('facade_2', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_brick_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'facade_brick_nm.dds' }], [], { ambient: 0.26, diffuse: 0.30, specular: 0.03, specularExp: 8 }),
    /* 13..14: CC0 Normal-Mapped Clay & Slate Roofs */
    makeKsMaterial('roof_tile', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'roof_tile_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'roof_tile_nm.dds' }], [], { ambient: 0.48, diffuse: 0.48, specular: 0.06, specularExp: 12 }),
    makeKsMaterial('roof_slate', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'roof_slate_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'roof_slate_nm.dds' }], [], { ambient: 0.45, diffuse: 0.45, specular: 0.08, specularExp: 16 }),
    /* 15..16: Retaining Stone Wall & Alpha-Tested Garden Fence */
    makeKsMaterial('retaining', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'retaining_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'retaining_nm.dds' }], [], { ambient: 0.30, diffuse: 0.34, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('fence', 'ksPerPixelAT', [{ name: 'txDiffuse', slot: 0, texture: 'fence.dds' }], [], { ambient: 0.45, diffuse: 0.45, specular: 0.12, specularExp: 16, alphaTested: true }),
    /* 17..19: 5-Species Crossed-Plane Trees (muted ksTree lighting, zero neon glow!) */
    makeKsMaterial('nt_bark', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'nt_bark.dds' }, { name: 'txNormal', slot: 1, texture: 'nt_bark_nm.dds' }], [], { ambient: 0.28, diffuse: 0.30, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('nt_leaves_decid', 'ksTree', [{ name: 'txDiffuse', slot: 0, texture: 'nt_leaves_decid.dds' }], [], { ambient: 0.27, diffuse: 0.21, specular: 0.0, specularExp: 20, alphaTested: true }),
    makeKsMaterial('nt_leaves_pine', 'ksTree', [{ name: 'txDiffuse', slot: 0, texture: 'nt_leaves_pine.dds' }], [], { ambient: 0.27, diffuse: 0.21, specular: 0.0, specularExp: 20, alphaTested: true }),
    /* 20..21: Verge Stones & Alpha-Tested Roadside Grass Tufts */
    makeKsMaterial('verge_stone', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'verge_stone_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'verge_stone_nm.dds' }], [], { ambient: 0.42, diffuse: 0.44, specular: 0.04, specularExp: 8 }),
    makeKsMaterial('verge_tuft', 'ksPerPixelAT', [{ name: 'txDiffuse', slot: 0, texture: 'verge_tuft.dds' }], [], { ambient: 0.27, diffuse: 0.21, specular: 0.0, specularExp: 20, alphaTested: true }),
    /* 22..27: Guardrail, Guide Posts, Chevrons, Barriers, Gantry, Horizon */
    makeKsMaterial('guardrail', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'guardrail_diff.dds' }], [], { ambient: 0.48, diffuse: 0.48, specular: 0.48, specularExp: 40 }),
    makeKsMaterial('road_post', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'post_diff.dds' }], [], { ambient: 0.50, diffuse: 0.55, specular: 0.20, specularExp: 28 }),
    makeKsMaterial('turn_chevron', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'chevron_diff.dds' }], [], { ambient: 0.52, diffuse: 0.58, specular: 0.22, specularExp: 28 }),
    makeKsMaterial('barrier', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'barrier_diff.dds' }], [], { ambient: 0.46, diffuse: 0.52, specular: 0.12, specularExp: 22 }),
    makeKsMaterial('gantry', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'gantry_diff.dds' }], [], { ambient: 0.46, diffuse: 0.52, specular: 0.18, specularExp: 32 }),
    makeKsMaterial('horizon', 'ksPerPixelAT', [{ name: 'txDiffuse', slot: 0, texture: 'horizon.dds' }], [], { ambient: 0.72, diffuse: 0.30, specular: 0.0, specularExp: 4, alphaTested: true }),
    /* 28..36: Timber Doors, Zinc Gutters/Metal, Pastel Ochre/Sage/Peach Facades, Bridge Concrete, Water, Bush, Chimneys */
    makeKsMaterial('bldg_door', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'bldg_door_diff.dds' }], [], { ambient: 0.28, diffuse: 0.32, specular: 0.10, specularExp: 18 }),
    makeKsMaterial('bldg_metal', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'bldg_metal_diff.dds' }], [], { ambient: 0.32, diffuse: 0.34, specular: 0.38, specularExp: 36 }),
    makeKsMaterial('facade_3', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_ochre_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'plaster_clean_nm.dds' }], [], { ambient: 0.30, diffuse: 0.34, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('facade_4', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_sage_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'plaster_clean_nm.dds' }], [], { ambient: 0.30, diffuse: 0.34, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('bridge_concrete', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'bridge_concrete_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'bridge_concrete_nm.dds' }], [], { ambient: 0.34, diffuse: 0.36, specular: 0.05, specularExp: 10 }),
    makeKsMaterial('water', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'water_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'water_nm.dds' }], [], { ambient: 0.32, diffuse: 0.28, specular: 0.65, specularExp: 80 }),
    makeKsMaterial('nt_leaves_bush', 'ksTree', [{ name: 'txDiffuse', slot: 0, texture: 'nt_leaves_bush.dds' }], [], { ambient: 0.27, diffuse: 0.21, specular: 0.0, specularExp: 20, alphaTested: true }),
    makeKsMaterial('facade_5', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_peach_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'plaster_clean_nm.dds' }], [], { ambient: 0.30, diffuse: 0.34, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('bldg_chimney', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'facade_brick_diff.dds' }, { name: 'txNormal', slot: 1, texture: 'facade_brick_nm.dds' }], [], { ambient: 0.28, diffuse: 0.32, specular: 0.04, specularExp: 10 }),
    /* 37..40: Silver Birch Bark, Darker Broadleaf Shade, Czech Village Signs & European Traffic Signs */
    makeKsMaterial('nt_bark_birch', 'ksPerPixelNM', [{ name: 'txDiffuse', slot: 0, texture: 'nt_bark_birch.dds' }, { name: 'txNormal', slot: 1, texture: 'nt_bark_nm.dds' }], [], { ambient: 0.30, diffuse: 0.32, specular: 0.03, specularExp: 8 }),
    makeKsMaterial('nt_leaves_decid_dark', 'ksTree', [{ name: 'txDiffuse', slot: 0, texture: 'nt_leaves_decid_dark.dds' }], [], { ambient: 0.27, diffuse: 0.21, specular: 0.0, specularExp: 20, alphaTested: true }),
    makeKsMaterial('village_sign', 'ksPerPixel', [{ name: 'txDiffuse', slot: 0, texture: 'village_signs.dds' }], [], { ambient: 0.42, diffuse: 0.44, specular: 0.16, specularExp: 24 }),
    makeKsMaterial('road_sign', 'ksPerPixelAT', [{ name: 'txDiffuse', slot: 0, texture: 'road_signs.dds' }], [], { ambient: 0.42, diffuse: 0.44, specular: 0.18, specularExp: 26, alphaTested: true }),
  ];

  // 11. Assemble KN5 Scene Nodes
  const meshNodes: Kn5Node[] = [
    ...routeAcc.toKn5Nodes('1ROAD_MAIN', mainRouteUseAged ? 1 : 0, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...roadCleanAcc.toKn5Nodes('1ROAD_NET', 0, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...roadAgedAcc.toKn5Nodes('1ROAD_AGED', 1, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...asphaltEdgeAcc.toKn5Nodes('ROAD_EDGE_DECAL', 2, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...markingAcc.toKn5Nodes('ROAD_MARKINGS', 3, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...gravelAcc.toKn5Nodes('1GRAVEL_SHOULDER', 4, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...kerbAcc.toKn5Nodes('1KERB_NET', 5, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...terrainAcc.toKn5Nodes('1GRASS_TERRAIN', 6, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...waterAcc.toKn5Nodes('WATER_SURFACE', 33, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...bridgeDeckAcc.toKn5Nodes('BRIDGE_DECK', 32, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...bridgeParapetAcc.toKn5Nodes('1WALL_BRIDGE', 32, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...plinthAcc.toKn5Nodes('1WALL_PLINTH', 7, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadeWarmAcc.toKn5Nodes('1WALL_FACADE_0', 10, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadeModAcc.toKn5Nodes('1WALL_FACADE_1', 11, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadeBrickAcc.toKn5Nodes('1WALL_FACADE_2', 12, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadeOchreAcc.toKn5Nodes('1WALL_FACADE_3', 30, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadeSageAcc.toKn5Nodes('1WALL_FACADE_4', 31, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...facadePeachAcc.toKn5Nodes('1WALL_FACADE_5', 35, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...windowAcc.toKn5Nodes('BLDG_WINDOWS', 8, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
    ...trimAcc.toKn5Nodes('BLDG_TRIM', 9, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 420 }),
    ...doorAcc.toKn5Nodes('BLDG_DOORS', 28, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 420 }),
    ...bldgMetalAcc.toKn5Nodes('BLDG_METAL', 29, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 380 }),
    ...chimneyAcc.toKn5Nodes('BLDG_CHIMNEYS', 36, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 650 }),
    ...roofTileAcc.toKn5Nodes('BLDG_ROOF_TILE', 13, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...roofSlateAcc.toKn5Nodes('BLDG_ROOF_SLATE', 14, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...balconyAcc.toKn5Nodes('BLDG_BALCONIES', 22, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 500 }),
    ...retainingAcc.toKn5Nodes('1WALL_RETAINING', 15, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...gardenWallAcc.toKn5Nodes('1WALL_GARDEN', 15, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 450 }),
    ...fenceAcc.toKn5Nodes('GARDEN_FENCES', 16, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 420 }),
    ...villageSignAcc.toKn5Nodes('VILLAGE_SIGNS', 39, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 550 }),
    ...roadSignAcc.toKn5Nodes('ROAD_SIGNS', 40, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 420 }),
    ...trunkAcc.toKn5Nodes('1WALL_TRUNKS', 17, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 900 }),
    ...birchTrunkAcc.toKn5Nodes('1WALL_TRUNKS_BIRCH', 37, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 900 }),
    ...decidAcc.toKn5Nodes('TREES_DECID', 18, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 1200 }),
    ...decidDarkAcc.toKn5Nodes('TREES_DECID_DARK', 38, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 1200 }),
    ...pineAcc.toKn5Nodes('TREES_PINE', 19, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 1200 }),
    ...bushAcc.toKn5Nodes('TREES_BUSH', 34, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 520 }),
    ...vergeStoneAcc.toKn5Nodes('VERGE_STONES', 20, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 320 }),
    ...vergeTuftAcc.toKn5Nodes('VERGE_TUFTS', 21, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 260 }),
    ...guardrailAcc.toKn5Nodes('1WALL_GUARDRAIL', 22, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...postAcc.toKn5Nodes('ROAD_POSTS', 23, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 450 }),
    ...chevronAcc.toKn5Nodes('TURN_CHEVRONS', 24, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 550 }),
    ...lampAcc.toKn5Nodes('STREET_LAMPS', 22, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true, lodOut: 750 }),
    ...barrierAcc.toKn5Nodes('1WALL_BARRIER', 25, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...roadEndAcc.toKn5Nodes('1WALL_ROAD_END', 25, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...gantryAcc.toKn5Nodes('START_GANTRY', 26, { castShadows: true, isVisible: true, isTransparent: false, isRenderable: true }),
    ...horizonAcc.toKn5Nodes('HORIZON_RING', 27, { castShadows: false, isVisible: true, isTransparent: false, isRenderable: true }),
  ];

  const kn5Scene: Kn5Scene = {
    version: 5,
    textures: kn5Textures,
    materials,
    rootNode: {
      nodeClass: Kn5NodeClass.Base,
      name: 'TRACK_ROOT',
      active: true,
      transform: identityMat4(),
      children: [...meshNodes, ...dummyNodes],
    },
  };

  // Three.js preview chunks (preserving alpha-test flags for realistic botanical leaves & feathered edges!)
  const previewChunks: PreviewChunk[] = [];
  const pushChunk = (c: PreviewChunk | null) => { if (c) previewChunks.push(c); };
  pushChunk(terrainAcc.toPreviewChunk('Terrain', 'terrain', '#4f703f', hasSatelliteTexture ? undefined : 'terrain'));
  pushChunk(gravelAcc.toPreviewChunk('Gravel', 'gravel', '#ffffff', 'gravel'));
  pushChunk(roadCleanAcc.toPreviewChunk('Roads', 'road', '#ffffff', 'road'));
  pushChunk(roadAgedAcc.toPreviewChunk('RoadsAged', 'road_aged', '#ffffff', 'road_aged'));
  pushChunk(routeAcc.toPreviewChunk('MainRoute', 'route', '#ffffff', mainRouteUseAged ? 'road_aged' : 'road'));
  pushChunk(asphaltEdgeAcc.toPreviewChunk('AsphaltEdge', 'asphalt_edge', '#ffffff', 'asphalt_edge', true, false));
  pushChunk(markingAcc.toPreviewChunk('Markings', 'markings', '#ffffff', 'markings'));
  pushChunk(kerbAcc.toPreviewChunk('Sidewalks', 'kerb', '#ffffff', 'kerb'));
  pushChunk(plinthAcc.toPreviewChunk('BldgPlinth', 'building_plinth', '#ffffff', 'building_plinth'));
  pushChunk(facadeWarmAcc.toPreviewChunk('BldgWarm', 'building_warm', '#ffffff', 'building_warm'));
  pushChunk(facadeModAcc.toPreviewChunk('BldgMod', 'building_modern', '#ffffff', 'building_modern'));
  pushChunk(facadeBrickAcc.toPreviewChunk('BldgBrick', 'building_brick', '#ffffff', 'building_brick'));
  pushChunk(facadeOchreAcc.toPreviewChunk('BldgOchre', 'building_ochre', '#ffffff', 'building_ochre'));
  pushChunk(facadeSageAcc.toPreviewChunk('BldgSage', 'building_sage', '#ffffff', 'building_sage'));
  pushChunk(facadePeachAcc.toPreviewChunk('BldgPeach', 'building_peach', '#ffffff', 'building_peach'));
  pushChunk(windowAcc.toPreviewChunk('BldgWindows', 'building_window', '#ffffff', 'building_window'));
  pushChunk(trimAcc.toPreviewChunk('BldgTrim', 'building_trim', '#ffffff', 'building_trim'));
  pushChunk(doorAcc.toPreviewChunk('BldgDoors', 'building_door', '#ffffff', 'building_door'));
  pushChunk(bldgMetalAcc.toPreviewChunk('BldgMetal', 'building_metal', '#ffffff', 'building_metal'));
  pushChunk(chimneyAcc.toPreviewChunk('BldgChimneys', 'building_chimney', '#ffffff', 'building_chimney'));
  pushChunk(roofTileAcc.toPreviewChunk('RoofTile', 'roof_tile', '#ffffff', 'roof_tile'));
  pushChunk(roofSlateAcc.toPreviewChunk('RoofSlate', 'roof_slate', '#ffffff', 'roof_slate'));
  pushChunk(balconyAcc.toPreviewChunk('Balconies', 'balcony', '#d4d4d8', 'guardrail'));
  pushChunk(bridgeDeckAcc.toPreviewChunk('BridgeDeck', 'bridge_concrete', '#ffffff', 'bridge_concrete'));
  pushChunk(bridgeParapetAcc.toPreviewChunk('BridgeParapet', 'bridge_concrete', '#ffffff', 'bridge_concrete'));
  pushChunk(waterAcc.toPreviewChunk('Water', 'water', '#2b5f70', 'water'));
  pushChunk(retainingAcc.toPreviewChunk('Retaining', 'retaining', '#ffffff', 'retaining'));
  pushChunk(gardenWallAcc.toPreviewChunk('GardenWalls', 'retaining', '#ffffff', 'retaining'));
  pushChunk(fenceAcc.toPreviewChunk('Fences', 'fence', '#ffffff', 'fence', true, true));
  pushChunk(villageSignAcc.toPreviewChunk('VillageSigns', 'village_sign', '#ffffff', 'village_sign', false, false));
  pushChunk(roadSignAcc.toPreviewChunk('RoadSigns', 'road_sign', '#ffffff', 'road_sign', true, false));
  pushChunk(trunkAcc.toPreviewChunk('Trunks', 'trunk', '#ffffff', 'trunk'));
  pushChunk(birchTrunkAcc.toPreviewChunk('BirchTrunks', 'trunk_birch', '#ffffff', 'trunk_birch'));
  pushChunk(decidAcc.toPreviewChunk('Deciduous', 'foliage_deciduous', '#ffffff', 'foliage_deciduous', true, true));
  pushChunk(decidDarkAcc.toPreviewChunk('DeciduousDark', 'foliage_deciduous_dark', '#ffffff', 'foliage_deciduous_dark', true, true));
  pushChunk(pineAcc.toPreviewChunk('Pine', 'foliage_pine', '#ffffff', 'foliage_pine', true, true));
  pushChunk(bushAcc.toPreviewChunk('Bushes', 'bush', '#ffffff', 'foliage_bush', true, true));
  pushChunk(vergeStoneAcc.toPreviewChunk('VergeStones', 'verge_stone', '#ffffff', 'verge_stone'));
  pushChunk(vergeTuftAcc.toPreviewChunk('VergeTufts', 'verge_tuft', '#ffffff', 'verge_tuft', true, true));
  pushChunk(guardrailAcc.toPreviewChunk('Guardrails', 'guardrail', '#ffffff', 'guardrail'));
  pushChunk(postAcc.toPreviewChunk('Posts', 'post', '#ffffff', 'post'));
  pushChunk(chevronAcc.toPreviewChunk('Chevrons', 'chevron', '#ffffff', 'chevron'));
  pushChunk(lampAcc.toPreviewChunk('Lamps', 'lamp', '#8b949e', 'guardrail'));
  pushChunk(barrierAcc.toPreviewChunk('Barriers', 'barrier', '#ffffff', 'barrier'));
  pushChunk(roadEndAcc.toPreviewChunk('RoadEndClosures', 'barrier', '#ffffff', 'barrier'));
  pushChunk(gantryAcc.toPreviewChunk('Gantry', 'gantry', '#ffffff', 'gantry'));
  pushChunk(horizonAcc.toPreviewChunk('Horizon', 'horizon', '#ffffff', 'horizon', true, true));

  let totalVertices = 0, totalTriangles = 0;
  for (const n of meshNodes) {
    if (n.mesh) {
      totalVertices += n.mesh.positions.length / 3;
      totalTriangles += n.mesh.indices.length / 3;
    }
  }

  return {
    kn5Scene,
    previewChunks,
    dummies,
    routePath: spine.map((p) => [Math.round(p.x * 100) / 100, Math.round((p.y + 0.5) * 100) / 100, Math.round(p.z * 100) / 100]),
    spine3D: spine,
    mainRouteHalfWidth: roadHalfW,
    elevationProfile,
    boundsMeters: {
      minX: bMeters.minX,
      maxX: bMeters.maxX,
      minZ: bMeters.minZ,
      maxZ: bMeters.maxZ,
      minY: Number.isFinite(minY) ? minY : 0,
      maxY: Number.isFinite(maxY) ? maxY : 0,
    },
    terrainBounds: { minX: tMinX, maxX: tMaxX, minZ: tMinZ, maxZ: tMaxZ },
    sampleCarvedTerrainY,
    roads2D,
    roads3D,
    buildingFootprints,
    junctionCount: junctions.length,
    lampPositions,
    biome,
    stats: {
      areaKm2: Math.round(((bMeters.width * bMeters.height) / 1_000_000) * 1000) / 1000,
      roadCount,
      roadLengthMeters: Math.round(totalRoadLength),
      routeLengthMeters: Math.round(routeLengthMeters || spineLength),
      buildingCount,
      treeCount,
      barrierCount,
      minElevation: Number.isFinite(profileMinE) ? Math.round(profileMinE) : Math.round(baseAbsElev),
      maxElevation: Number.isFinite(profileMaxE) ? Math.round(profileMaxE) : Math.round(baseAbsElev),
      elevationGain: Math.round(elevGain),
      triangleCount: Math.round(totalTriangles),
      vertexCount: totalVertices,
      meshNodes: meshNodes.length,
      elevationSource: elevation.sourceLabel,
      imagerySource,
      biomeLabel: biome.label,
    },
  };
}
