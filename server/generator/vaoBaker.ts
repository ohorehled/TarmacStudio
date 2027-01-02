import crypto from 'node:crypto';
import AdmZip from 'adm-zip';
import { Kn5Node, Kn5NodeClass, Kn5Scene } from './kn5Writer.js';

export interface VaoTreeInstance {
  x: number;
  y: number;
  z: number;
  /** Bottom/start Y elevation of the tree crown (crown spans [crownY .. crownY + crownH]). */
  crownY: number;
  crownH: number;
  crownRadius: number;
  isBush?: boolean;
}

export interface VaoBuildingBox {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  baseY: number;
  roofY: number;
  pts: Array<{ x: number; z: number }>;
}

export interface VaoBridgeDeck {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  deckY: number;
}

export interface VaoSceneContext {
  trees: VaoTreeInstance[];
  buildings: VaoBuildingBox[];
  bridges: VaoBridgeDeck[];
  sampleTerrainY: (x: number, z: number) => number;
}

const CELL_SIZE = 16;
const CELL_BIAS = 32768;
const CELL_STRIDE = 65536;
const AO_MIN = 0.25;
const AO_MAX = 1.0;

/** CSP PatchEntryType.TangentLength: 1x IEEE-754 float16 AO scalar per vertex without disturbing normal-map tangents. */
const PATCH_ENTRY_TYPE_TANGENT_LENGTH = 1;

const _f32Scratch = new Float32Array(1);
const _u32Scratch = new Uint32Array(_f32Scratch.buffer);

/**
 * Exact IEEE-754 binary32 -> binary16 (half-float) converter with round-to-nearest-even.
 * Matches native C++/C# Half precision encoding expected by Assetto Corsa CSP `.vao-patch` Patch.data.
 */
