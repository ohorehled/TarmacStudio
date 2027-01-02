import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import archiver from 'archiver';
import { PNG } from 'pngjs';
import { TrackGenerationRequest } from '../../shared/types.js';
import { SatelliteTexture } from '../services/satellite.js';
import { BuiltTrackResult } from './geometry.js';
import { buildFastLaneAiBuffer } from './aiLine.js';

function drawThickLine(
  rgba: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  radius: number,
  color: [number, number, number, number]
): void {
  const dist = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(1, Math.ceil(dist * 1.5));
  const r2 = radius * radius;

  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    const minX = Math.max(0, Math.floor(cx - radius));
    const maxX = Math.min(w - 1, Math.ceil(cx + radius));
    const minY = Math.max(0, Math.floor(cy - radius));
    const maxY = Math.min(h - 1, Math.ceil(cy + radius));

    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const dx = px - cx;
        const dy = py - cy;
        if (dx * dx + dy * dy <= r2) {
          const idx = (py * w + px) * 4;
          const alpha = color[3] / 255;
          if (alpha >= 0.99 || rgba[idx + 3] === 0) {
            rgba[idx] = color[0];
            rgba[idx + 1] = color[1];
            rgba[idx + 2] = color[2];
            rgba[idx + 3] = Math.max(rgba[idx + 3], color[3]);
          } else {
            rgba[idx] = Math.round(rgba[idx] * (1 - alpha) + color[0] * alpha);
            rgba[idx + 1] = Math.round(rgba[idx + 1] * (1 - alpha) + color[1] * alpha);
            rgba[idx + 2] = Math.round(rgba[idx + 2] * (1 - alpha) + color[2] * alpha);
            rgba[idx + 3] = 255;
          }
        }
      }
    }
  }
}

function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba);
  return PNG.sync.write(png);
}

function buildMapAndOutlinePngs(built: BuiltTrackResult): {
  mapPng: Buffer;
  outlinePng: Buffer;
  mapIni: string;
} {
  const b = built.boundsMeters;
  const margin = 35;
  const worldW = Math.max(100, b.maxX - b.minX + margin * 2);
  const worldH = Math.max(100, b.maxZ - b.minZ + margin * 2);
  const maxDim = 1024;
  const scaleFactor = Math.max(worldW, worldH) / maxDim;
  const imgW = Math.max(128, Math.round(worldW / scaleFactor));
  const imgH = Math.max(128, Math.round(worldH / scaleFactor));
  const xOffset = -(b.minX - margin);
  const zOffset = -(b.minZ - margin);

  const mapRgba = new Uint8Array(imgW * imgH * 4);
  const outlineRgba = new Uint8Array(imgW * imgH * 4);

  const toPx = (x: number, z: number): [number, number] => [
    (x + xOffset) / scaleFactor,
    (z + zOffset) / scaleFactor,
  ];

  // Draw secondary roads first
  for (const r of built.roads2D) {
    if (r.isMainRoute) continue;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, y0] = toPx(r.points[i].x, r.points[i].z);
      const [x1, y1] = toPx(r.points[i + 1].x, r.points[i + 1].z);
      drawThickLine(mapRgba, imgW, imgH, x0, y0, x1, y1, 2.2, [195, 200, 210, 220]);
      drawThickLine(outlineRgba, imgW, imgH, x0, y0, x1, y1, 2.0, [215, 220, 225, 175]);
    }
  }

  // Draw main route bright & bold on top
  for (const r of built.roads2D) {
    if (!r.isMainRoute) continue;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, y0] = toPx(r.points[i].x, r.points[i].z);
      const [x1, y1] = toPx(r.points[i + 1].x, r.points[i + 1].z);
      drawThickLine(mapRgba, imgW, imgH, x0, y0, x1, y1, 4.0, [255, 255, 255, 255]);
      drawThickLine(outlineRgba, imgW, imgH, x0, y0, x1, y1, 4.2, [255, 255, 255, 255]);
    }
  }

  const mapIni = [
    '[PARAMETERS]',
    `WIDTH=${imgW}`,
    `HEIGHT=${imgH}`,
    'MARGIN=20',
    `SCALE_FACTOR=${scaleFactor.toFixed(4)}`,
    'MAX_SIZE=1600',
    `X_OFFSET=${xOffset.toFixed(2)}`,
    `Z_OFFSET=${zOffset.toFixed(2)}`,
    'DRAWING_SIZE=10',
    '',
  ].join('\r\n');

  return {
    mapPng: encodePng(mapRgba, imgW, imgH),
    outlinePng: encodePng(outlineRgba, imgW, imgH),
    mapIni,
  };
}

