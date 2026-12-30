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
  return `[SURFACE_0]
KEY=ROAD
FRICTION=0.98
DAMPING=0
WAV=
WAV_PITCH=0
FF_EFFECT=NULL
DIRT_ADDITIVE=0
IS_VALID_TRACK=1
BLACK_FLAG_TIME=0
SIN_HEIGHT=0
SIN_LENGTH=0
IS_PITLANE=0
VIBRATION_GAIN=0
VIBRATION_LENGTH=0

[SURFACE_1]
KEY=KERB
FRICTION=0.92
DAMPING=0
WAV=kerb.wav
WAV_PITCH=1.0
FF_EFFECT=1
DIRT_ADDITIVE=0
IS_VALID_TRACK=1
BLACK_FLAG_TIME=0
SIN_HEIGHT=0
SIN_LENGTH=0
IS_PITLANE=0
VIBRATION_GAIN=0.35
VIBRATION_LENGTH=0.8

[SURFACE_2]
KEY=GRAVEL
FRICTION=0.72
DAMPING=0.05
WAV=sand.wav
WAV_PITCH=0.95
FF_EFFECT=1
DIRT_ADDITIVE=0.8
IS_VALID_TRACK=1
BLACK_FLAG_TIME=0
SIN_HEIGHT=0.012
SIN_LENGTH=0.8
IS_PITLANE=0
VIBRATION_GAIN=0.22
VIBRATION_LENGTH=0.55

[SURFACE_3]
KEY=GRASS
FRICTION=0.60
DAMPING=0.08
WAV=grass.wav
WAV_PITCH=0.9
FF_EFFECT=NULL
DIRT_ADDITIVE=1.0
IS_VALID_TRACK=0
BLACK_FLAG_TIME=0
SIN_HEIGHT=0.025
SIN_LENGTH=1.0
IS_PITLANE=0
VIBRATION_GAIN=0.20
VIBRATION_LENGTH=0.6

[SURFACE_4]
KEY=WATER
FRICTION=0.25
DAMPING=1.0
WAV=
WAV_PITCH=0
FF_EFFECT=NULL
DIRT_ADDITIVE=0
IS_VALID_TRACK=0
BLACK_FLAG_TIME=0
SIN_HEIGHT=0
SIN_LENGTH=0
IS_PITLANE=0
VIBRATION_GAIN=0
VIBRATION_LENGTH=0
`;
}

function buildLightingIni(): string {
  return `[LIGHTING]
SUN_ANGLE=36.0
TIME_MULT=1.0
CLOUD_SPEED=0.2
SUN_PITCH_ANGLE=44.0
`;
}

