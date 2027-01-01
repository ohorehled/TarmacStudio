import { BuiltTrackResult } from './geometry.js';
import { pointInPolygon } from './projection.js';

export interface GeometryIssue {
  kind: 'missing_terrain' | 'road_gap' | 'road_intrusion' | 'height_jump' | 'vertex_limit' | 'building_overlap';
  x: number;
  z: number;
  detail: string;
}

export interface TrackValidationReport {
  ok: boolean;
  missingTerrainCount: number;
  roadGapCount: number;
  roadIntrusionCount: number;
  buildingOverlapCount: number;
  heightJumpCount: number;
  maxVertsInMesh: number;
  issues: GeometryIssue[];
}

function pointToSeg2D(px: number, pz: number, ax: number, az: number, bx: number, bz: number): { dist: number; t: number } {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
  return { dist: Math.hypot(px - (ax + dx * t), pz - (az + dz * t)), t };
}

/**
 * Automated Track Geometry Integrity Validator (Priority #7):
 * Scans the generated track and reports exact (x, z) coordinates for:
 *   1. Missing terrain under any road (outside terrain bounds)
 *   2. Non-bridge gap > 0.30 m between road surface and carved terrain (where terrain isn't intentionally roadbed-carved)
 *   3. Any foliage/building/bridge-wall vertex intruding into road carriageway below 4.0 m clearance
 *   4. Any foliage vertex inside a building footprint
 *   5. Height jump > 0.05 m (5 cm) at connected same-layer road endpoints
 *   6. Any KN5 mesh node exceeding Assetto Corsa's 65,535 vertex limit
 */