function buildPreviewPng(built: BuiltTrackResult, satellite: SatelliteTexture | null): Buffer {
  const w = 800;
  const h = 450;
  const rgba = new Uint8Array(w * h * 4);

  // Fill background with satellite image or deep slate gradient
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      if (satellite) {
        const sx = Math.min(satellite.width - 1, Math.floor((x / w) * satellite.width));
        const sy = Math.min(satellite.height - 1, Math.floor((y / h) * satellite.height));
        const sIdx = (sy * satellite.width + sx) * 4;
        // Subtle dark vignette for AC UI readability
        const dx = (x / w - 0.5) * 2;
        const dy = (y / h - 0.5) * 2;
        const vig = Math.max(0.45, 1 - (dx * dx + dy * dy) * 0.35);
        rgba[idx] = Math.round(satellite.rgba[sIdx] * vig);
        rgba[idx + 1] = Math.round(satellite.rgba[sIdx + 1] * vig);
        rgba[idx + 2] = Math.round(satellite.rgba[sIdx + 2] * vig);
        rgba[idx + 3] = 255;
      } else {
        const g = y / h;
        rgba[idx] = Math.round(24 + g * 18);
        rgba[idx + 1] = Math.round(32 + g * 24);
        rgba[idx + 2] = Math.round(26 + g * 18);
        rgba[idx + 3] = 255;
      }
    }
  }

  // Overlay road network + bright red/orange race line
  const b = built.boundsMeters;
  const padX = 48;
  const padY = 36;
  const spanX = Math.max(1, b.maxX - b.minX);
  const spanZ = Math.max(1, b.maxZ - b.minZ);
  const scale = Math.min((w - padX * 2) / spanX, (h - padY * 2) / spanZ);
  const ox = (w - spanX * scale) * 0.5;
  const oy = (h - spanZ * scale) * 0.5;

  const toPx = (x: number, z: number): [number, number] => [
    ox + (x - b.minX) * scale,
    oy + (z - b.minZ) * scale,
  ];

  for (const r of built.roads2D) {
    if (r.isMainRoute) continue;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, y0] = toPx(r.points[i].x, r.points[i].z);
      const [x1, y1] = toPx(r.points[i + 1].x, r.points[i + 1].z);
      drawThickLine(rgba, w, h, x0, y0, x1, y1, 1.5, [220, 228, 235, 165]);
    }
  }

  for (const r of built.roads2D) {
    if (!r.isMainRoute) continue;
    for (let i = 0; i < r.points.length - 1; i++) {
      const [x0, y0] = toPx(r.points[i].x, r.points[i].z);
      const [x1, y1] = toPx(r.points[i + 1].x, r.points[i + 1].z);
      drawThickLine(rgba, w, h, x0, y0, x1, y1, 4.5, [20, 20, 24, 210]);
      drawThickLine(rgba, w, h, x0, y0, x1, y1, 2.8, [249, 115, 22, 255]);
    }
  }

  return encodePng(rgba, w, h);
}

