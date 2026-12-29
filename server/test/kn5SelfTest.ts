import path from 'node:path';
import fs from 'node:fs';
import { TrackGenerationRequest } from '../../shared/types.js';
import { OsmMapData } from '../services/osm.js';
import { ElevationProvider } from '../services/elevation.js';
import { generateTrackTextures } from '../generator/textures.js';
import { buildTerrainMultilayerMask, buildTrackGeometry } from '../generator/geometry.js';
import { validateKn5Buffer, writeKn5Buffer } from '../generator/kn5Writer.js';
import { packageAssettoCorsaZip } from '../generator/acPackager.js';
import { resolveBiomeProfile } from '../generator/biomes.js';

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
        highway: 'track',
        widthMeters: 4.0,
        surface: 'gravel',
        oneway: false,
        isBridge: false,
        hasSidewalk: false,
        points: [
          { lat: 49.403, lon: 17.893 },
          { lat: 49.4025, lon: 17.897 },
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
        footprint: [
          { lat: 49.4042, lon: 17.8945 },
          { lat: 49.4042, lon: 17.8948 },
          { lat: 49.4044, lon: 17.8948 },
          { lat: 49.4044, lon: 17.8945 },
          { lat: 49.4042, lon: 17.8945 },
        ],
      },
    ],
    trees: [
      { lat: 49.402, lon: 17.891, heightMeters: 12 },
      { lat: 49.406, lon: 17.896, heightMeters: 14 },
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
    landuses: [],
    barriers: [
      {
        id: 300,
        kind: 'fence',
        points: [
          { lat: 49.4041, lon: 17.8944 },
          { lat: 49.4041, lon: 17.8949 },
        ],
      },
    ],
    waters: [],
  };

  const mockElevation = {
    sourceLabel: 'ČÚZK DMR 5G (Mock)',
    sampleRaw: (lat: number, lon: number) =>
      420 + Math.sin((lat - 49.40) * 600) * 35 + Math.cos((lon - 17.888) * 450) * 28,
    sampleRelative: (lat: number, lon: number, exag = 1) =>
      (Math.sin((lat - 49.40) * 600) * 35 + Math.cos((lon - 17.888) * 450) * 28) * exag,
    getBaseElevation: () => 420,
  } as unknown as ElevationProvider;

  const biome = resolveBiomeProfile('auto', req.bounds, 420, 40, req.mode);
  const mask = buildTerrainMultilayerMask(req, osm, mockElevation, 128);
  const texSet = generateTrackTextures(null, mask, 128, biome);
  console.log(`Generated ${texSet.textures.size} CC0 PBR DDS textures (${biome.label}).`);

  const built = buildTrackGeometry(req, osm, mockElevation, texSet.textures, false, biome, 'CC0 PBR');
  const kn5Buf = writeKn5Buffer(built.kn5Scene);
  const report = validateKn5Buffer(kn5Buf);

  console.log('KN5 v3.0 Validation Report:', JSON.stringify(report, null, 2));
  if (!report.valid) {
    throw new Error(`KN5 validation failed: ${report.errors.join(', ')}`);
  }

  for (const d of ['AC_START_0', 'AC_PIT_0', 'AC_HOTLAP_START_0', 'AC_AB_START_L', 'AC_AB_FINISH_R', 'AC_TIME_0_L']) {
    if (!report.dummyNames.includes(d)) throw new Error(`Missing required AC dummy: ${d}`);
  }

  // Verify NO roadside barriers/guardrails/posts/chevrons/tufts were generated
  const forbiddenMeshPrefixes = [
    '1WALL_BARRIER',
    '1WALL_GUARDRAIL',
    '1WALL_RETAINING',
    'ROAD_POSTS',
    'TURN_CHEVRONS',
    'VERGE_TUFTS',
    'VERGE_STONES',
    'GARDEN_FENCES',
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

  // Verify ZERO terrain vertices poke above road surface anywhere along the main route!
  const terrainNodes = built.kn5Scene.rootNode.children.filter((n) => n.name.startsWith('1GRASS_TERRAIN') && n.mesh);
  let clippedCount = 0;
  for (const tNode of terrainNodes) {
    const pos = tNode.mesh!.positions;
    const idx = tNode.mesh!.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const ia = idx[t] * 3, ib = idx[t + 1] * 3, ic = idx[t + 2] * 3;
      const cx = (pos[ia] + pos[ib] + pos[ic]) / 3;
      const cz = (pos[ia + 2] + pos[ib + 2] + pos[ic + 2]) / 3;
      const maxTriY = Math.max(pos[ia + 1], pos[ib + 1], pos[ic + 1]);
      for (const sp of built.spine3D) {
        const d = Math.hypot(cx - sp.x, cz - sp.z);
        if (d < built.mainRouteHalfWidth + 1.0 && maxTriY > sp.y + 0.05) {
          clippedCount++;
          break;
        }
      }
    }
  }
  if (clippedCount > 0) {
    throw new Error(`Terrain clipped above road in ${clippedCount} triangles!`);
  }
  console.log('Verified: 0 roadside obstacles & 0 terrain-over-road clipping triangles!');

  const outZip = path.resolve(process.cwd(), 'output', '_selftest_v3.zip');
  const zipBytes = await packageAssettoCorsaZip('selftest_v3', req, built, kn5Buf, null, outZip);
  if (!fs.existsSync(outZip) || zipBytes < 100_000) {
    throw new Error(`ZIP archive creation failed (size=${zipBytes})`);
  }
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

  // Test Free Roam mode (open area + custom spawn snapped to road)
  const freeroamReq: TrackGenerationRequest = {
    ...req,
    name: 'Test Free Roam',
    mode: 'freeroam',
    route: undefined,
    spawnPoint: { lat: 49.4035, lon: 17.8935 },
  };
  const builtFree = buildTrackGeometry(freeroamReq, osm, mockElevation, texSet.textures, false, biome, 'CC0 PBR');
  const freeKn5 = writeKn5Buffer(builtFree.kn5Scene);
  const freeReport = validateKn5Buffer(freeKn5);
  if (!freeReport.valid) throw new Error(`Free Roam KN5 failed: ${freeReport.errors.join(', ')}`);
  for (const d of ['AC_START_0', 'AC_PIT_0', 'AC_HOTLAP_START_0', 'AC_TIME_0_L', 'AC_TIME_1_L']) {
    if (!freeReport.dummyNames.includes(d)) throw new Error(`Free Roam missing dummy: ${d}`);
  }
  console.log(`Free Roam mode verified: ${freeReport.totalTriangles} tris, ${freeReport.dummyNames.length} dummies.`);

  console.log('ALL v3.0 SELF-TESTS PASSED (Rally + Circuit + Free Roam)!');
}

runSelfTest().catch((err) => {
  console.error('SELF-TEST FAILED:', err);
  process.exit(1);
});