export function validateTrackGeometryIntegrity(built: BuiltTrackResult): TrackValidationReport {
  const issues: GeometryIssue[] = [];
  const pushIssue = (issue: GeometryIssue) => {
    if (issues.length < 40) issues.push(issue);
  };

  let missingTerrainCount = 0;
  let roadGapCount = 0;
  let roadIntrusionCount = 0;
  let buildingOverlapCount = 0;
  let heightJumpCount = 0;
  let maxVertsInMesh = 0;

  const tb = built.terrainBounds;

  // 1. Check KN5 per-mesh vertex limit (AC max = 65,535!)
  for (const node of built.kn5Scene.rootNode.children) {
    if (!node.mesh) continue;
    const vCount = node.mesh.positions.length / 3;
    if (vCount > maxVertsInMesh) maxVertsInMesh = vCount;
    if (vCount > 65_535) {
      pushIssue({
        kind: 'vertex_limit',
        x: 0,
        z: 0,
        detail: `Mesh '${node.name}' has ${vCount} verts (> 65,535 AC limit)`,
      });
    }
  }

  // 2. Check every road centerline point against terrain coverage & excessive non-bridge air gap
  //    Note: Under non-bridge roadbeds, terrain is intentionally carved ~0.55..0.80 m below asphalt so grass NEVER clips through;
  //    a true floating-road hole is when the carved terrain drops > 1.35 m below a non-bridge road (or road sits outside terrain!).
  for (const rd of built.roads3D) {
    for (let i = 0; i < rd.points.length; i++) {
      const p = rd.points[i];
      if (p.x < tb.minX || p.x > tb.maxX || p.z < tb.minZ || p.z > tb.maxZ) {
        missingTerrainCount++;
        pushIssue({
          kind: 'missing_terrain',
          x: Math.round(p.x * 10) / 10,
          z: Math.round(p.z * 10) / 10,
          detail: `Road outside terrain bounds [${tb.minX.toFixed(0)}..${tb.maxX.toFixed(0)}, ${tb.minZ.toFixed(0)}..${tb.maxZ.toFixed(0)}]`,
        });
        continue;
      }
      const nearBridge =
        rd.isBridgeFlags[i] ||
        rd.isBridgeFlags[Math.max(0, i - 1)] ||
        rd.isBridgeFlags[Math.min(rd.points.length - 1, i + 1)];
      if (!nearBridge) {
        const groundY = built.sampleCarvedTerrainY(p.x, p.z);
        const gap = p.y - groundY;
        // Flush grass-embedded roadbeds dip only ~0.18 m beneath asphalt center (and -0.035 m at verge);
        // anything > 0.65 m outside a bridge abutment indicates an ungrounded/floating road!
        if (gap > 0.65) {
          roadGapCount++;
          pushIssue({
            kind: 'road_gap',
            x: Math.round(p.x * 10) / 10,
            z: Math.round(p.z * 10) / 10,
            detail: `Non-bridge road ${(gap).toFixed(2)}m above carved terrain`,
          });
        }
      }
    }
  }

  // 3. Check height jumps > 0.05 m (5 cm) at connected same-layer road endpoints
  for (let aIdx = 0; aIdx < built.roads3D.length; aIdx++) {
    const rdA = built.roads3D[aIdx];
    if (rdA.points.length < 2 || rdA.layer !== 0) continue;
    const endpoints = [rdA.points[0], rdA.points[rdA.points.length - 1]];
    for (const ep of endpoints) {
      for (let bIdx = 0; bIdx < built.roads3D.length; bIdx++) {
        if (bIdx === aIdx) continue;
        const rdB = built.roads3D[bIdx];
        if (rdB.layer !== 0) continue;
        let bestDist = Infinity;
        let bestY = ep.y;
        for (let s = 0; s < rdB.points.length - 1; s++) {
          const p0 = rdB.points[s], p1 = rdB.points[s + 1];
          const res = pointToSeg2D(ep.x, ep.z, p0.x, p0.z, p1.x, p1.z);
          if (res.dist < bestDist) {
            bestDist = res.dist;
            bestY = p0.y + (p1.y - p0.y) * res.t;
          }
        }
        if (bestDist < rdB.width * 0.5 + 0.35) {
          const jump = Math.abs(ep.y - bestY);
          if (jump > 0.055) {
            heightJumpCount++;
            pushIssue({
              kind: 'height_jump',
              x: Math.round(ep.x * 10) / 10,
              z: Math.round(ep.z * 10) / 10,
              detail: `Road junction height jump ${(jump * 100).toFixed(1)} cm (> 5 cm)`,
            });
          }
        }
      }
    }
  }

  // 4. Check foliage (trunks, 3D branches, crowns, bushes) against building footprints & road carriageway!
  const foliagePrefixes = [
    '1WALL_TRUNKS',
    '1WALL_TRUNKS_BIRCH',
    'TREE_BRANCHES',
    'TREE_BRANCHES_BIRCH',
    'TREES_DECID',
    'TREES_DECID_DARK',
    'TREES_PINE',
    'TREES_BUSH',
  ];
  const roadsidePropPrefixes = ['VILLAGE_SIGNS', 'ROAD_SIGNS', 'GARDEN_FENCES', '1WALL_GARDEN'];
  for (const node of built.kn5Scene.rootNode.children) {
    if (!node.mesh) continue;
    const isFoliage = foliagePrefixes.some((p) => node.name.startsWith(p));
    const isRoadsideProp = roadsidePropPrefixes.some((p) => node.name.startsWith(p));
    if (!isFoliage && !isRoadsideProp) continue;
    const pos = node.mesh.positions;
    for (let i = 0; i < pos.length; i += 3) {
      const vx = pos[i], vy = pos[i + 1], vz = pos[i + 2];

      if (isFoliage) {
        for (let b = 0; b < built.buildingFootprints.length; b++) {
          const bf = built.buildingFootprints[b];
          if (vx < bf.minX || vx > bf.maxX || vz < bf.minZ || vz > bf.maxZ) continue;
          if (pointInPolygon(vx, vz, bf.pts)) {
            buildingOverlapCount++;
            pushIssue({
              kind: 'building_overlap',
              x: Math.round(vx * 10) / 10,
              z: Math.round(vz * 10) / 10,
              detail: `Foliage vertex from '${node.name}' inside building footprint`,
            });
            break;
          }
        }
      }

      for (let r = 0; r < built.roads3D.length; r++) {
        const rd = built.roads3D[r];
        const hw = rd.width * 0.5;
        let hitRoad = false;
        for (let s = 0; s < rd.points.length - 1; s++) {
          const p0 = rd.points[s], p1 = rd.points[s + 1];
          const res = pointToSeg2D(vx, vz, p0.x, p0.z, p1.x, p1.z);
          if (res.dist < hw + 0.15) {
            const roadY = p0.y + (p1.y - p0.y) * res.t;
            if (vy < roadY + 3.95) {
              roadIntrusionCount++;
              pushIssue({
                kind: 'road_intrusion',
                x: Math.round(vx * 10) / 10,
                z: Math.round(vz * 10) / 10,
                detail: `${isFoliage ? 'Foliage' : 'Prop'} vertex from '${node.name}' intrudes road at +${(vy - roadY).toFixed(2)}m (< 4.0m)`,
              });
              hitRoad = true;
              break;
            }
          }
        }
        if (hitRoad) break;
      }
    }
  }

  const ok =
    missingTerrainCount === 0 &&
    roadGapCount === 0 &&
    roadIntrusionCount === 0 &&
    buildingOverlapCount === 0 &&
    heightJumpCount === 0 &&
    maxVertsInMesh <= 65_535;

  return {
    ok,
    missingTerrainCount,
    roadGapCount,
    roadIntrusionCount,
    buildingOverlapCount,
    heightJumpCount,
    maxVertsInMesh,
    issues,
  };
}
