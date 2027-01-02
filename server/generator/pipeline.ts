import path from 'node:path';
import crypto from 'node:crypto';
import jpeg from 'jpeg-js';
import {
  GenerationJob,
  TrackGenerationRequest,
  TrackPreviewData,
  TrackStats,
} from '../../shared/types.js';
import { fetchOsmData, reverseGeocode } from '../services/osm.js';
import { ElevationProvider } from '../services/elevation.js';
import { expandBoundsByMeters, fetchSatelliteTexture, SatelliteTexture } from '../services/satellite.js';
import { generateTrackTextures } from './textures.js';
import {
  buildTerrainMultilayerMask,
  buildTrackGeometry,
  extractTrackVillageNames,
  TERRAIN_PAD_METERS,
} from './geometry.js';
import { fetchDistantElevationGrid } from './distantTerrain.js';
import { validateTrackGeometryIntegrity } from './validator.js';
import { validateKn5Buffer, writeKn5Buffer } from './kn5Writer.js';
import { packageAssettoCorsaZip } from './acPackager.js';
import { resolveBiomeProfile } from './biomes.js';
import { LocalProjection } from './projection.js';
import { getAppPaths } from '../paths.js';

function getOutputDir(): string {
  return getAppPaths().outputDir;
}

export interface CompletedJobArtifacts {
  zipPath: string;
  slug: string;
  preview: TrackPreviewData;
}

const jobs = new Map<string, GenerationJob>();
const artifacts = new Map<string, CompletedJobArtifacts>();

export function slugifyTrackName(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return (ascii || 'trackforge_track').slice(0, 42);
}

export function getJob(id: string): GenerationJob | undefined {
  return jobs.get(id);
}

export function listJobs(): GenerationJob[] {
  return Array.from(jobs.values()).sort((a, b) => b.createdAt - a.createdAt);
}

export function getJobArtifacts(id: string): CompletedJobArtifacts | undefined {
  return artifacts.get(id);
}