function buildCamerasIni(built: BuiltTrackResult): string {
  const pathPts = built.routePath;
  const camCount = Math.min(8, Math.max(1, Math.floor(pathPts.length / 20)));
  const lines = [
    '[HEADER]',
    'VERSION=3',
    `CAMERA_COUNT=${camCount}`,
    'SET_NAME=TV1',
    '',
  ];

  for (let i = 0; i < camCount; i++) {
    const idx = Math.min(pathPts.length - 1, Math.floor((i / camCount) * pathPts.length));
    const p = pathPts[idx] ?? [0, 2, 0];
    const inPt = i / camCount;
    const outPt = (i + 1) / camCount;
    lines.push(
      `[CAMERA_${i}]`,
      `NAME=TV_CAM_${i}`,
      `POSITION=${(p[0] + 12).toFixed(2)},${(p[1] + 4.5).toFixed(2)},${(p[2] + 12).toFixed(2)}`,
      'FORWARD=0,0,1',
      'UP=0,1,0',
      'MIN_FOV=18',
      'MAX_FOV=55',
      `IN_POINT=${inPt.toFixed(3)}`,
      `OUT_POINT=${outPt.toFixed(3)}`,
      'SHADOW_SPLIT0=1.8',
      'SHADOW_SPLIT1=20',
      'SHADOW_SPLIT2=180',
      'NEAR_PLANE=0.1',
      'FAR_PLANE=2500',
      'MIN_EXPOSURE=0',
      'MAX_EXPOSURE=10000',
      'DOF_FACTOR=10',
      'DOF_RANGE=10000',
      'DOF_FOCUS=0',
      'DOF_MANUAL=0',
      'SPLINE=',
      'SPLINE_ROTATION=0',
      'FOV_GAMMA=1',
      'SPLINE_ANIMATION_LENGTH=15',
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

  const lines = [
    '; WorldLaps-calibrated Custom Shaders Patch configuration generated by TrackForge AC v3.0',
    '[INCLUDE: common/conditions.ini]',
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
    '; WorldLaps-calibrated GrassFX strictly occluded off all roads, shoulders, bridges, water, and buildings',
    '[GRASS_FX]',
    'GRASS_MATERIALS=terrain_main',
    'OCCLUDING_MATERIALS=asphalt, asphalt_aged, asphalt_edge, markings, kerb, shoulder, bridge_concrete, water, ground_0, ground_1, ground_2, ground_3, ground_4, facade_0, facade_1, facade_2, facade_3, facade_4',
    'OCCLUDING_MESHES=1ROAD_*, 1GRAVEL_*, 1KERB_*, ROAD_EDGE_DECAL*, ROAD_MARKINGS*, 1WALL_*, BRIDGE_DECK*, WATER_SURFACE*',
    'MASK_BLUR=0.25',
    'MASK_MAIN_THRESHOLD=-1',
    'MASK_RED_THRESHOLD=0',
    `TEXTURE_BRIGHTNESS=${b.grassBrightness.toFixed(2)}`,
    'MASK_MIN_LUMINANCE=0.004',
    'MASK_MAX_LUMINANCE=0.68',
    `SHAPE_SIZE=${Math.min(1.8, b.grassShapeSize).toFixed(1)}`,
    'SHAPE_TIDY=0.42',
    'SHAPE_CUT=0',
    'SHAPE_WIDTH=0.90',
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
    'PUDDLES_AMOUNT=0.6',
    'SOAKING_MATERIALS=kerb, retaining, bridge_concrete, ground_0, ground_1, ground_2, ground_3, ground_4, facade_0, facade_1, facade_2, facade_3, facade_4',
    'ROUGH_MATERIALS=terrain_main, shoulder, verge_stone, verge_tuft',
    'SMOOTH_MATERIALS=water, guardrail, fence, gantry, road_post, turn_chevron',
    'LINES_MATERIALS=markings',
    '',
    '; WorldLaps foliage & asphalt lighting calibration',
    '[MATERIAL_ADJUSTMENT_FOLIAGE]',
    'MATERIALS=nt_leaves_decid, nt_leaves_pine, nt_leaves_bush, verge_tuft',
    'KEY_0=ksAmbient',
    'VALUE_0=0.36',
    'KEY_1=ksDiffuse',
    'VALUE_1=0.15',
    '',
    '[MATERIAL_ADJUSTMENT_ASPHALT]',
    'MATERIALS=asphalt, asphalt_aged',
    'KEY_0=ksSpecular',
    'VALUE_0=0',
    'KEY_1=ksSpecularEXP',
    'VALUE_1=8',
    '',
    '; Warm lit village & city windows at night (exact WorldLaps NIGHT_SMOOTH recipe!)',
    '[MATERIAL_ADJUSTMENT_GROUND_NIGHT]',
    'MATERIALS=ground_0, ground_1, ground_2, ground_3, ground_4',
    'KEY_0=ksEmissive',
    'VALUE_0=0.32, 0.27, 0.18',
    'CONDITION=NIGHT_SMOOTH',
    '',
    '[MATERIAL_ADJUSTMENT_FACADE_NIGHT]',
    'MATERIALS=facade_0, facade_1, facade_2, facade_3, facade_4',
    'KEY_0=ksEmissive',
    'VALUE_0=0.12, 0.10, 0.07',
    'CONDITION=NIGHT_SMOOTH',
    '',
    '[MATERIAL_ADJUSTMENT_SIGNS_NIGHT]',
    'MATERIALS=turn_chevron, road_post',
    'KEY_0=ksEmissive',
    'VALUE_0=0.35, 0.35, 0.35',
    'CONDITION=NIGHT_SMOOTH',
    '',
  ];

  built.lampPositions.slice(0, 120).forEach((pos, idx) => {
    lines.push(
      `[LIGHT_${idx}]`,
      'DESCRIPTION=streetlamp',
      `POSITION=${pos[0].toFixed(2)}, ${pos[1].toFixed(2)}, ${pos[2].toFixed(2)}`,
      'COLOR=255, 214, 170, 0.05',
      'RANGE=24',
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