function buildSurfacesIni(): string {
  // CRITICAL AC INVARIANT: Never define KEY=WALL here!
  // Defining a surface with KEY for walls overrides AC's hardcoded solid collision on 1WALL_* meshes.
  return [
    '[SURFACE_0]',
    'KEY=ROAD',
    'FRICTION=0.98',
    'DAMPING=0',
    'WAV=',
    'WAV_PITCH=extended-0',
    'FF_EFFECT=NULL',
    'DIRT_ADDITIVE=0',
    'IS_VALID_TRACK=1',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0',
    'SIN_LENGTH=0',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0',
    'VIBRATION_LENGTH=0',
    '',
    '[SURFACE_1]',
    'KEY=ROAD_AGED',
    'FRICTION=0.95',
    'DAMPING=0',
    'WAV=',
    'WAV_PITCH=extended-0',
    'FF_EFFECT=NULL',
    'DIRT_ADDITIVE=0.02',
    'IS_VALID_TRACK=1',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0.0010',
    'SIN_LENGTH=1.2',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0.025',
    'VIBRATION_LENGTH=0.45',
    '',
    '[SURFACE_2]',
    'KEY=KERB',
    'FRICTION=0.92',
    'DAMPING=0',
    'WAV=kerb.wav',
    'WAV_PITCH=1.0',
    'FF_EFFECT=1',
    'DIRT_ADDITIVE=0',
    'IS_VALID_TRACK=1',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0',
    'SIN_LENGTH=0',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0.35',
    'VIBRATION_LENGTH=0.8',
    '',
    '[SURFACE_3]',
    'KEY=GRAVEL',
    'FRICTION=0.72',
    'DAMPING=0.05',
    'WAV=sand.wav',
    'WAV_PITCH=0.95',
    'FF_EFFECT=1',
    'DIRT_ADDITIVE=0.8',
    'IS_VALID_TRACK=1',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0.012',
    'SIN_LENGTH=0.8',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0.22',
    'VIBRATION_LENGTH=0.55',
    '_EXT_SURFACE_TYPE=GRAVEL',
    '',
    '[SURFACE_4]',
    'KEY=DIRT',
    'FRICTION=0.76',
    'DAMPING=0.01',
    'WAV=sand.wav',
    'WAV_PITCH=0',
    'FF_EFFECT=NULL',
    'DIRT_ADDITIVE=0.8',
    'IS_VALID_TRACK=0',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0.015',
    'SIN_LENGTH=0.8',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0.20',
    'VIBRATION_LENGTH=0.50',
    '_EXT_SURFACE_TYPE=GRAVEL',
    '',
    '[SURFACE_5]',
    'KEY=GRASS',
    'FRICTION=0.60',
    'DAMPING=0.08',
    'WAV=grass.wav',
    'WAV_PITCH=0.9',
    'FF_EFFECT=NULL',
    'DIRT_ADDITIVE=1.0',
    'IS_VALID_TRACK=0',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0.025',
    'SIN_LENGTH=1.0',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0.20',
    'VIBRATION_LENGTH=0.6',
    '',
    '[SURFACE_6]',
    'KEY=WATER',
    'FRICTION=0.25',
    'DAMPING=1.0',
    'WAV=',
    'WAV_PITCH=0',
    'FF_EFFECT=NULL',
    'DIRT_ADDITIVE=0',
    'IS_VALID_TRACK=0',
    'BLACK_FLAG_TIME=0',
    'SIN_HEIGHT=0',
    'SIN_LENGTH=0',
    'IS_PITLANE=0',
    'VIBRATION_GAIN=0',
    'VIBRATION_LENGTH=0',
    '',
  ].join('\r\n');
}

function buildLightingIni(): string {
  // Standard AC sun angles aligned with +X=East, -Z=North local projection for accurate Pure/Sol geography
  return [
    '[LIGHTING]',
    'SUN_PITCH_ANGLE=45',
    'SUN_HEADING_ANGLE=0',
    'TIME_MULT=1.0',
    'CLOUD_SPEED=0.2',
    '',
  ].join('\r\n');
}