export function float32ToFloat16(val: number): number {
  _f32Scratch[0] = val;
  const bits = _u32Scratch[0];
  const sign = (bits >>> 16) & 0x8000;
  let exp = (bits >>> 23) & 0xff;
  const frac = bits & 0x7fffff;

  if (exp === 0xff) {
    // NaN or Infinity
    if (frac !== 0) return sign | 0x7e00 | (frac >>> 13) | 1;
    return sign | 0x7c00;
  }

  // Re-bias exponent from 127 (float32) to 15 (float16)
  exp = exp - 127 + 15;

  if (exp >= 31) {
    return sign | 0x7c00;
  }

  if (exp <= 0) {
    if (exp < -10) return sign;
    const mant = frac | 0x800000;
    const shift = 14 - exp;
    const half = 1 << (shift - 1);
    const rounded = mant + half - 1 + ((mant >>> shift) & 1);
    return sign | (rounded >>> shift);
  }

  // Normal binary16 with round-to-nearest-even on dropped 13 mantissa bits
  const rem = frac & 0x1fff;
  let mant10 = frac >>> 13;
  if (rem > 0x1000 || (rem === 0x1000 && (mant10 & 1) !== 0)) {
    mant10++;
    if (mant10 === 0x400) {
      mant10 = 0;
      exp++;
      if (exp >= 31) return sign | 0x7c00;
    }
  }

  return sign | (exp << 10) | mant10;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (denom === 0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
}

function cellKey(cx: number, cz: number): number {
  return (cx + CELL_BIAS) * CELL_STRIDE + (cz + CELL_BIAS);
}

function pointInPoly2D(x: number, z: number, pts: Array<{ x: number; z: number }>): boolean {
  let inside = false;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = pts[i].x;
    const zi = pts[i].z;
    const xj = pts[j].x;
    const zj = pts[j].z;
    const intersect = (zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToBuilding2D(x: number, z: number, b: VaoBuildingBox): number {
  const pts = b.pts;
  if (pts && pts.length >= 3) {
    if (pointInPoly2D(x, z, pts)) return 0;
    let minD2 = Infinity;
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const c = pts[(i + 1) % n];
      const vx = c.x - a.x;
      const vz = c.z - a.z;
      const len2 = vx * vx + vz * vz;
      let t = 0;
      if (len2 > 1e-8) {
        t = clamp(((x - a.x) * vx + (z - a.z) * vz) / len2, 0, 1);
      }
      const dx = x - (a.x + vx * t);
      const dz = z - (a.z + vz * t);
      const d2 = dx * dx + dz * dz;
      if (d2 < minD2) minD2 = d2;
    }
    return Math.sqrt(minD2);
  }
  const dx = x < b.minX ? b.minX - x : x > b.maxX ? x - b.maxX : 0;
  const dz = z < b.minZ ? b.minZ - z : z > b.maxZ ? z - b.maxZ : 0;
  return Math.hypot(dx, dz);
}

interface IndexedTree extends VaoTreeInstance {
  invShadeR2: number;
  maxShadeD2: number;
  shadeStrength: number;
  crownCenterY: number;
  safeCrownH: number;
  safeCrownR: number;
}

interface IndexedBuilding extends VaoBuildingBox {
  estRidgeH: number;
}

interface VaoSpatialIndex {
  treeCells: Map<number, IndexedTree[]>;
  buildingCells: Map<number, IndexedBuilding[]>;
  bridges: VaoBridgeDeck[];
}

function buildSpatialIndex(ctx: VaoSceneContext): VaoSpatialIndex {
  const treeCells = new Map<number, IndexedTree[]>();
  const buildingCells = new Map<number, IndexedBuilding[]>();

  for (let i = 0; i < ctx.trees.length; i++) {
    const raw = ctx.trees[i];
    const safeCrownR = Math.max(0.5, Number.isFinite(raw.crownRadius) ? raw.crownRadius : 2.0);
    const safeCrownH = Math.max(0.5, Number.isFinite(raw.crownH) ? raw.crownH : 3.0);
    const isBush = Boolean(raw.isBush);
    const shadeR = isBush ? 0.9 * safeCrownR : 0.85 * safeCrownR;
    const invShadeR2 = 1 / (shadeR * shadeR);
    // exp(-6.25) ~= 0.0019 -> negligible beyond 2.5 * shadeR
    const maxShadeDist = Math.max(shadeR * 2.5, safeCrownR * 1.4, 4.0);
    const indexed: IndexedTree = {
      ...raw,
      isBush,
      invShadeR2,
      maxShadeD2: maxShadeDist * maxShadeDist,
      shadeStrength: isBush ? 0.30 : 0.52,
      crownCenterY: raw.crownY + safeCrownH * 0.5,
      safeCrownH,
      safeCrownR,
    };

    const minCx = Math.floor((raw.x - maxShadeDist) / CELL_SIZE);
    const maxCx = Math.floor((raw.x + maxShadeDist) / CELL_SIZE);
    const minCz = Math.floor((raw.z - maxShadeDist) / CELL_SIZE);
    const maxCz = Math.floor((raw.z + maxShadeDist) / CELL_SIZE);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const key = cellKey(cx, cz);
        let bucket = treeCells.get(key);
        if (!bucket) {
          bucket = [];
          treeCells.set(key, bucket);
        }
        bucket.push(indexed);
      }
    }
  }

  const bldgPad = 3.2; // Covers 2.2 m ground shadow + roof/eave overhang lookup
  for (let i = 0; i < ctx.buildings.length; i++) {
    const raw = ctx.buildings[i];
    const spanX = Math.max(2.0, raw.maxX - raw.minX);
    const spanZ = Math.max(2.0, raw.maxZ - raw.minZ);
    const estRidgeH = clamp(Math.min(spanX, spanZ) * 0.35, 1.2, 4.8);
    const indexed: IndexedBuilding = {
      ...raw,
      estRidgeH,
    };

    const minCx = Math.floor((raw.minX - bldgPad) / CELL_SIZE);
    const maxCx = Math.floor((raw.maxX + bldgPad) / CELL_SIZE);
    const minCz = Math.floor((raw.minZ - bldgPad) / CELL_SIZE);
    const maxCz = Math.floor((raw.maxZ + bldgPad) / CELL_SIZE);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cz = minCz; cz <= maxCz; cz++) {
        const key = cellKey(cx, cz);
        let bucket = buildingCells.get(key);
        if (!bucket) {
          bucket = [];
          buildingCells.set(key, bucket);
        }
        bucket.push(indexed);
      }
    }
  }

  return {
    treeCells,
    buildingCells,
    bridges: ctx.bridges ?? [],
  };
}

type MeshVaoKind =
  | 'ground_road'
  | 'tree_crown'
  | 'bush_crown'
  | 'trunk_branch'
  | 'bldg_plinth'
  | 'bldg_facade'
  | 'bldg_window_door'
  | 'bldg_trim'
  | 'bldg_metal'
  | 'bldg_chimney'
  | 'bldg_roof'
  | 'bldg_balcony'
  | 'bridge_deck'
  | 'bridge_wall'
  | 'water'
  | 'other';