export function startTrackGenerationJob(req: TrackGenerationRequest): GenerationJob {
  const id = crypto.randomBytes(6).toString('hex');
  const slug = `${slugifyTrackName(req.name)}_${id.slice(0, 4)}`;

  const job: GenerationJob = {
    id,
    status: 'queued',
    progress: 0,
    stage: 'Připravuji generování tratě...',
    logs: [],
    slug,
    trackName: req.name,
    mode: req.mode,
    createdAt: Date.now(),
  };
  jobs.set(id, job);

  const pushLog = (msg: string) => {
    job.logs.push(`[${new Date().toLocaleTimeString('cs-CZ')}] ${msg}`);
  };
  const setStage = (progress: number, stage: string) => {
    job.progress = progress;
    job.stage = stage;
    pushLog(stage);
  };

  (async () => {
    try {
      job.status = 'running';
      setStage(5, 'Stahuji data z OpenStreetMap a laserového výškopisu...');

      const centerLat = (req.bounds.south + req.bounds.north) * 0.5;
      const centerLon = (req.bounds.west + req.bounds.east) * 0.5;

      const [osm, elevation, geoMeta] = await Promise.all([
        fetchOsmData(req.bounds, req.options.includeBuildings, req.options.includeTrees, pushLog),
        ElevationProvider.loadForBounds(req.bounds, pushLog),
        req.options.country
          ? Promise.resolve({} as { country?: string; city?: string })
          : reverseGeocode(centerLat, centerLon),
      ]);

      if (!req.options.country && geoMeta.country) req.options.country = geoMeta.country;
      if (!req.options.city && geoMeta.city) req.options.city = geoMeta.city;

      // Resolve Region & Biome Character automatically from GPS, altitude & building density
      const proj = LocalProjection.fromBounds(req.bounds);
      const bm = proj.boundsToMeters(req.bounds);
      const areaKm2 = Math.max(0.05, (bm.width * bm.height) / 1_000_000);
      const buildingDensity = osm.buildings.length / areaKm2;
      const biome = resolveBiomeProfile(
        req.options.style,
        req.bounds,
        elevation.getBaseElevation(),
        buildingDensity,
        req.mode
      );
      pushLog(`Zvolený biom & charakter tratě: ${biome.label}`);

      const paddedTerrainBounds = expandBoundsByMeters(req.bounds, TERRAIN_PAD_METERS);
      setStage(30, 'Stahuji HD ortofoto terénu (ČÚZK ČR / Esri) a 3D vzdálený horizont...');
      const [satellite, distantElev] = await Promise.all([
        req.options.includeSatelliteTexture
          ? fetchSatelliteTexture(paddedTerrainBounds, 2048, pushLog)
          : Promise.resolve<SatelliteTexture | null>(null),
        fetchDistantElevationGrid(
          req.bounds,
          proj,
          elevation.getBaseElevation(),
          req.options.elevationExaggeration ?? 1.0
        ).catch(() => null),
      ]);

      setStage(45, 'Vytvářím RGBA masku krajiny (2×2 dlaždice 512×512), obecní cedule a CC0 PBR DDS textury...');
      const terrainMaskSize = satellite ? 256 : 512;
      const terrainMaskRgba = buildTerrainMultilayerMask(
        req,
        osm,
        elevation,
        terrainMaskSize,
        satellite,
        TERRAIN_PAD_METERS
      );
      const villageNames = extractTrackVillageNames(osm, req);
      const texSet = generateTrackTextures(satellite, terrainMaskRgba, terrainMaskSize, biome, villageNames);

      setStage(60, 'Stavím 3D silnice s klopením, 2×2 terén, vzdálené hory, domy a 5-druhové stromy...');
      const built = buildTrackGeometry(
        req,
        osm,
        elevation,
        texSet.textures,
        satellite !== null,
        biome,
        satellite?.sourceLabel ?? 'CC0 PBR Terén',
        pushLog,
        satellite,
        distantElev
      );

      const geomReport = validateTrackGeometryIntegrity(built);
      pushLog(
        `[Validace geometrie] ${geomReport.ok ? 'OK' : 'UPOZORNĚNÍ'}: chybějící terén=${geomReport.missingTerrainCount}, mezery pod silnicí=${geomReport.roadGapCount}, zásahy do vozovky=${geomReport.roadIntrusionCount}, přesahy do domů=${geomReport.buildingOverlapCount}, skoky >5cm=${geomReport.heightJumpCount}, maxVerts=${geomReport.maxVertsInMesh}/65535.`
      );
      if (!geomReport.ok) {
        for (const iss of geomReport.issues.slice(0, 6)) {
          pushLog(`  -> [${iss.kind}] (${iss.x}, ${iss.z}): ${iss.detail}`);
        }
      }

      setStage(78, 'Kompiluji binární Assetto Corsa .kn5 soubor...');
      const kn5Buffer = writeKn5Buffer(built.kn5Scene);
      const validation = validateKn5Buffer(kn5Buffer);
      if (!validation.valid) {
        throw new Error(`Validace KN5 selhala: ${validation.errors.join('; ')}`);
      }
      pushLog(
        `KN5 v${validation.version} ověřen: ${(kn5Buffer.length / 1024 / 1024).toFixed(2)} MB, ${validation.meshCount} meshů, ${validation.totalTriangles.toLocaleString('cs-CZ')} trojúhelníků, ${validation.dummyNames.length} AC dummy bodů.`
      );

      setStage(90, 'Generuji ai/fast_lane.ai a balím Assetto Corsa .ZIP mod...');
      const zipPath = path.join(getOutputDir(), `${slug}.zip`);
      const zipSizeBytes = await packageAssettoCorsaZip(
        slug,
        req,
        built,
        kn5Buffer,
        satellite,
        zipPath
      );

      const finalStats: TrackStats = {
        ...built.stats,
        kn5SizeBytes: kn5Buffer.length,
        zipSizeBytes,
      };

      let satelliteDataUrl: string | undefined;
      if (satellite) {
        const previewJpg = jpeg.encode(
          { data: Buffer.from(satellite.rgba), width: satellite.width, height: satellite.height },
          78
        );
        satelliteDataUrl = `data:image/jpeg;base64,${previewJpg.data.toString('base64')}`;
      }

      const preview: TrackPreviewData = {
        jobId: id,
        trackName: req.name,
        slug,
        mode: req.mode,
        boundsMeters: built.boundsMeters,
        chunks: built.previewChunks,
        dummies: built.dummies,
        routePath: built.routePath,
        elevationProfile: built.elevationProfile,
        stats: finalStats,
        satelliteDataUrl,
        previewTextures: texSet.previewTextures,
      };

      artifacts.set(id, { zipPath, slug, preview });
      job.stats = finalStats;
      job.status = 'completed';
      setStage(100, 'Trať v3.0 je připravena ke stažení pro Assetto Corsa!');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      job.status = 'failed';
      job.error = msg;
      job.stage = `Chyba: ${msg}`;
      pushLog(`CHYBA: ${msg}`);
    }
  })();

  return job;
}