function buildCamerasIni(built: BuiltTrackResult): string {
  type Pt3 = { x: number; y: number; z: number };

  let pts: Pt3[];
  if (built.spine3D.length >= 2) {
    pts = built.spine3D;
  } else if (built.routePath.length >= 2) {
    pts = built.routePath.map((p) => ({ x: p[0], y: p[1], z: p[2] }));
  } else {
    const b = built.boundsMeters;
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    const cy = (b.minY + b.maxY) * 0.5;
    const span = Math.max(60, Math.min(300, Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ) * 0.4));
    pts = [
      { x: cx - span * 0.5, y: cy, z: cz },
      { x: cx + span * 0.5, y: cy, z: cz },
    ];
  }

  // Precompute cumulative arc-length along the route
  const cumDist: number[] = [0];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y, pts[i].z - pts[i - 1].z);
    cumDist.push(cumDist[i - 1] + d);
  }
  const totalLen = Math.max(1, cumDist[cumDist.length - 1]);

  // Emit one track-aimed TV camera roughly every 200-250 m (clamped to [6, 36])
  const camCount = Math.min(36, Math.max(6, Math.round(totalLen / 225)));

  const sampleAtDist = (distRaw: number): { x: number; y: number; z: number; tx: number; tz: number } => {
    const d = Math.max(0, Math.min(totalLen, distRaw));
    let lo = 0;
    let hi = cumDist.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (cumDist[mid] <= d) lo = mid;
      else hi = mid;
    }
    const segLen = Math.max(1e-6, cumDist[hi] - cumDist[lo]);
    const t = Math.max(0, Math.min(1, (d - cumDist[lo]) / segLen));
    const a = pts[lo];
    const b = pts[hi];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const hLen = Math.hypot(dx, dz);
    return {
      x: a.x + dx * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + dz * t,
      tx: hLen > 1e-5 ? dx / hLen : 0,
      tz: hLen > 1e-5 ? dz / hLen : 1,
    };
  };

  const segSpan = totalLen / camCount;
  const latDist = Math.max(10.5, (built.mainRouteHalfWidth || 3.5) + 7.5);
  const lines = [
    '[HEADER]',
    'VERSION=3',
    `CAMERA_COUNT=${camCount}`,
    'SET_NAME=TV1',
    '',
  ];

  for (let i = 0; i < camCount; i++) {
    const inPt = i / camCount;
    const outPt = (i + 1) / camCount;
    const midDist = ((i + 0.5) / camCount) * totalLen;
    const target = sampleAtDist(midDist);

    // Choose outside of curves for clear apex sightlines, alternating sides on straights
    const lookSpan = Math.min(25, Math.max(8, segSpan * 0.2));
    const sPrev = sampleAtDist(Math.max(0, midDist - lookSpan));
    const sNext = sampleAtDist(Math.min(totalLen, midDist + lookSpan));
    const turn = sPrev.tx * sNext.tz - sPrev.tz * sNext.tx;
    const side = Math.abs(turn) > 0.06 ? (turn < 0 ? 1 : -1) : i % 2 === 0 ? 1 : -1;

    // Position camera slightly down-route and laterally offset so it aims across the track apex/midpoint
    const lead = Math.min(28, segSpan * 0.22);
    const camAnchor = sampleAtDist(Math.min(totalLen, midDist + lead));
    const rx = -camAnchor.tz;
    const rz = camAnchor.tx;
    const camX = camAnchor.x + rx * side * latDist;
    const camZ = camAnchor.z + rz * side * latDist;
    const sampledGround =
      typeof built.sampleCarvedTerrainY === 'function' ? built.sampleCarvedTerrainY(camX, camZ) : camAnchor.y;
    const groundY = Number.isFinite(sampledGround) ? sampledGround : camAnchor.y;
    const camY = Math.max(camAnchor.y + 5.2, target.y + 4.8, groundY + 3.8);

    // Compute exact orthonormal FORWARD & UP vectors aimed at track apex/midpoint at car height
    const aimDx = target.x - camX;
    const aimDy = target.y + 1.2 - camY;
    const aimDz = target.z - camZ;
    const aimLen = Math.hypot(aimDx, aimDy, aimDz) || 1;
    const fx = aimDx / aimLen;
    const fy = aimDy / aimLen;
    const fz = aimDz / aimLen;

    // Gram-Schmidt orthogonalized world-up (0, 1, 0) perpendicular to FORWARD
    let ux = -fx * fy;
    let uy = 1 - fy * fy;
    let uz = -fz * fy;
    const uLen = Math.hypot(ux, uy, uz);
    if (uLen > 1e-4) {
      ux /= uLen;
      uy /= uLen;
      uz /= uLen;
    } else {
      ux = 0;
      uy = 1;
      uz = 0;
    }

    lines.push(
      `[CAMERA_${i}]`,
      `NAME=TV_CAM_${String(i).padStart(2, '0')}`,
      `POSITION=${camX.toFixed(3)},${camY.toFixed(3)},${camZ.toFixed(3)}`,
      `FORWARD=${fx.toFixed(5)},${fy.toFixed(5)},${fz.toFixed(5)}`,
      `UP=${ux.toFixed(5)},${uy.toFixed(5)},${uz.toFixed(5)}`,
      'MIN_FOV=8',
      'MAX_FOV=42',
      `IN_POINT=${i === 0 ? '0' : inPt.toFixed(5)}`,
      `OUT_POINT=${i === camCount - 1 ? '1' : outPt.toFixed(5)}`,
      'SHADOW_SPLIT0=50',
      'SHADOW_SPLIT1=100',
      'SHADOW_SPLIT2=380',
      'NEAR_PLANE=1',
      'FAR_PLANE=35000',
      'MIN_EXPOSURE=0.2',
      'MAX_EXPOSURE=0.45',
      'DOF_FACTOR=1',
      'DOF_RANGE=250',
      'DOF_FOCUS=20',
      'DOF_MANUAL=0',
      'SPLINE=',
      'SPLINE_ROTATION=0',
      'FOV_GAMMA=0.5',
      'SPLINE_ANIMATION_LENGTH=10',
      'IS_FIXED=0',
      ''
    );
  }
  return lines.join('\r\n');
}