function classifyNodeForVao(name: string): MeshVaoKind {
  if (
    name.startsWith('1GRASS_TERRAIN') ||
    name.startsWith('1ROAD_') ||
    name.startsWith('ROAD_EDGE_DECAL') ||
    name.startsWith('ROAD_WEAR') ||
    name.startsWith('ROAD_SKIDS') ||
    name.startsWith('ROAD_MARKINGS') ||
    name.startsWith('1GRAVEL_') ||
    name.startsWith('1KERB_')
  ) {
    return 'ground_road';
  }
  if (name.startsWith('TREES_BUSH')) return 'bush_crown';
  if (name.startsWith('TREES_DECID') || name.startsWith('TREES_PINE')) return 'tree_crown';
  if (name.startsWith('1WALL_TRUNKS') || name.startsWith('TREE_BRANCHES')) return 'trunk_branch';
  if (name.startsWith('1WALL_PLINTH')) return 'bldg_plinth';
  if (name.startsWith('1WALL_FACADE_')) return 'bldg_facade';
  if (name.startsWith('BLDG_WINDOWS') || name.startsWith('BLDG_DOORS')) return 'bldg_window_door';
  if (name.startsWith('BLDG_TRIM')) return 'bldg_trim';
  if (name.startsWith('BLDG_METAL')) return 'bldg_metal';
  if (name.startsWith('BLDG_CHIMNEYS')) return 'bldg_chimney';
  if (name.startsWith('BLDG_ROOF_')) return 'bldg_roof';
  if (name.startsWith('BLDG_BALCONIES')) return 'bldg_balcony';
  if (name.startsWith('BRIDGE_DECK')) return 'bridge_deck';
  if (name.startsWith('1WALL_BRIDGE')) return 'bridge_wall';
  if (name.startsWith('WATER_SURFACE')) return 'water';
  return 'other';
}

function findNearestTree(
  bucket: IndexedTree[] | undefined,
  vx: number,
  vy: number,
  vz: number,
  preferBush: boolean
): IndexedTree | null {
  if (!bucket || bucket.length === 0) return null;
  let bestMatch: IndexedTree | null = null;
  let bestScore = Infinity;
  let fallback: IndexedTree | null = null;
  let fallbackScore = Infinity;

  for (let i = 0; i < bucket.length; i++) {
    const t = bucket[i];
    const dx = vx - t.x;
    const dz = vz - t.z;
    const dy = (vy - t.crownCenterY) * 0.55;
    const normR = t.safeCrownR;
    const score = (dx * dx + dz * dz + dy * dy) / (normR * normR);
    if (t.isBush === preferBush) {
      if (score < bestScore) {
        bestScore = score;
        bestMatch = t;
      }
    } else if (score < fallbackScore) {
      fallbackScore = score;
      fallback = t;
    }
  }
  return bestMatch ?? fallback;
}

function findNearestBuilding(
  bucket: IndexedBuilding[] | undefined,
  vx: number,
  vy: number,
  vz: number
): IndexedBuilding | null {
  if (!bucket || bucket.length === 0) return null;
  let best: IndexedBuilding | null = null;
  let bestScore = Infinity;

  for (let i = 0; i < bucket.length; i++) {
    const b = bucket[i];
    if (vx < b.minX - 2.5 || vx > b.maxX + 2.5 || vz < b.minZ - 2.5 || vz > b.maxZ + 2.5) continue;
    const dHoriz = distToBuilding2D(vx, vz, b);
    const dVert = vy < b.baseY - 4.0 ? b.baseY - 4.0 - vy : vy > b.roofY + 6.0 ? vy - (b.roofY + 6.0) : 0;
    const score = dHoriz + dVert * 0.5;
    if (score < bestScore) {
      bestScore = score;
      best = b;
    }
  }
  return best;
}

function computeTreeCanopyShade(
  trees: IndexedTree[] | undefined,
  vx: number,
  vy: number,
  vz: number,
  strengthScale = 1.0
): number {
  if (!trees || trees.length === 0) return 1.0;
  let ao = 1.0;
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    // Elevated bridges/overpasses above canopy are not shaded by trees below
    if (vy > t.crownY + t.safeCrownH + 1.5) continue;
    const dx = vx - t.x;
    const dz = vz - t.z;
    const d2 = dx * dx + dz * dz;
    if (d2 >= t.maxShadeD2) continue;
    ao *= 1 - t.shadeStrength * strengthScale * Math.exp(-d2 * t.invShadeR2);
  }
  return ao;
}

