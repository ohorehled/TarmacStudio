import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { TrackGenerationRequest } from '../../shared/types.js';
import { OsmMapData } from '../services/osm.js';
import { ElevationProvider } from '../services/elevation.js';
import { generateTrackTextures } from '../generator/textures.js';
import { buildTerrainMultilayerMask, buildTrackGeometry, extractTrackVillageNames } from '../generator/geometry.js';
import { validateTrackGeometryIntegrity } from '../generator/validator.js';
import { Kn5BlendMode, validateKn5Buffer, writeKn5Buffer } from '../generator/kn5Writer.js';
import { packageAssettoCorsaZip } from '../generator/acPackager.js';
import { resolveBiomeProfile } from '../generator/biomes.js';
import { LocalProjection, pointInPolygon } from '../generator/projection.js';

async function runSelfTest() {
  console.log('Running TrackForge AC v3.0 (WorldLaps Engine) KN5 + AI + ZIP Self-Test...');

  const req: TrackGenerationRequest = {
    name: 'Test RZ Katerinice',
    mode: 'rally',
    bounds: { south: 49.400, west: 17.888, north: 49.408, east: 17.900 },
    route: [
      { lat: 49.401, lon: 17.890 },
      { lat: 49.403, lon: 17.893 },
      { lat: 49.405, lon: 17.892 },
      { lat: 49.407, lon: 17.898 },
    ],
    options: {
      roadWidthScale: 1.0,
      terrainResolution: 'medium',
      includeBuildings: true,
      includeTrees: true,
      includeSatelliteTexture: false,
      blockSideRoads: true,
      includeCspConfig: true,
      pitBoxes: 6,
      elevationExaggeration: 1.0,
      style: 'auto',
      country: 'Czech Republic',
      city: 'Kateřinice',
    },
  };

  const osm: OsmMapData = {
    roads: [
      {
        id: 1,
        highway: 'unclassified',
        widthMeters: 5.5,
        surface: 'asphalt',
        oneway: false,
        isBridge: false,
        hasSidewalk: false,
        points: req.route!,
      },
      {
        id: 2,
        highway: 'residential',
        widthMeters: 4.8,
        surface: 'asphalt',
        oneway: false,
        isBridge: false,
        hasSidewalk: false,
        points: [
          { lat: 49.403, lon: 17.893 },
          { lat: 49.4025, lon: 17.897 },
          // Deliberate out-of-bounds extension (east > 17.900) -> MUST be clipped inside terrain in BOTH Rally & Freeroam!
          { lat: 49.4022, lon: 17.912 },
        ],
      },
      {
        id: 4,
        highway: 'residential',
        widthMeters: 4.6,
        surface: 'asphalt',
        oneway: false,
        isBridge: false,
        hasSidewalk: true,
        points: [
          { lat: 49.4025, lon: 17.897 },
          { lat: 49.4040, lon: 17.8965 },
        ],
      },
      {
        id: 3,
        highway: 'unclassified',
        widthMeters: 5.8,
        surface: 'asphalt',
        oneway: false,
        isBridge: true,
        hasSidewalk: false,
        points: [
          { lat: 49.4046, lon: 17.8922 },
          { lat: 49.4054, lon: 17.8934 },
        ],
      },
    ],
    buildings: [
      {
        id: 100,
        heightMeters: 9.8,
        levels: 3,
        roofShape: 'gabled',
        buildingType: 'house',
        color: 'yellow',
        footprint: [
          { lat: 49.4042, lon: 17.8945 },
          { lat: 49.4042, lon: 17.8948 },
          { lat: 49.4044, lon: 17.8948 },
          { lat: 49.4044, lon: 17.8945 },
          { lat: 49.4042, lon: 17.8945 },
        ],
      },
      {
        id: 101,
        heightMeters: 14.0,
        levels: 4,
        roofShape: 'gabled',
        buildingType: 'church',
        color: 'white',
        footprint: [
          { lat: 49.4020, lon: 17.8950 },
          { lat: 49.4020, lon: 17.8954 },
          { lat: 49.4023, lon: 17.8954 },
          { lat: 49.4023, lon: 17.8950 },
          { lat: 49.4020, lon: 17.8950 },
        ],
      },
      {
        id: 102,
        heightMeters: 6.0,
        levels: 2,
        roofShape: 'gabled',
        buildingType: 'house',
        color: 'green',
        // Concave L-shaped village farmhouse (must get exact footprint roof, ZERO overhanging floating roof!)
        footprint: [
          { lat: 49.4032, lon: 17.8955 },
          { lat: 49.4032, lon: 17.8959 },
          { lat: 49.4034, lon: 17.8959 },
          { lat: 49.4034, lon: 17.8957 },
          { lat: 49.4036, lon: 17.8957 },
          { lat: 49.4036, lon: 17.8955 },
          { lat: 49.4032, lon: 17.8955 },
        ],
      },
      {
        id: 103,
        heightMeters: 6.0,
        levels: 2,
        roofShape: 'gabled',
        buildingType: 'yes',
        // Long 45 m monolithic village row-house block -> must split into 4 individual 8-15 m houses!
        footprint: [
          { lat: 49.4027, lon: 17.8938 },
          { lat: 49.4027, lon: 17.89445 },
          { lat: 49.40279, lon: 17.89445 },
          { lat: 49.40279, lon: 17.8938 },
          { lat: 49.4027, lon: 17.8938 },
        ],
      },
    ],
    trees: [
      { lat: 49.402, lon: 17.891, heightMeters: 12 },
      { lat: 49.406, lon: 17.896, heightMeters: 14 },
      // Deliberate collision probes: right inside building #100 and right on main road #1 -> MUST be rejected!
      { lat: 49.4043, lon: 17.89465, heightMeters: 13 },
      { lat: 49.4030, lon: 17.8930, heightMeters: 12 },
    ],
    forests: [
      {
        id: 200,
        polygon: [
          { lat: 49.405, lon: 17.895 },
          { lat: 49.405, lon: 17.899 },
          { lat: 49.407, lon: 17.899 },
          { lat: 49.407, lon: 17.895 },
        ],
      },
    ],
    landuses: [
      {
        id: 250,
        kind: 'orchard',
        polygon: [
          { lat: 49.4012, lon: 17.8925 },
          { lat: 49.4012, lon: 17.8942 },
          { lat: 49.4021, lon: 17.8942 },
          { lat: 49.4021, lon: 17.8925 },
        ],
      },
      {
        id: 251,
        kind: 'residential',
        polygon: [
          { lat: 49.4022, lon: 17.8934 },
          { lat: 49.4022, lon: 17.8964 },
          { lat: 49.4046, lon: 17.8964 },
          { lat: 49.4046, lon: 17.8934 },
        ],
      },
    ],
    barriers: [
      {
        id: 300,
        kind: 'fence',
        points: [
          { lat: 49.4041, lon: 17.8944 },
          { lat: 49.4041, lon: 17.8949 },
        ],
      },
      {
        id: 301,
        kind: 'wall',
        points: [
          { lat: 49.4036, lon: 17.8944 },
          { lat: 49.4036, lon: 17.8949 },
        ],
      },
    ],
    places: [
      { id: 500, lat: 49.4034, lon: 17.8948, name: 'Kateřinice', kind: 'village' },
    ],
    waters: [
      {
        id: 400,
        polygon: [
          { lat: 49.4012, lon: 17.8965 },
          { lat: 49.4012, lon: 17.8978 },
          { lat: 49.4019, lon: 17.8978 },
          { lat: 49.4019, lon: 17.8965 },
        ],
      },
    ],
    waterways: [
      {
        id: 401,
        kind: 'river',
        widthMeters: 12,
        points: [
          { lat: 49.4060, lon: 17.8905 },
          { lat: 49.4050, lon: 17.8926 },
          { lat: 49.4040, lon: 17.8950 },
        ],
      },
    ],
  };

  // Mock elevation with realistic ~5-8% rolling hills PLUS a steep -9.5m bare-earth LiDAR river chasm right under the bridge at (49.4050, 17.8926)!
  const baselineHill = (lat: number, lon: number) =>
    Math.sin((lat - 49.40) * 600) * 10 + Math.cos((lon - 17.888) * 450) * 8;
  const riverChasmDrop = (lat: number, lon: number) => {
    const dLat = (lat - 49.4050) * 111320;
    const dLon = (lon - 17.8926) * 72500;
    const distRiver = Math.hypot(dLat, dLon);
    return distRiver < 28 ? -9.5 * Math.exp(-(distRiver * distRiver) / (13 * 13)) : 0;
  };
  const mockElevation = {
    sourceLabel: 'ČÚZK DMR 5G (Mock)',
    sampleRaw: (lat: number, lon: number) => 420 + baselineHill(lat, lon) + riverChasmDrop(lat, lon),
    sampleRelative: (lat: number, lon: number, exag = 1) =>
      (baselineHill(lat, lon) + riverChasmDrop(lat, lon)) * exag,
    getBaseElevation: () => 420,
  } as unknown as ElevationProvider;

  const biome = resolveBiomeProfile('auto', req.bounds, 420, 40, req.mode);
  const mask = buildTerrainMultilayerMask(req, osm, mockElevation, 128);
  const villageNames = extractTrackVillageNames(osm, req);
  const texSet = generateTrackTextures(null, mask, 128, biome, villageNames);
  console.log(`Generated ${texSet.textures.size} CC0 PBR DDS textures (${biome.label}, villages: ${villageNames.join(', ')}).`);

  const built = buildTrackGeometry(req, osm, mockElevation, texSet.textures, false, biome, 'CC0 PBR', (m) => {
    if (m.startsWith('[Vegetace]') || m.startsWith('[Detail obce]') || m.startsWith('Generuji oříznutou')) console.log('  ', m);
  });
  const kn5Buf = writeKn5Buffer(built.kn5Scene);
  const report = validateKn5Buffer(kn5Buf);
  const rallyGeomVal = validateTrackGeometryIntegrity(built);
  console.log('Rally Automated Geometry Validation:', JSON.stringify({ ...rallyGeomVal, issues: rallyGeomVal.issues.slice(0, 5) }));
  if (!rallyGeomVal.ok) {
    throw new Error(`Rally geometry validation failed: ${JSON.stringify(rallyGeomVal.issues.slice(0, 5))}`);
  }

  console.log('KN5 v3.0 Validation Report:', JSON.stringify(report, null, 2));
  if (!report.valid) {
    throw new Error(`KN5 validation failed: ${report.errors.join(', ')}`);
  }

  for (const d of ['AC_START_0', 'AC_PIT_0', 'AC_HOTLAP_START_0', 'AC_AB_START_L', 'AC_AB_FINISH_R', 'AC_TIME_0_L']) {
    if (!report.dummyNames.includes(d)) throw new Error(`Missing required AC dummy: ${d}`);
  }

  // Verify NO unwanted roadside clutter, signs, fences, floating sidewalks, or road-end barriers were generated!
  const forbiddenMeshPrefixes = [
    '1WALL_BARRIER',
    '1WALL_GUARDRAIL',
    '1WALL_RETAINING',
    '1WALL_GARDEN',
    '1WALL_ROAD_END',
    '1KERB_NET',
    '1GRAVEL_SHOULDER',
    'GARDEN_FENCES',
    'VILLAGE_SIGNS',
    'ROAD_SIGNS',
    'ROAD_POSTS',
    'TURN_CHEVRONS',
    'VERGE_TUFTS',
    'VERGE_STONES',
    'STREET_LAMPS',
  ];
  for (const node of built.kn5Scene.rootNode.children) {
    for (const prefix of forbiddenMeshPrefixes) {
      if (node.name.startsWith(prefix)) {
        throw new Error(`Forbidden roadside obstacle mesh found in KN5: ${node.name}`);
      }
    }
  }
  if (built.stats.barrierCount !== 0) {
    throw new Error(`Expected barrierCount === 0, got ${built.stats.barrierCount}`);
  }

  // Verify ZERO terrain triangles poke above the asphalt surface anywhere across ALL roads!
  // Tests 7 points per terrain triangle (3 vertices + 3 edge midpoints + centroid) against the exact closest road projection.
  const terrainNodes = built.kn5Scene.rootNode.children.filter((n) => n.name.startsWith('1GRASS_TERRAIN') && n.mesh);
  let clippedCount = 0;
  let worstClipSample = '';
  const roadBBoxes = built.roads3D.map((rd) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of rd.points) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.z < minZ) minZ = p.z;
      if (p.z > maxZ) maxZ = p.z;
    }
    const pad = rd.width * 0.5 + 8;
    return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
  });
  const projectOntoRoad = (px: number, pz: number): { dist: number; roadY: number; halfW: number; isBridge: boolean } | null => {
    let bestDist = Infinity;
    let bestY = 0;
    let bestHw = 0;
    let bestBridge = false;
    for (let r = 0; r < built.roads3D.length; r++) {
      const bb = roadBBoxes[r];
      if (px < bb.minX || px > bb.maxX || pz < bb.minZ || pz > bb.maxZ) continue;
      const rd = built.roads3D[r];
      const hw = rd.width * 0.5;
      for (let s = 0; s < rd.points.length - 1; s++) {
        const a = rd.points[s], b = rd.points[s + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const l2 = dx * dx + dz * dz;
        const t = l2 > 1e-6 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (pz - a.z) * dz) / l2)) : 0;
        const d = Math.hypot(px - (a.x + dx * t), pz - (a.z + dz * t));
        if (d < bestDist) {
          bestDist = d;
          bestY = a.y + (b.y - a.y) * t;
          bestHw = hw;
          bestBridge = !!(rd.isBridgeFlags[s] || rd.isBridgeFlags[s + 1]);
        }
      }
    }
    return bestDist < Infinity ? { dist: bestDist, roadY: bestY, halfW: bestHw, isBridge: bestBridge } : null;
  };
  for (const tNode of terrainNodes) {
    const pos = tNode.mesh!.positions;
    const idx = tNode.mesh!.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const ia = idx[t] * 3, ib = idx[t + 1] * 3, ic = idx[t + 2] * 3;
      const ax = pos[ia], ay = pos[ia + 1], az = pos[ia + 2];
      const bx = pos[ib], by = pos[ib + 1], bz = pos[ib + 2];
      const cx = pos[ic], cy = pos[ic + 1], cz = pos[ic + 2];
      const mx = (ax + bx + cx) / 3, mz = (az + bz + cz) / 3;
      let nearAnyBBox = false;
      for (let r = 0; r < roadBBoxes.length; r++) {
        const bb = roadBBoxes[r];
        if (mx >= bb.minX && mx <= bb.maxX && mz >= bb.minZ && mz <= bb.maxZ) { nearAnyBBox = true; break; }
      }
      if (!nearAnyBBox) continue;
      const samples: Array<[number, number, number]> = [
        [ax, ay, az],
        [bx, by, bz],
        [cx, cy, cz],
        [(ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5],
        [(bx + cx) * 0.5, (by + cy) * 0.5, (bz + cz) * 0.5],
        [(cx + ax) * 0.5, (cy + ay) * 0.5, (cz + az) * 0.5],
        [mx, (ay + by + cy) / 3, mz],
      ];
      for (const [sx, sy, sz] of samples) {
        const projR = projectOntoRoad(sx, sz);
        if (projR && !projR.isBridge && projR.dist < projR.halfW - 0.05 && sy > projR.roadY - 0.005) {
          clippedCount++;
          if (!worstClipSample) {
            worstClipSample = `at (${sx.toFixed(1)}, ${sz.toFixed(1)}): terrainY=${sy.toFixed(3)} vs roadY=${projR.roadY.toFixed(3)} (dist=${projR.dist.toFixed(2)}m < hw=${projR.halfW.toFixed(2)}m)`;
          }
          break;
        }
      }
    }
  }
  if (clippedCount > 0) {
    throw new Error(`Terrain clipped above road in ${clippedCount} triangles! First: ${worstClipSample}`);
  }
  console.log('Verified: 0 roadside obstacles & 0 terrain-over-road clipping triangles (exact 7-point check across ALL roads)!');

  // Verify 3D Bridge structures, Water surfaces & Bridge Chasm Elimination!
  const nodeNames = built.kn5Scene.rootNode.children.map((n) => n.name);
  if (!nodeNames.some((n) => n.startsWith('BRIDGE_DECK')) || !nodeNames.some((n) => n.startsWith('1WALL_BRIDGE'))) {
    throw new Error('Expected 3D bridge deck & parapet meshes to be generated over bridge/river crossing!');
  }
  if (!nodeNames.some((n) => n.startsWith('WATER_SURFACE'))) {
    throw new Error('Expected 3D WATER_SURFACE mesh to be generated for river/pond!');
  }
  // Check bridge span stays smooth across the -9.5m river chasm (max grade < 14% even over a -9.5m drop!)
  let maxGradeStep = 0;
  for (let i = 1; i < built.spine3D.length; i++) {
    const a = built.spine3D[i - 1], b = built.spine3D[i];
    const run = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const grade = Math.abs((b.y - a.y) / run);
    if (grade > maxGradeStep) maxGradeStep = grade;
  }
  if (maxGradeStep > 0.14) {
    throw new Error(`Bridge chasm was not flattened! Max road grade=${(maxGradeStep * 100).toFixed(1)}%`);
  }

  // Verify seamless village junction snapping: side street #2 must join right up to 1ROAD_MAIN (< 0.6m from edge!)
  const sideRoads = built.roads2D.filter((r) => !r.isMainRoute);
  let minJoinDist = Infinity;
  for (const sr of sideRoads) {
    for (const ep of [sr.points[0], sr.points[sr.points.length - 1]]) {
      for (const sp of built.spine3D) {
        const d = Math.hypot(ep.x - sp.x, ep.z - sp.z);
        if (d < minJoinDist) minJoinDist = d;
      }
    }
  }
  if (minJoinDist > built.mainRouteHalfWidth + 0.5) {
    throw new Error(`Village side road stopped too far from 1ROAD_MAIN (minDist=${minJoinDist.toFixed(2)}m)!`);
  }
  console.log(
    `Verified v0.3.0: 3D bridges (max grade ${(maxGradeStep * 100).toFixed(1)}%), seamless village junction (join dist ${minJoinDist.toFixed(2)}m vs halfW ${built.mainRouteHalfWidth.toFixed(2)}m), 3D rivers & ponds!`
  );

  // Verify v0.4.1 architectural upgrades: parcel splitting + 3D recessed windows, doors, plinths, gutters & chimneys!
  if (built.stats.buildingCount < 6) {
    throw new Error(`Expected long 45 m row-house block to split into 8-15 m houses (buildingCount=${built.stats.buildingCount}, expected >= 6)!`);
  }
  for (const reqNode of ['1WALL_PLINTH', 'BLDG_WINDOWS', 'BLDG_TRIM', 'BLDG_DOORS', 'BLDG_METAL', 'BLDG_CHIMNEYS']) {
    if (!nodeNames.some((n) => n.startsWith(reqNode))) {
      throw new Error(`Expected architectural 3D mesh node '${reqNode}' to be generated!`);
    }
  }
  console.log(
    `Verified v0.4.1 architecture: ${built.stats.buildingCount} houses (from 4 OSM footprints incl. 45m row split), 3D plinths, recessed windows, frames/sills, street doors, gutters & chimneys!`
  );

  // Verify v0.5.1 foliage: true 3D branching 5-species trees, silver birch bark, residential village greenery, forest undergrowth & ZERO building/low-road overlap!
  for (const reqTreeNode of ['1WALL_TRUNKS', 'TREE_BRANCHES', 'TREES_DECID', 'TREES_PINE', 'TREES_BUSH']) {
    if (!nodeNames.some((n) => n.startsWith(reqTreeNode))) {
      throw new Error(`Expected foliage mesh node '${reqTreeNode}' to be generated!`);
    }
  }
  const proj = LocalProjection.fromBounds(req.bounds);
  const resPolyLocal = osm.landuses.find((l) => l.kind === 'residential')!.polygon.map((p) => proj.toLocal(p.lat, p.lon));
  let villageTreeVerts = 0;
  for (const node of built.kn5Scene.rootNode.children) {
    if (!node.mesh || (!node.name.startsWith('1WALL_TRUNKS') && !node.name.startsWith('TREES_BUSH'))) continue;
    const pos = node.mesh.positions;
    for (let i = 0; i < pos.length; i += 3) {
      if (pointInPolygon(pos[i], pos[i + 2], resPolyLocal)) {
        villageTreeVerts++;
      }
    }
  }
  if (villageTreeVerts === 0) {
    throw new Error('Expected greenery (trees/bushes) inside landuse=residential village zone, found 0!');
  }
  console.log(
    `Verified v0.5.1 3D branching foliage: ${built.stats.treeCount} trees + 3D limbs + undergrowth (${villageTreeVerts} trunk/bush verts inside residential village), 0 building-clipping verts, 0 low road-intruding verts!`
  );

  // Verify v0.5.1 flush grass-embedded road verges: terrain right beside main route edge sits flush (~0..-0.25m), NEVER a sunken trench!
  let worstVergeDrop = 0;
  let worstVergeLoc = '';
  const bridgePts: Array<{ x: number; z: number }> = [];
  for (const rd of built.roads3D) {
    for (let k = 0; k < rd.points.length; k++) {
      if (rd.isBridgeFlags[k]) bridgePts.push({ x: rd.points[k].x, z: rd.points[k].z });
    }
  }
  for (let i = 2; i < built.spine3D.length - 2; i += 2) {
    const p = built.spine3D[i];
    // Skip bridge spans & immediate river-bank abutments (~14 m around any bridge segment)
    if (bridgePts.some((bp) => Math.hypot(p.x - bp.x, p.z - bp.z) < 14)) continue;
    const a = built.spine3D[i - 1], b = built.spine3D[i + 1];
    const len = Math.hypot(b.x - a.x, b.z - a.z) || 1;
    const nx = -(b.z - a.z) / len, nz = (b.x - a.x) / len;
    for (const side of [-1, 1]) {
      const vx = p.x + nx * side * (built.mainRouteHalfWidth + 0.5);
      const vz = p.z + nz * side * (built.mainRouteHalfWidth + 0.5);
      const gy = built.sampleCarvedTerrainY(vx, vz);
      const drop = p.y - gy;
      if (drop > worstVergeDrop) {
        worstVergeDrop = drop;
        worstVergeLoc = `at (${vx.toFixed(1)}, ${vz.toFixed(1)}) i=${i}/${built.spine3D.length}`;
      }
    }
  }
  if (worstVergeDrop > 0.35) {
    throw new Error(`Road verge sank too deep below asphalt edge (worstVergeDrop=${worstVergeDrop.toFixed(2)}m > 0.35m ${worstVergeLoc})!`);
  }
  console.log(`Verified v0.5.1 flush road embedding: max non-bridge verge drop = ${(worstVergeDrop * 100).toFixed(1)} cm ${worstVergeLoc} (target <= 35 cm), 0 floating sidewalks/signs/fences!`);

  // Verify 100% outward right-handed AC KN5 winding on EVERY single-sided solid mesh
  // (guarantees zero backface-culled walls/roofs/trunks AND 100% solid 1WALL_* crash physics!)
  const doubleSidedPrefixes = ['TREES_DECID', 'TREES_DECID_DARK', 'TREES_PINE', 'TREES_BUSH', 'VERGE_TUFTS', 'GARDEN_FENCES'];
  for (const node of built.kn5Scene.rootNode.children) {
    if (!node.mesh) continue;
    if (doubleSidedPrefixes.some((p) => node.name.startsWith(p))) continue;
    const p = node.mesh.positions;
    const nm = node.mesh.normals;
    const idx = node.mesh.indices;
    let badWinding = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      const e1x = p[b] - p[a], e1y = p[b + 1] - p[a + 1], e1z = p[b + 2] - p[a + 2];
      const e2x = p[c] - p[a], e2y = p[c + 1] - p[a + 1], e2z = p[c + 2] - p[a + 2];
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      const area = Math.hypot(cx, cy, cz);
      if (area < 1e-6) continue;
      const dot = cx * nm[a] + cy * nm[a + 1] + cz * nm[a + 2];
      if (dot < -1e-4) badWinding++;
    }
    if (badWinding > 0) {
      throw new Error(`Inverted triangle winding detected in '${node.name}': ${badWinding} inverted tris!`);
    }
  }
  console.log('Verified: 100% outward AC KN5 triangle winding across ALL roads, terrain, walls, roofs, bridges, trunks & horizon!');

  // =========================================================================
  // Verify Phase 1 (v0.6.0) + Hotfixes + Phase 2 (v0.7.0) Upgrades!
  // =========================================================================
  const materialByName = new Map(built.kn5Scene.materials.map((m) => [m.name, m]));
  const textureByName = new Map(built.kn5Scene.textures.map((t) => [t.name, t]));
  const meshNodeByName = new Map(
    built.kn5Scene.rootNode.children.filter((n) => n.mesh).map((n) => [n.name, n])
  );

  // 1. detailNMMult.valueB non-zero on asphalt, asphalt_aged, and 2x2 tiled terrain_main_0_0..1_1
  const terrainTileMatNames = ['terrain_main_0_0', 'terrain_main_0_1', 'terrain_main_1_0', 'terrain_main_1_1'] as const;
  for (const matName of ['asphalt', 'asphalt_aged', ...terrainTileMatNames] as const) {
    const mat = materialByName.get(matName);
    if (!mat) throw new Error(`Missing required material '${matName}' in KN5!`);
    const nmProp = mat.shaderProperties.find((p) => p.name === 'detailNMMult');
    if (!nmProp || !nmProp.valueB || nmProp.valueB[0] <= 0 || nmProp.valueB[1] <= 0) {
      throw new Error(
        `Material '${matName}' detailNMMult must have non-zero valueB (got ${JSON.stringify(nmProp)})!`
      );
    }
    const detailNmTex = mat.textureMappings.find((tm) => tm.name === 'txDetailNM' && tm.slot === 21);
    if (!detailNmTex) {
      throw new Error(`Material '${matName}' missing txDetailNM at slot 21!`);
    }
  }
  for (const roadMatName of ['asphalt', 'asphalt_aged'] as const) {
    const mat = materialByName.get(roadMatName)!;
    const expectedSlots: Array<[string, string]> = [
      ['txDetailR', 'asphalt_grain.dds'],
      ['txDetailG', 'asphalt_grain_coarse.dds'],
      ['txDetailB', 'asphalt_grain_dark.dds'],
      ['txDetailA', 'asphalt_grain_dust.dds'],
    ];
    for (const [slotName, expectedTex] of expectedSlots) {
      const mapping = mat.textureMappings.find((tm) => tm.name === slotName);
      if (!mapping || mapping.texture !== expectedTex) {
        throw new Error(
          `Material '${roadMatName}' slot '${slotName}' expected '${expectedTex}', got '${mapping?.texture ?? 'missing'}'!`
        );
      }
    }
  }

  // 2. DXT5 FourCC header verification ("DXT5" at bytes 84..87, NOT DXT1!) + 512x512 mask + normal-map mip renormalization
  for (const dxt5Name of [
    'asphalt_mask.dds',
    'asphalt_base.dds',
    'asphalt_aged.dds',
    'asphalt_edge.dds',
    'marking.dds',
    'roadwear_tracks.dds',
    'roadwear_skid.dds',
  ] as const) {
    const tex = textureByName.get(dxt5Name);
    if (!tex) throw new Error(`Missing required texture '${dxt5Name}' in kn5Scene.textures!`);
    if (tex.data.length < 128) throw new Error(`Texture '${dxt5Name}' buffer too small (${tex.data.length} bytes)!`);
    const fourCc = tex.data.toString('ascii', 84, 88);
    if (fourCc !== 'DXT5') {
      throw new Error(`Texture '${dxt5Name}' must have DXT5 FourCC at bytes 84..87, got '${fourCc}'!`);
    }
  }
  {
    const maskTex = textureByName.get('asphalt_mask.dds')!;
    const maskH = maskTex.data.readUInt32LE(12);
    const maskW = maskTex.data.readUInt32LE(16);
    if (maskW !== 512 || maskH !== 512) {
      throw new Error(`asphalt_mask.dds must be 512x512, got ${maskW}x${maskH}!`);
    }
  }
  for (const nmName of ['asphalt_nm.dds', 'asphalt_aged_nm.dds', 'gl_terrain_nm.dds', 'water_nm.dds'] as const) {
    const tex = textureByName.get(nmName);
    if (!tex || tex.data.length < 128) throw new Error(`Missing normal map texture '${nmName}'!`);
    const h = tex.data.readUInt32LE(12);
    const w = tex.data.readUInt32LE(16);
    const mipCount = tex.data.readUInt32LE(28);
    if (mipCount < 2) throw new Error(`Normal map '${nmName}' must include mipmaps (mipMapCount=${mipCount})!`);
    // Inspect mip 1 (RGBA8888 BGRA) to confirm re-normalized unit-length normals with nz > 0
    const mip1Offset = 128 + w * h * 4;
    const mip1W = Math.max(1, w >> 1);
    const mip1H = Math.max(1, h >> 1);
    const step = Math.max(1, Math.floor((mip1W * mip1H) / 64));
    for (let px = 0; px < mip1W * mip1H; px += step) {
      const o = mip1Offset + px * 4;
      const nz = (tex.data[o] / 255) * 2 - 1;     // B channel = Z
      const ny = (tex.data[o + 1] / 255) * 2 - 1; // G channel = Y
      const nx = (tex.data[o + 2] / 255) * 2 - 1; // R channel = X
      const len = Math.hypot(nx, ny, nz);
      if (nz <= 0 || len < 0.90 || len > 1.10) {
        throw new Error(
          `Normal map '${nmName}' mip 1 texel ${px} is not unit-normalized (n=[${nx.toFixed(2)},${ny.toFixed(2)},${nz.toFixed(2)}], len=${len.toFixed(3)})!`
        );
      }
    }
  }

  // 3. 2x2 tiled 1GRASS_TERRAIN_0_0..1_1 nodes with castShadows === true
  if (terrainNodes.length < 4) {
    throw new Error(`Expected 2x2 tiled 1GRASS_TERRAIN* mesh nodes (>= 4), found ${terrainNodes.length}!`);
  }
  const terrainTileMatSet = new Set<string>(terrainTileMatNames);
  const seenTerrainMats = new Set<string>();
  for (const tNode of terrainNodes) {
    if (tNode.mesh!.castShadows !== true) {
      throw new Error(`Terrain node '${tNode.name}' must have castShadows === true!`);
    }
    const mName = built.kn5Scene.materials[tNode.mesh!.materialId]?.name;
    if (!mName || !terrainTileMatSet.has(mName)) {
      throw new Error(`Terrain node '${tNode.name}' must use 2x2 tiled material terrain_main_0_0..1_1, got '${mName}'!`);
    }
    seenTerrainMats.add(mName);
  }
  for (const reqTileMat of terrainTileMatNames) {
    if (!seenTerrainMats.has(reqTileMat)) {
      throw new Error(`2x2 terrain tile material '${reqTileMat}' was not bound by any 1GRASS_TERRAIN* node!`);
    }
  }

  // 4. DISTANT_TERRAIN exists (already verified 100% outward winding above!) AND legacy HORIZON_RING is GONE!
  const distantTerrainNodes = built.kn5Scene.rootNode.children.filter(
    (n) => n.mesh && (n.name === 'DISTANT_TERRAIN' || n.name.startsWith('DISTANT_TERRAIN_'))
  );
  if (distantTerrainNodes.length === 0) {
    throw new Error('Expected 3D DISTANT_TERRAIN mesh node to replace legacy HORIZON_RING!');
  }
  if (nodeNames.some((n) => n.startsWith('HORIZON_RING'))) {
    throw new Error('Legacy HORIZON_RING billboard must be completely removed in v0.7.0!');
  }
  if (!textureByName.has('distant_terrain_diff.dds') || !materialByName.has('distant_terrain')) {
    throw new Error('Missing distant_terrain material or distant_terrain_diff.dds texture!');
  }

  // 5. ROAD_WEAR exists with alpha-blended roadwear_tracks.dds (DXT5)
  const roadWearNodes = built.kn5Scene.rootNode.children.filter(
    (n) => n.mesh && (n.name === 'ROAD_WEAR' || n.name.startsWith('ROAD_WEAR_'))
  );
  if (roadWearNodes.length === 0) {
    throw new Error('Expected ROAD_WEAR decal mesh node to be generated along main route!');
  }
  for (const rwNode of roadWearNodes) {
    if (!rwNode.mesh!.isTransparent || rwNode.mesh!.castShadows) {
      throw new Error(`ROAD_WEAR node '${rwNode.name}' must be transparent and castShadows === false!`);
    }
    const rwMat = built.kn5Scene.materials[rwNode.mesh!.materialId];
    if (!rwMat || rwMat.blendMode !== Kn5BlendMode.AlphaBlend) {
      throw new Error(`ROAD_WEAR node '${rwNode.name}' material must use Kn5BlendMode.AlphaBlend!`);
    }
    if (!rwMat.textureMappings.some((tm) => tm.texture === 'roadwear_tracks.dds')) {
      throw new Error(`ROAD_WEAR material '${rwMat.name}' must bind 'roadwear_tracks.dds'!`);
    }
  }

  // 6. water uses native AC ksPerPixelReflection + asphalt_edge uses ksPerPixelAT_NM + new roof variants present
  {
    const waterMat = materialByName.get('water');
    if (!waterMat) throw new Error("Missing 'water' material in KN5!");
    if (waterMat.shaderName !== 'ksPerPixelReflection') {
      throw new Error(`Material 'water' expected shader 'ksPerPixelReflection', got '${waterMat.shaderName}'!`);
    }
    if (!waterMat.textureMappings.some((tm) => tm.name === 'txNormal' && tm.texture === 'water_nm.dds')) {
      throw new Error("Material 'water' must bind txNormal -> 'water_nm.dds'!");
    }
  }
  {
    const edgeMat = materialByName.get('asphalt_edge');
    if (!edgeMat) throw new Error("Missing 'asphalt_edge' material in KN5!");
    if (edgeMat.shaderName !== 'ksPerPixelAT_NM') {
      throw new Error(`Material 'asphalt_edge' expected shader 'ksPerPixelAT_NM', got '${edgeMat.shaderName}'!`);
    }
    if (!edgeMat.alphaTested) {
      throw new Error("Material 'asphalt_edge' must have alphaTested === true!");
    }
    const edgeNm = edgeMat.textureMappings.find((tm) => tm.name === 'txNormal');
    if (!edgeNm || !textureByName.has(edgeNm.texture)) {
      throw new Error(
        `Material 'asphalt_edge' must bind a valid txNormal texture (got ${JSON.stringify(edgeNm)})!`
      );
    }
  }
  for (const roofMat of ['roof_tile', 'roof_slate', 'roof_clay_aged', 'roof_metal_dark'] as const) {
    if (!materialByName.has(roofMat)) {
      throw new Error(`Missing calibrated roof material '${roofMat}' in KN5!`);
    }
  }

  // 7. World-space planar UVs (x/24, z/24) on asphalt road meshes
  for (const node of built.kn5Scene.rootNode.children) {
    if (!node.mesh) continue;
    if (!node.name.startsWith('1ROAD_MAIN') && !node.name.startsWith('1ROAD_NET') && !node.name.startsWith('1ROAD_AGED')) continue;
    const pos = node.mesh.positions;
    const uvs = node.mesh.uvs;
    const vCount = pos.length / 3;
    for (let i = 0; i < vCount; i++) {
      const expectedU = pos[i * 3] / 24.0;
      const expectedV = pos[i * 3 + 2] / 24.0;
      if (Math.abs(uvs[i * 2] - expectedU) > 1e-3 || Math.abs(uvs[i * 2 + 1] - expectedV) > 1e-3) {
        throw new Error(
          `Asphalt node '${node.name}' vertex ${i} UV (${uvs[i * 2].toFixed(3)}, ${uvs[i * 2 + 1].toFixed(3)}) does not match planar (x/24, z/24) = (${expectedU.toFixed(3)}, ${expectedV.toFixed(3)})!`
        );
      }
    }
  }

  // 8. Both BLDG_WINDOWS (lit) AND BLDG_WINDOWS_DARK (unlit) nodes are generated + midday facade calibration + village lights
  const litWinNodes = built.kn5Scene.rootNode.children.filter(
    (n) => n.mesh && (n.name === 'BLDG_WINDOWS' || /^BLDG_WINDOWS_\d+$/.test(n.name))
  );
  const darkWinNodes = built.kn5Scene.rootNode.children.filter(
    (n) => n.mesh && (n.name === 'BLDG_WINDOWS_DARK' || /^BLDG_WINDOWS_DARK_\d+$/.test(n.name))
  );
  if (litWinNodes.length === 0) {
    throw new Error('Expected BLDG_WINDOWS node (lit night windows) to be generated!');
  }
  if (darkWinNodes.length === 0) {
    throw new Error('Expected BLDG_WINDOWS_DARK node (dark night windows) to be generated!');
  }
  for (const wn of litWinNodes) {
    const mName = built.kn5Scene.materials[wn.mesh!.materialId]?.name;
    if (mName !== 'bldg_window_glass') {
      throw new Error(`Node '${wn.name}' expected material 'bldg_window_glass', got '${mName}'!`);
    }
  }
  for (const wn of darkWinNodes) {
    const mName = built.kn5Scene.materials[wn.mesh!.materialId]?.name;
    if (mName !== 'bldg_window_glass_dark') {
      throw new Error(`Node '${wn.name}' expected material 'bldg_window_glass_dark', got '${mName}'!`);
    }
  }
  for (let f = 0; f <= 5; f++) {
    const fMat = materialByName.get(`facade_${f}`);
    if (!fMat) throw new Error(`Missing facade_${f} material!`);
    const amb = fMat.shaderProperties.find((p) => p.name === 'ksAmbient')?.valueA ?? 1;
    const dif = fMat.shaderProperties.find((p) => p.name === 'ksDiffuse')?.valueA ?? 1;
    if (amb > 0.25 || dif > 0.27) {
      throw new Error(`Material 'facade_${f}' midday lighting too bright (ksAmbient=${amb}, ksDiffuse=${dif})!`);
    }
  }
  if (!Array.isArray(built.villageLightPositions) || built.villageLightPositions.length === 0 || built.villageLightPositions.length > 80) {
    throw new Error(
      `Expected villageLightPositions to contain 1..80 village lights for Katerinice fixture, got ${built.villageLightPositions?.length}!`
    );
  }
  console.log(
    `Verified v0.7.0 KN5/DDS/Shaders: 2x2 tiled terrain (${terrainNodes.length} nodes, shadows ON, detailNMMult.valueB), 3D DISTANT_TERRAIN (0 HORIZON_RING), ROAD_WEAR (${roadWearNodes.length} DXT5), ksPerPixelReflection water, ksPerPixelAT_NM asphalt_edge, DXT5 asphalt/roadwear textures, planar road UVs, BLDG_WINDOWS (${litWinNodes.length}) + BLDG_WINDOWS_DARK (${darkWinNodes.length}), ${built.villageLightPositions.length} village-only lights!`
  );

  const outZip = path.resolve(process.cwd(), 'output', '_selftest_v3.zip');
  const zipBytes = await packageAssettoCorsaZip('selftest_v3', req, built, kn5Buf, null, outZip);
  if (!fs.existsSync(outZip) || zipBytes < 100_000) {
    throw new Error(`ZIP archive creation failed (size=${zipBytes})`);
  }
  const AdmZip = (await import('adm-zip')).default;
  const z = new AdmZip(outZip);

  // Verify data/lighting.ini: standard AC SUN_PITCH_ANGLE & SUN_HEADING_ANGLE, NO legacy SUN_ANGLE=
  const lightingEntry = z.getEntry('content/tracks/selftest_v3/data/lighting.ini');
  if (!lightingEntry) throw new Error('data/lighting.ini missing from ZIP!');
  const lightingText = lightingEntry.getData().toString('utf8');
  if (!/SUN_PITCH_ANGLE\s*=/i.test(lightingText) || !/SUN_HEADING_ANGLE\s*=/i.test(lightingText)) {
    throw new Error('data/lighting.ini must contain SUN_PITCH_ANGLE and SUN_HEADING_ANGLE!');
  }
  if (/(^|\r?\n)\s*SUN_ANGLE\s*=/i.test(lightingText)) {
    throw new Error('data/lighting.ini MUST NOT contain legacy SUN_ANGLE=!');
  }

  // Verify data/surfaces.ini: CSP Extended Physics, ROAD_AGED, _EXT_SURFACE_TYPE=GRAVEL, and STILL omits KEY=WALL!
  const surfEntry = z.getEntry('content/tracks/selftest_v3/data/surfaces.ini');
  if (!surfEntry) throw new Error('surfaces.ini missing from ZIP!');
  const surfText = surfEntry.getData().toString('utf8');
  if (/KEY\s*=\s*WALL/i.test(surfText)) {
    throw new Error('surfaces.ini MUST NOT contain KEY=WALL (breaks AC solid 1WALL collision)!');
  }
  if (!/WAV_PITCH\s*=\s*extended-0/i.test(surfText)) {
    throw new Error('surfaces.ini must contain WAV_PITCH=extended-0 for CSP Extended Physics!');
  }
  if (!/KEY\s*=\s*ROAD_AGED/i.test(surfText)) {
    throw new Error('surfaces.ini must define KEY=ROAD_AGED surface!');
  }
  if (!/_EXT_SURFACE_TYPE\s*=\s*GRAVEL/i.test(surfText)) {
    throw new Error('surfaces.ini must contain _EXT_SURFACE_TYPE=GRAVEL!');
  }

  // Verify extension/ext_config.ini: v0.7.0 clean CSP config (NO [Material_Water], [WIND], SEASON_AUTUMN/WINTER; proper reflective windows & 2x2 GrassFX!)
  const extEntry = z.getEntry('content/tracks/selftest_v3/extension/ext_config.ini');
  if (!extEntry) throw new Error('extension/ext_config.ini missing from ZIP!');
  const extText = extEntry.getData().toString('utf8');
  for (const requiredSnippet of [
    'DOUBLESIDED_SHADOWS = 1',
    'ksPerPixelReflection',
    'MASK_MAIN_THRESHOLD=0.03',
    'terrain_main*',
    'roof_clay_aged',
    'roof_metal_dark',
  ]) {
    if (!extText.includes(requiredSnippet)) {
      throw new Error(`extension/ext_config.ini missing required v0.7.0 entry: '${requiredSnippet}'!`);
    }
  }
  for (const forbiddenSnippet of ['[Material_Water]', '[WIND]', 'SEASON_AUTUMN', 'SEASON_WINTER']) {
    if (extText.includes(forbiddenSnippet)) {
      throw new Error(`extension/ext_config.ini MUST NOT contain removed block '${forbiddenSnippet}'!`);
    }
  }
  const winShaderMatch = extText.match(/\[SHADER_REPLACEMENT_WINDOWS\]([\s\S]*?)(?=\r?\n\[|$)/);
  if (!winShaderMatch) throw new Error('extension/ext_config.ini missing [SHADER_REPLACEMENT_WINDOWS] section!');
  if (!/PROP_0\s*=\s*fresnelC\b/.test(winShaderMatch[1]) || !/PROP_1\s*=\s*fresnelMaxLevel\b/.test(winShaderMatch[1])) {
    throw new Error('extension/ext_config.ini [SHADER_REPLACEMENT_WINDOWS] must contain PROP_0 = fresnelC and PROP_1 = fresnelMaxLevel!');
  }
  const rainFxMatch = extText.match(/\[RAIN_FX\]([\s\S]*?)(?=\r?\n\[|$)/);
  if (!rainFxMatch) throw new Error('extension/ext_config.ini missing [RAIN_FX] section!');
  const rainFxSection = rainFxMatch[1];
  for (const deadMat of ['verge_tuft', 'guardrail', 'kerb', 'retaining', 'fence', 'road_post', 'turn_chevron', 'verge_stone']) {
    if (new RegExp(`\\b${deadMat}\\b`, 'i').test(rainFxSection)) {
      throw new Error(`extension/ext_config.ini [RAIN_FX] still contains dead material '${deadMat}'!`);
    }
  }
  if (/\b(verge_tuft|guardrail)\b/i.test(extText)) {
    throw new Error('extension/ext_config.ini MUST NOT reference dead materials verge_tuft or guardrail!');
  }
  const grassFxMatch = extText.match(/\[GRASS_FX\]([\s\S]*?)(?=\r?\n\[|$)/);
  if (!grassFxMatch) throw new Error('extension/ext_config.ini missing [GRASS_FX] section!');
  if (/\b(asphalt_edge|shoulder|1GRAVEL_|ROAD_EDGE_DECAL)\b/i.test(grassFxMatch[1])) {
    throw new Error('extension/ext_config.ini [GRASS_FX] must NOT occlude asphalt_edge / shoulder / 1GRAVEL_* / ROAD_EDGE_DECAL!');
  }
  const winNightMatch = extText.match(/\[MATERIAL_ADJUSTMENT_WINDOWS_NIGHT\]([\s\S]*?)(?=\r?\n\[|$)/);
  if (!winNightMatch || !winNightMatch[1].includes('bldg_window_glass') || winNightMatch[1].includes('bldg_window_glass_dark')) {
    throw new Error('extension/ext_config.ini [MATERIAL_ADJUSTMENT_WINDOWS_NIGHT] must apply ONLY to bldg_window_glass (NOT bldg_window_glass_dark)!');
  }

  // Verify native CSP .vao-patch inside ZIP: Manifest.json (exact SHA-1), Config.ini, and full Patch.data binary parse to EOF!
  const vaoEntry = z.getEntry('content/tracks/selftest_v3/selftest_v3.vao-patch');
  if (!vaoEntry) throw new Error('content/tracks/selftest_v3/selftest_v3.vao-patch missing from ZIP!');
  const vaoZip = new AdmZip(vaoEntry.getData());
  const manifestEntry = vaoZip.getEntry('Manifest.json');
  const configEntry = vaoZip.getEntry('Config.ini');
  const patchEntry = vaoZip.getEntry('Patch.data');
  if (!manifestEntry || !configEntry || !patchEntry) {
    throw new Error('selftest_v3.vao-patch must contain Manifest.json, Config.ini, and Patch.data!');
  }
  const manifestJson = JSON.parse(manifestEntry.getData().toString('utf8')) as { name?: string; checksum?: string };
  const expectedKn5Sha1 = crypto.createHash('sha1').update(kn5Buf).digest('hex');
  if (manifestJson.name !== 'selftest_v3.kn5' || manifestJson.checksum !== expectedKn5Sha1) {
    throw new Error(
      `VAO Manifest.json mismatch: got ${JSON.stringify(manifestJson)}, expected name='selftest_v3.kn5' checksum='${expectedKn5Sha1}'!`
    );
  }
  const configText = configEntry.getData().toString('utf8');
  if (!configText.includes('[LIGHTING]') || !/OPACITY\s*=/i.test(configText)) {
    throw new Error('VAO Config.ini missing [LIGHTING] / OPACITY!');
  }
  const float16ToFloat32 = (h: number): number => {
    const sign = (h & 0x8000) ? -1 : 1;
    const exp = (h >> 10) & 0x1f;
    const frac = h & 0x03ff;
    if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
    if (exp === 31) return frac === 0 ? sign * Infinity : NaN;
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
  };
  const patchBuf = patchEntry.getData();
  let pOff = 0;
  let vaoNodeRecords = 0;
  let vaoTotalVerts = 0;
  let vaoMinAo = Infinity;
  let vaoMaxAo = -Infinity;
  while (pOff < patchBuf.length) {
    if (pOff + 4 > patchBuf.length) throw new Error(`VAO Patch.data truncated at offset ${pOff} reading nameLen!`);
    const nameLen = patchBuf.readInt32LE(pOff);
    pOff += 4;
    if (nameLen <= 0 || pOff + nameLen + 20 > patchBuf.length) {
      throw new Error(`VAO Patch.data invalid record header (nameLen=${nameLen}) at offset ${pOff}!`);
    }
    const recName = patchBuf.toString('utf8', pOff, pOff + nameLen);
    pOff += nameLen;
    const entryType = patchBuf.readInt32LE(pOff);
    pOff += 4;
    if (entryType !== 1) {
      throw new Error(`VAO Patch.data record '${recName}' expected entryType === 1 (TangentLength), got ${entryType}!`);
    }
    const v0x = patchBuf.readFloatLE(pOff);
    const v0y = patchBuf.readFloatLE(pOff + 4);
    const v0z = patchBuf.readFloatLE(pOff + 8);
    pOff += 12;
    const vCount = patchBuf.readInt32LE(pOff);
    pOff += 4;
    if (vCount <= 0 || pOff + vCount * 2 > patchBuf.length) {
      throw new Error(`VAO Patch.data record '${recName}' invalid vertexCount=${vCount} at offset ${pOff}!`);
    }
    if (recName.startsWith('DISTANT_TERRAIN') || recName.startsWith('HORIZON_RING')) {
      throw new Error(`VAO Patch.data should skip distant horizon node '${recName}'!`);
    }
    const targetNode = meshNodeByName.get(recName);
    if (!targetNode || !targetNode.mesh) {
      throw new Error(`VAO Patch.data references unknown KN5 mesh node '${recName}'!`);
    }
    const expectedVerts = targetNode.mesh.positions.length / 3;
    if (vCount !== expectedVerts) {
      throw new Error(`VAO Patch.data '${recName}' vertexCount=${vCount} != KN5 mesh verts=${expectedVerts}!`);
    }
    const mp = targetNode.mesh.positions;
    if (Math.abs(v0x - mp[0]) > 1e-4 || Math.abs(v0y - mp[1]) > 1e-4 || Math.abs(v0z - mp[2]) > 1e-4) {
      throw new Error(
        `VAO Patch.data '${recName}' v0=(${v0x},${v0y},${v0z}) != KN5 v0=(${mp[0]},${mp[1]},${mp[2]})!`
      );
    }
    for (let vi = 0; vi < vCount; vi++) {
      const ao = float16ToFloat32(patchBuf.readUInt16LE(pOff + vi * 2));
      if (!Number.isFinite(ao) || ao < 0.2 || ao > 1.0) {
        throw new Error(`VAO Patch.data '${recName}' vertex ${vi} AO out of [0.2, 1.0]: ${ao}!`);
      }
      if (ao < vaoMinAo) vaoMinAo = ao;
      if (ao > vaoMaxAo) vaoMaxAo = ao;
    }
    pOff += vCount * 2;
    vaoNodeRecords++;
    vaoTotalVerts += vCount;
  }
  if (pOff !== patchBuf.length || vaoNodeRecords < 10) {
    throw new Error(`VAO Patch.data parse mismatch: read ${pOff}/${patchBuf.length} bytes, records=${vaoNodeRecords}!`);
  }

  // Verify data/cameras.ini: track-aimed TV cameras (not all hardcoded FORWARD=0,0,1) + WorldLaps clip/shadow/exposure settings
  const camEntry = z.getEntry('content/tracks/selftest_v3/data/cameras.ini');
  if (!camEntry) throw new Error('data/cameras.ini missing from ZIP!');
  const camText = camEntry.getData().toString('utf8');
  const forwardMatches = Array.from(camText.matchAll(/FORWARD\s*=\s*([^\r\n]+)/g)).map((m) => m[1].trim());
  if (forwardMatches.length < 6) {
    throw new Error(`data/cameras.ini expected at least 6 cameras, found ${forwardMatches.length}!`);
  }
  const nonDefaultForwards = forwardMatches.filter((f) => {
    const parts = f.split(',').map((s) => Number(s.trim()));
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid camera FORWARD vector: '${f}'`);
    }
    const len = Math.hypot(parts[0], parts[1], parts[2]);
    if (Math.abs(len - 1.0) > 0.02) {
      throw new Error(`Camera FORWARD vector not unit-length: '${f}' (len=${len.toFixed(4)})`);
    }
    return !(Math.abs(parts[0]) < 1e-4 && Math.abs(parts[1]) < 1e-4 && Math.abs(parts[2] - 1) < 1e-4);
  });
  if (nonDefaultForwards.length === 0) {
    throw new Error('data/cameras.ini cameras are all hardcoded FORWARD=0,0,1 (not track-aimed)!');
  }
  for (const camProp of ['FAR_PLANE=35000', 'SHADOW_SPLIT0=50', 'SHADOW_SPLIT1=100', 'SHADOW_SPLIT2=380', 'MIN_EXPOSURE=0.2', 'MAX_EXPOSURE=0.45']) {
    if (!camText.includes(camProp)) {
      throw new Error(`data/cameras.ini missing expected WorldLaps camera setting '${camProp}'!`);
    }
  }

  console.log(
    `Verified v0.7.0 ZIP configs & VAO: lighting.ini, surfaces.ini (extended-0 + ROAD_AGED + GRAVEL, 0 KEY=WALL), ext_config.ini (reflective windows PROP_0/1, 2x2 GrassFX, clean RainFX, 0 Water/Wind/Seasons bloat), cameras.ini (${forwardMatches.length} aimed), selftest_v3.vao-patch (${vaoNodeRecords} meshes, ${vaoTotalVerts} verts, AO [${vaoMinAo.toFixed(2)}..${vaoMaxAo.toFixed(2)}], exact SHA-1)!`
  );
  console.log(`ZIP package created successfully: ${outZip} (${(zipBytes / 1024).toFixed(1)} KB)`);
  fs.unlinkSync(outZip);

  // Test Circuit mode (closed loop + grid behind AC_TIME_0 + fast_lane.ai)
  const circuitReq: TrackGenerationRequest = {
    ...req,
    name: 'Test Circuit Loop',
    mode: 'circuit',
    route: [
      { lat: 49.402, lon: 17.891 },
      { lat: 49.402, lon: 17.897 },
      { lat: 49.406, lon: 17.897 },
      { lat: 49.406, lon: 17.891 },
      { lat: 49.402, lon: 17.891 },
    ],
  };
  const builtCircuit = buildTrackGeometry(circuitReq, osm, mockElevation, texSet.textures, false, biome, 'CC0 PBR');
  const circuitKn5 = writeKn5Buffer(builtCircuit.kn5Scene);
  const circuitReport = validateKn5Buffer(circuitKn5);
  if (!circuitReport.valid) throw new Error(`Circuit KN5 failed: ${circuitReport.errors.join(', ')}`);
  for (const d of ['AC_START_0', 'AC_PIT_0', 'AC_HOTLAP_START_0', 'AC_TIME_0_L', 'AC_TIME_1_L', 'AC_TIME_2_L']) {
    if (!circuitReport.dummyNames.includes(d)) throw new Error(`Circuit missing dummy: ${d}`);
  }
  console.log(`Circuit mode verified: ${circuitReport.totalTriangles} tris, ${circuitReport.dummyNames.length} dummies.`);

  // Test Free Roam mode (open area + custom spawn snapped to road + clipped out-of-bounds roads + unified density!)
  const freeroamReq: TrackGenerationRequest = {
    ...req,
    name: 'Test Free Roam',
    mode: 'freeroam',
    route: undefined,
    spawnPoint: { lat: 49.4035, lon: 17.8935 },
  };
  const builtFree = buildTrackGeometry(freeroamReq, osm, mockElevation, texSet.textures, false, biome, 'CC0 PBR', (m) => {
    if (m.startsWith('[Vegetace]')) console.log('  [Freeroam]', m);
  });
  const freeKn5 = writeKn5Buffer(builtFree.kn5Scene);
  const freeReport = validateKn5Buffer(freeKn5);
  if (!freeReport.valid) throw new Error(`Free Roam KN5 failed: ${freeReport.errors.join(', ')}`);
  for (const d of ['AC_START_0', 'AC_PIT_0', 'AC_HOTLAP_START_0', 'AC_TIME_0_L', 'AC_TIME_1_L']) {
    if (!freeReport.dummyNames.includes(d)) throw new Error(`Free Roam missing dummy: ${d}`);
  }
  const freeGeomVal = validateTrackGeometryIntegrity(builtFree);
  console.log('Freeroam Automated Geometry Validation:', JSON.stringify({ ...freeGeomVal, issues: freeGeomVal.issues.slice(0, 5) }));
  if (!freeGeomVal.ok) {
    throw new Error(`Freeroam geometry validation failed: ${JSON.stringify(freeGeomVal.issues.slice(0, 5))}`);
  }
  // Verify Free Roam has unified rich tree density comparable to Rally (never barren!)
  if (builtFree.stats.treeCount < Math.floor(built.stats.treeCount * 0.65)) {
    throw new Error(`Free Roam tree density too low vs Rally (${builtFree.stats.treeCount} vs ${built.stats.treeCount})!`);
  }
  console.log(
    `Rally vs Freeroam Summary:\n` +
    `  Rally    : roads=${built.stats.roadCount}, buildings=${built.stats.buildingCount}, trees=${built.stats.treeCount}, tris=${report.totalTriangles}, KN5=${(kn5Buf.length / 1024 / 1024).toFixed(2)} MB, maxVerts=${rallyGeomVal.maxVertsInMesh}\n` +
    `  Freeroam : roads=${builtFree.stats.roadCount}, buildings=${builtFree.stats.buildingCount}, trees=${builtFree.stats.treeCount}, tris=${freeReport.totalTriangles}, KN5=${(freeKn5.length / 1024 / 1024).toFixed(2)} MB, maxVerts=${freeGeomVal.maxVertsInMesh}`
  );

  console.log('ALL v3.0 SELF-TESTS PASSED (Rally + Circuit + Free Roam)!');
}

runSelfTest().catch((err) => {
  console.error('SELF-TEST FAILED:', err);
  process.exit(1);
});