function buildCspExtConfig(req: TrackGenerationRequest, built: BuiltTrackResult): string {
  const lat = ((req.bounds.south + req.bounds.north) * 0.5).toFixed(4);
  const lon = ((req.bounds.west + req.bounds.east) * 0.5).toFixed(4);
  const b = built.biome;

  // Realistic biome-calibrated GrassFX blade height (2.4-2.8 for Central European / rural stages) & tidiness (0.28-0.35)
  const grassShapeSize = Math.min(2.8, Math.max(b.id === 'urban' ? 2.0 : 2.4, b.grassShapeSize));
  const grassShapeTidyByBiome: Record<typeof b.id, number> = {
    central_europe: 0.30,
    alpine: 0.28,
    japan_touge: 0.30,
    mediterranean: 0.32,
    urban: 0.35,
  };
  const grassShapeTidy = grassShapeTidyByBiome[b.id] ?? 0.30;

  const lines = [
    '; WorldLaps-calibrated Custom Shaders Patch configuration generated by TarmacStudio (v0.6.0)',
    '[INCLUDE: common/conditions.ini, common/materials_track.ini]',
    '',
    '[LIGHTING]',
    'LIT_MULT=1',
    'SPECULAR_MULT=1',
    'CAR_LIGHTS_LIT_MULT=1.15',
    'BOUNCED_LIGHT_MULT=1',
    '',
    '[BASIC]',
    `LATITUDE=${lat}`,
    `LONGITUDE=${lon}`,
    'SUPPORTS_WIND=1',
    '',
    '[TRACK_ADJUSTMENTS]',
    'DOUBLESIDED_SHADOWS = 1',
    '',
    '[WIND]',
    'DYNAMIC_FLAGS = AUTO',
    '',
    '; Live animated rippling & sky-reflecting CSP creek/pond water',
    '[Material_Water]',
    'Materials = water',
    'Type = POND',
    'UseRecommendedTextures = 1',
    '',
    '; WorldLaps-calibrated GrassFX growing flush right up to ragged asphalt edges (strictly off asphalt, buildings & water)',
    '[GRASS_FX]',
    'GRASS_MATERIALS=terrain_main',
    'OCCLUDING_MATERIALS=asphalt, asphalt_aged, markings, bridge_concrete, water, bldg_plinth, facade_0, facade_1, facade_2, facade_3, facade_4, facade_5',
    'OCCLUDING_MESHES=1ROAD_*, ROAD_MARKINGS*, 1WALL_*, BRIDGE_DECK*, WATER_SURFACE*',
    'MASK_BLUR=0.85',
    'MASK_MAIN_THRESHOLD=0.03',
    'MASK_RED_THRESHOLD=0.05',
    `TEXTURE_BRIGHTNESS=${b.grassBrightness.toFixed(2)}`,
    'MASK_MIN_LUMINANCE=0.012',
    'MASK_MAX_LUMINANCE=0.68',
    'COLOR_SHIFT_MATERIALS=terrain_main',
    `SHAPE_SIZE=${grassShapeSize.toFixed(1)}`,
    `SHAPE_TIDY=${grassShapeTidy.toFixed(2)}`,
    'SHAPE_CUT=0',
    'SHAPE_WIDTH=0.95',
    'TEXTURE=grass_fx/highlands.dds',
    'TEXTURE_GRID=8, 3',
    'TEXTURE_BASE_CHANCE=1',
    'TEXTURE_GROUP_0_CHANCE=0.20',
    '',
    '[GRASS_FX_TEXTURE_GROUP_0]',
    'PIECE_0=1, 1',
    'PIECE_1=2, 1',
    'PIECE_2=3, 1',
    'PIECE_3=4, 1',
    'PIECE_4=5, 1',
    'PIECE_5=6, 1',
    '',
    '[RAIN_FX]',
    'PUDDLES_MATERIALS=asphalt, asphalt_aged',
    'PUDDLES_AMOUNT=0.65',
    'SOAKING_MATERIALS=asphalt, asphalt_aged, asphalt_edge, bridge_concrete, bldg_plinth, bldg_chimney, bldg_trim, bldg_door, facade_0, facade_1, facade_2, facade_3, facade_4, facade_5, roof_tile, roof_slate',
    'ROUGH_MATERIALS=terrain_main',
    'SMOOTH_MATERIALS=water, bldg_window_glass, bldg_window_glass_dark, bldg_metal, gantry',
    'LINES_MATERIALS=markings',
    '',
    '; WorldLaps-calibrated ksTree foliage & asphalt lighting (natural soft volume, never black or neon!)',
    '[MATERIAL_ADJUSTMENT_FOLIAGE]',
    'MATERIALS=nt_leaves_decid, nt_leaves_decid_dark, nt_leaves_pine, nt_leaves_bush',
    'KEY_0=ksAmbient',
    'VALUE_0=0.34',
    'KEY_1=ksDiffuse',
    'VALUE_1=0.16',
    '',
    '[MATERIAL_ADJUSTMENT_ASPHALT]',
    'MATERIALS=asphalt, asphalt_aged',
    'KEY_0=ksSpecular',
    'VALUE_0=0',
    'KEY_1=ksSpecularEXP',
    'VALUE_1=8',
    '',
    '; Seasonal material adjustments for Pure / Sol Autumn & Winter presets',
    '[MATERIAL_ADJUSTMENT_SEASON_AUTUMN_FOLIAGE]',
    'ACTIVE=1',
    'DESCRIPTION=Autumn deciduous foliage and undergrowth coloration',
    'MATERIALS=nt_leaves_decid, nt_leaves_decid_dark, nt_leaves_bush',
    'KEY_0=seasonAutumn',
    'VALUE_0=0.85',
    'OFF_VALUE_0=ORIGINAL',
    'CONDITION=SEASON_AUTUMN',
    '',
    '[MATERIAL_ADJUSTMENT_SEASON_AUTUMN_TERRAIN]',
    'ACTIVE=1',
    'DESCRIPTION=Autumn terrain and conifer seasonal hue shift',
    'MATERIALS=terrain_main, nt_leaves_pine',
    'KEY_0=seasonAutumn',
    'VALUE_0=0.40',
    'OFF_VALUE_0=ORIGINAL',
    'CONDITION=SEASON_AUTUMN',
    '',
    '[MATERIAL_ADJUSTMENT_SEASON_WINTER_NATURE]',
    'ACTIVE=1',
    'DESCRIPTION=Winter snow and frost on terrain and foliage',
    'MATERIALS=terrain_main, nt_leaves_decid, nt_leaves_decid_dark, nt_leaves_bush, nt_leaves_pine',
    'KEY_0=seasonWinter',
    'VALUE_0=0.95',
    'OFF_VALUE_0=ORIGINAL',
    'CONDITION=SEASON_WINTER',
    '',
    '[MATERIAL_ADJUSTMENT_SEASON_WINTER_ROOFS]',
    'ACTIVE=1',
    'DESCRIPTION=Winter snow accumulation on village roofs',
    'MATERIALS=roof_tile, roof_slate',
    'KEY_0=seasonWinter',
    'VALUE_0=0.85',
    'OFF_VALUE_0=ORIGINAL',
    'CONDITION=SEASON_WINTER',
    '',
    '; Daytime reflective window glass (Fresnel sky reflections on both lit and dark panes)',
    '[SHADER_REPLACEMENT_WINDOWS]',
    'MATERIALS=bldg_window_glass, bldg_window_glass_dark',
    'SHADER=ksPerPixelReflection',
    'PROP_0=fresnelC, 0.06',
    'PROP_1=fresnelMaxLevel, 0.80',
    'PROP_2=fresnelEXP, 3.5',
    'PROP_3=ksAmbient, 0.25',
    'PROP_4=ksDiffuse, 0.20',
    'PROP_5=ksSpecular, 0.65',
    'PROP_6=ksSpecularEXP, 80',
    '',
    '; Warm lit village & city windows at night (~45% lit panes glow warmly; bldg_window_glass_dark stays dark reflective glass)',
    '[MATERIAL_ADJUSTMENT_WINDOWS_NIGHT]',
    'MATERIALS=bldg_window_glass',
    'KEY_0=ksEmissive',
    'VALUE_0=0.45, 0.36, 0.22',
    'OFF_VALUE_0=0, 0, 0',
    'CONDITION=NIGHT_SMOOTH',
    '',
  ];

  // Restrict night streetlamp spotlights exclusively to village/settlement areas (zero floating forest spotlights!)
  const villageLights = built.villageLightPositions ?? [];

  villageLights.slice(0, 80).forEach((pos, idx) => {
    lines.push(
      `[LIGHT_${idx}]`,
      'DESCRIPTION=streetlamp',
      `POSITION=${pos.x.toFixed(2)}, ${pos.y.toFixed(2)}, ${pos.z.toFixed(2)}`,
      'COLOR=255, 214, 170, 0.05',
      'RANGE=22',
      'RANGE_GRADIENT_OFFSET=0.2',
      'SPOT=150',
      'SPOT_SHARPNESS=0.5',
      'DIRECTION=0, -1, 0',
      'FADE_AT=600',
      'FADE_SMOOTH=200',
      'CONDITION=NIGHT_SMOOTH',
      ''
    );
  });

  return lines.join('\r\n');
}