function computeBuildingContactShade(
  buildings: IndexedBuilding[] | undefined,
  vx: number,
  vy: number,
  vz: number
): number {
  if (!buildings || buildings.length === 0) return 1.0;
  const maxD = 2.2;
  let minD = maxD;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    if (vx < b.minX - maxD || vx > b.maxX + maxD || vz < b.minZ - maxD || vz > b.maxZ + maxD) continue;
    if (vy > b.roofY + 2.0) continue;
    const d = distToBuilding2D(vx, vz, b);
    if (d < minD) minD = d;
  }
  if (minD >= maxD) return 1.0;
  return 0.56 + 0.44 * smoothstep(0.0, maxD, minD);
}

function computeBridgeUnderShade(
  bridges: VaoBridgeDeck[],
  vx: number,
  vy: number,
  vz: number
): number {
  if (bridges.length === 0) return 1.0;
  let ao = 1.0;
  for (let i = 0; i < bridges.length; i++) {
    const br = bridges[i];
    if (vy >= br.deckY - 0.3) continue;
    if (vx >= br.minX && vx <= br.maxX && vz >= br.minZ && vz <= br.maxZ) {
      ao *= 0.42;
    } else if (
      vx >= br.minX - 1.2 &&
      vx <= br.maxX + 1.2 &&
      vz >= br.minZ - 1.2 &&
      vz <= br.maxZ + 1.2
    ) {
      const dx = vx < br.minX ? br.minX - vx : vx > br.maxX ? vx - br.maxX : 0;
      const dz = vz < br.minZ ? br.minZ - vz : vz > br.maxZ ? vz - br.maxZ : 0;
      const edgeD = Math.hypot(dx, dz);
      if (edgeD < 1.2) {
        ao *= 0.42 + 0.58 * smoothstep(0.0, 1.2, edgeD);
      }
    }
  }
  return ao;
}

function collectRenderableMeshNodes(node: Kn5Node, out: Kn5Node[]): void {
  if (node.nodeClass === Kn5NodeClass.Mesh && node.mesh) {
    const m = node.mesh;
    const vCount = Math.floor(m.positions.length / 3);
    if (
      node.active &&
      m.isRenderable &&
      vCount > 0 &&
      !node.name.startsWith('DISTANT_TERRAIN') &&
      !node.name.startsWith('HORIZON_RING')
    ) {
      out.push(node);
    }
  }
  for (let i = 0; i < node.children.length; i++) {
    collectRenderableMeshNodes(node.children[i], out);
  }
}

/**
 * Generates a byte-exact Assetto Corsa CSP `.vao-patch` ZIP archive in pure TypeScript.
 * Uses `PatchEntryType.TangentLength` (entryType = 1) with IEEE-754 half-float per-vertex AO
 * computed analytically via a 16 m 2D spatial hash grid.
 */
export function buildVaoPatchBuffer(
  slug: string,
  kn5Scene: Kn5Scene,
  kn5Buffer: Buffer,
  ctx: VaoSceneContext
): Buffer {
  const checksum = crypto.createHash('sha1').update(kn5Buffer).digest('hex');
  const manifestJson = JSON.stringify({
    name: `${slug}.kn5`,
    checksum,
  });
  const configIni = '[LIGHTING]\nOPACITY=0.92\nBRIGHTNESS=1\n';

  const meshNodes: Kn5Node[] = [];
  for (let i = 0; i < kn5Scene.rootNode.children.length; i++) {
    collectRenderableMeshNodes(kn5Scene.rootNode.children[i], meshNodes);
  }

  const index = buildSpatialIndex(ctx);

  // Pre-compute exact Patch.data size so we allocate once with zero buffer reallocations
  const encodedNames: Buffer[] = new Array(meshNodes.length);
  let totalPatchBytes = 0;
  for (let n = 0; n < meshNodes.length; n++) {
    const node = meshNodes[n];
    const nameBuf = Buffer.from(node.name, 'utf8');
    encodedNames[n] = nameBuf;
    const vCount = Math.floor(node.mesh!.positions.length / 3);
    // int32 nameLen + nameBytes + int32 entryType + 3*float32 v0 + int32 vCount + vCount*uint16
    totalPatchBytes += 4 + nameBuf.length + 4 + 12 + 4 + vCount * 2;
  }

  const patchData = Buffer.allocUnsafe(totalPatchBytes);
  let off = 0;

  for (let n = 0; n < meshNodes.length; n++) {
    const node = meshNodes[n];
    const mesh = node.mesh!;
    const pos = mesh.positions;
    const norm = mesh.normals;
    const vCount = Math.floor(pos.length / 3);
    const nameBuf = encodedNames[n];
    const kind = classifyNodeForVao(node.name);

    // Record header
    patchData.writeInt32LE(nameBuf.length, off);
    off += 4;
    nameBuf.copy(patchData, off);
    off += nameBuf.length;

    patchData.writeInt32LE(PATCH_ENTRY_TYPE_TANGENT_LENGTH, off);
    off += 4;

    const v0x = Number.isFinite(pos[0]) ? pos[0] : 0;
    const v0y = Number.isFinite(pos[1]) ? pos[1] : 0;
    const v0z = Number.isFinite(pos[2]) ? pos[2] : 0;
    patchData.writeFloatLE(v0x, off);
    patchData.writeFloatLE(v0y, off + 4);
    patchData.writeFloatLE(v0z, off + 8);
    off += 12;

    patchData.writeInt32LE(vCount, off);
    off += 4;

    // Per-vertex analytical AO -> IEEE-754 float16
    for (let i = 0; i < vCount; i++) {
      const p = i * 3;
      const vx = pos[p];
      const vy = pos[p + 1];
      const vz = pos[p + 2];
      const cx = Math.floor(vx / CELL_SIZE);
      const cz = Math.floor(vz / CELL_SIZE);
      const ck = cellKey(cx, cz);

      let ao = 0.95;

      switch (kind) {
        case 'ground_road': {
          const trees = index.treeCells.get(ck);
          const buildings = index.buildingCells.get(ck);
          ao =
            computeTreeCanopyShade(trees, vx, vy, vz, 1.0) *
            computeBuildingContactShade(buildings, vx, vy, vz) *
            computeBridgeUnderShade(index.bridges, vx, vy, vz);
          break;
        }

        case 'tree_crown':
        case 'bush_crown': {
          const trees = index.treeCells.get(ck);
          const nearest = findNearestTree(trees, vx, vy, vz, kind === 'bush_crown');
          if (nearest) {
            const radialNorm = clamp(Math.hypot(vx - nearest.x, vz - nearest.z) / nearest.safeCrownR, 0, 1);
            const heightNorm = clamp((vy - nearest.crownY) / nearest.safeCrownH, 0, 1);
            ao = 0.48 + 0.52 * clamp(0.45 * radialNorm + 0.55 * heightNorm, 0, 1);
          } else {
            ao = 0.78;
          }
          break;
        }

        case 'trunk_branch': {
          const groundY = ctx.sampleTerrainY(vx, vz);
          const hAboveGround = vy - groundY;
          ao = 0.50 + 0.45 * smoothstep(0.0, 1.4, hAboveGround);

          const trees = index.treeCells.get(ck);
          const nearest = findNearestTree(trees, vx, vy, vz, false);
          if (nearest) {
            const horizDist = Math.hypot(vx - nearest.x, vz - nearest.z);
            if (vy >= nearest.crownY - 0.6 && vy <= nearest.crownY + nearest.safeCrownH + 0.6) {
              const verticalIn = smoothstep(nearest.crownY - 0.6, nearest.crownY + 0.5, vy);
              const radialIn = 1 - smoothstep(nearest.safeCrownR * 0.7, nearest.safeCrownR * 1.12, horizDist);
              const canopyFactor = verticalIn * radialIn;
              ao *= 1 - 0.37 * canopyFactor;
            }
          }
          break;
        }

        case 'bldg_plinth': {
          const b = findNearestBuilding(index.buildingCells.get(ck), vx, vy, vz);
          const refBaseY = b ? b.baseY : ctx.sampleTerrainY(vx, vz);
          ao = 0.55 + 0.39 * smoothstep(0.0, 0.7, vy - refBaseY);
          break;
        }

        case 'bldg_facade': {
          const b = findNearestBuilding(index.buildingCells.get(ck), vx, vy, vz);
          if (b) {
            const splashAo = 0.80 + 0.20 * smoothstep(0.0, 1.2, vy - b.baseY);
            const distBelowEave = b.roofY - vy;
            let eaveAo = 1.0;
            if (distBelowEave >= 0 && distBelowEave <= 0.85) {
              eaveAo = 0.56 + 0.44 * smoothstep(0.0, 0.85, distBelowEave);
            } else if (distBelowEave < 0) {
              // Gable pediment above eave line: subtle roof overhang softening
              eaveAo = 0.84 + 0.14 * smoothstep(0.0, 1.4, -distBelowEave);
            }
            ao = splashAo * eaveAo;
          } else {
            const groundY = ctx.sampleTerrainY(vx, vz);
            ao = 0.80 + 0.20 * smoothstep(0.0, 1.2, vy - groundY);
          }
          break;
        }

        case 'bldg_window_door': {
          ao = 0.64;
          break;
        }

        case 'bldg_trim': {
          const b = findNearestBuilding(index.buildingCells.get(ck), vx, vy, vz);
          if (b) {
            const distBelowEave = b.roofY - vy;
            ao = distBelowEave >= -0.15 && distBelowEave <= 0.85
              ? 0.62 + 0.20 * smoothstep(0.0, 0.85, Math.max(0, distBelowEave))
              : 0.80;
          } else {
            ao = 0.80;
          }
          break;
        }

        case 'bldg_metal': {
          ao = 0.68;
          break;
        }

        case 'bldg_chimney': {
          const b = findNearestBuilding(index.buildingCells.get(ck), vx, vy, vz);
          if (b) {
            const hAboveRoof = vy - b.roofY;
            ao = 0.68 + 0.16 * smoothstep(1.2, 3.6, hAboveRoof);
          } else {
            ao = 0.68;
          }
          break;
        }

        case 'bldg_roof': {
          const b = findNearestBuilding(index.buildingCells.get(ck), vx, vy, vz);
          if (b) {
            const tRidge = smoothstep(0.0, b.estRidgeH, vy - b.roofY);
            ao = 0.86 + 0.14 * tRidge;
          } else {
            ao = 0.92;
          }
          break;
        }

        case 'bldg_balcony': {
          ao = 0.76;
          break;
        }

        case 'bridge_deck': {
          const ny = p + 1 < norm.length ? norm[p + 1] : 0;
          if (ny < -0.25) {
            ao = 0.46;
          } else {
            ao = 0.92 * computeTreeCanopyShade(index.treeCells.get(ck), vx, vy, vz, 0.85);
          }
          break;
        }

        case 'bridge_wall': {
          const trees = index.treeCells.get(ck);
          let baseFactor = 0.88;
          for (let j = 0; j < index.bridges.length; j++) {
            const br = index.bridges[j];
            if (
              vx >= br.minX - 1.5 &&
              vx <= br.maxX + 1.5 &&
              vz >= br.minZ - 1.5 &&
              vz <= br.maxZ + 1.5
            ) {
              baseFactor = 0.72 + 0.24 * smoothstep(0.0, 0.65, vy - br.deckY);
              break;
            }
          }
          ao = baseFactor * computeTreeCanopyShade(trees, vx, vy, vz, 0.85);
          break;
        }

        case 'water': {
          ao =
            0.96 *
            computeTreeCanopyShade(index.treeCells.get(ck), vx, vy, vz, 0.75) *
            computeBridgeUnderShade(index.bridges, vx, vy, vz);
          break;
        }

        default: {
          const groundY = ctx.sampleTerrainY(vx, vz);
          const h = vy - groundY;
          if (h >= -0.3 && h < 0.8) {
            ao = 0.76 + 0.19 * smoothstep(0.0, 0.8, h);
          } else {
            ao = 0.95;
          }
          break;
        }
      }

      const clampedAo = clamp(Number.isFinite(ao) ? ao : 0.95, AO_MIN, AO_MAX);
      patchData.writeUInt16LE(float32ToFloat16(clampedAo), off);
      off += 2;
    }
  }

  const zip = new AdmZip();
  zip.addFile('Manifest.json', Buffer.from(manifestJson, 'utf8'));
  zip.addFile('Config.ini', Buffer.from(configIni, 'utf8'));
  zip.addFile('Patch.data', patchData);
  return zip.toBuffer();
}