export async function packageAssettoCorsaZip(
  slug: string,
  req: TrackGenerationRequest,
  built: BuiltTrackResult,
  kn5Buffer: Buffer,
  satellite: SatelliteTexture | null,
  outputZipPath: string
): Promise<number> {
  await fsp.mkdir(path.dirname(outputZipPath), { recursive: true });

  const { mapPng, outlinePng, mapIni } = buildMapAndOutlinePngs(built);
  const previewPng = buildPreviewPng(built, satellite);

  const centerLat = ((req.bounds.south + req.bounds.north) * 0.5).toFixed(5);
  const centerLon = ((req.bounds.west + req.bounds.east) * 0.5).toFixed(5);

  const modeTag =
    req.mode === 'rally' ? 'rally' : req.mode === 'circuit' ? 'circuit' : 'free-roam';
  const runType =
    req.mode === 'rally' ? 'point-to-point' : req.mode === 'circuit' ? 'clockwise' : 'free-roam';

  const uiTrackJson = JSON.stringify(
    {
      name: req.name,
      description: `Real-world ${modeTag} track generated from OpenStreetMap & LiDAR/DEM data using TarmacStudio.`,
      tags: ['real-world', modeTag, 'osm', 'tarmacstudio'],
      geotags: [centerLat, centerLon],
      country: req.options.country || 'Real World',
      city: req.options.city || req.name,
      length: String(built.stats.routeLengthMeters || built.stats.roadLengthMeters),
      width: `${Math.round(7.5 * (req.options.roadWidthScale || 1))}m`,
      pitboxes: String(req.options.pitBoxes || 8),
      run: runType,
      author: 'TarmacStudio',
      version: '1.0',
    },
    null,
    2
  );

  const modelsIni = [
    '[MODEL_0]',
    `FILE=${slug}.kn5`,
    'POSITION=0,0,0',
    'ROTATION=0,0,0',
    '',
  ].join('\r\n');

  const crewIni = [
    '[HEADER]',
    'VERSION=1',
    '[CREW]',
    'SIDE=LEFT',
    '',
  ].join('\r\n');

  const readmeTxt = [
    `=== ${req.name} (Assetto Corsa Track Mod) ===`,
    `Generated by TarmacStudio`,
    `Mode: ${req.mode}`,
    `Coordinates: ${centerLat}, ${centerLon}`,
    `Area: ${built.stats.areaKm2} km2 | Roads: ${built.stats.roadCount} | Length: ${built.stats.routeLengthMeters} m`,
    '',
    'INSTALACE / INSTALLATION:',
    '1. Přetáhněte tento .zip soubor přímo do okna Assetto Corsa Content Manageru (Drag & Drop)',
    '   a klikněte na Install.',
    '2. Nebo rozbalte složku "content" přímo do vaší instalační složky Assetto Corsa',
    '   (obvykle C:\\Program Files (x86)\\Steam\\steamapps\\common\\assettocorsa\\).',
    '3. Doporučeno: Practice / Track Day / Hotlap mód (u Free Roam vypněte penalizace mimo trať).',
    '',
  ].join('\r\n');

  const baseDir = `content/tracks/${slug}`;

  return new Promise<number>((resolve, reject) => {
    const outStream = fs.createWriteStream(outputZipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });

    outStream.on('close', () => resolve(archive.pointer()));
    outStream.on('error', reject);
    archive.on('error', reject);

    archive.pipe(outStream);

    archive.append(kn5Buffer, { name: `${baseDir}/${slug}.kn5` });
    archive.append(modelsIni, { name: `${baseDir}/models.ini` });
    archive.append(mapPng, { name: `${baseDir}/map.png` });
    archive.append(buildSurfacesIni(), { name: `${baseDir}/data/surfaces.ini` });
    archive.append(buildLightingIni(), { name: `${baseDir}/data/lighting.ini` });
    archive.append(mapIni, { name: `${baseDir}/data/map.ini` });
    archive.append(buildCamerasIni(built), { name: `${baseDir}/data/cameras.ini` });
    archive.append(crewIni, { name: `${baseDir}/data/crew.ini` });
    archive.append(uiTrackJson, { name: `${baseDir}/ui/ui_track.json` });
    archive.append(outlinePng, { name: `${baseDir}/ui/outline.png` });
    archive.append(previewPng, { name: `${baseDir}/ui/preview.png` });
    archive.append(readmeTxt, { name: `${baseDir}/README.txt` });

    if (built.spine3D.length >= 4 && req.mode !== 'freeroam') {
      const fastLane = buildFastLaneAiBuffer(
        built.spine3D,
        built.mainRouteHalfWidth,
        req.mode === 'circuit'
      );
      if (fastLane.length > 0) {
        archive.append(fastLane, { name: `${baseDir}/ai/fast_lane.ai` });
      }
    }

    if (req.options.includeCspConfig) {
      archive.append(buildCspExtConfig(req, built), { name: `${baseDir}/extension/ext_config.ini` });
    }

    archive.finalize();
  });
}
