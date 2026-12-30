import express from 'express';
import cors from 'cors';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import {
  AreaEstimate,
  BoundingBox,
  LatLng,
  TrackGenerationRequest,
} from '../shared/types.js';
import { geocodeLocation, snapRouteToRoads } from './services/osm.js';
import { LocalProjection } from './generator/projection.js';
import {
  getJob,
  getJobArtifacts,
  listJobs,
  startTrackGenerationJob,
} from './generator/pipeline.js';
import {
  deleteSavedTrack,
  getDesktopSettings,
  installTrackToAssettoCorsa,
  listSavedTracks,
  resolveSavedTrackZipPath,
  uninstallTrackFromAssettoCorsa,
  updateDesktopSettings,
} from './services/assettoInstall.js';
import { getAppPaths } from './paths.js';

export function createApiApp(): express.Express {
  const app = express();

  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'TarmacStudio',
      version: '0.2.0',
      desktop: Boolean(process.env.TARMAC_EMBEDDED_SERVER),
    });
  });

  app.get('/api/settings', (_req, res) => {
    res.json(getDesktopSettings());
  });

  app.post('/api/settings', async (req, res) => {
    try {
      const body = req.body as { acInstallDir?: string | null; contentManagerPath?: string | null };
      const updated = await updateDesktopSettings(body);
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Nepodařilo se uložit nastavení.' });
    }
  });

  app.get('/api/tracks', async (_req, res) => {
    try {
      const tracks = await listSavedTracks();
      res.json(tracks);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Nepodařilo se načíst knihovnu tratí.' });
    }
  });

  app.get('/api/tracks/:slug/download', (req, res) => {
    const zipPath = resolveSavedTrackZipPath(req.params.slug);
    if (!zipPath) {
      res.status(404).json({ error: 'ZIP balíček nebyl nalezen.' });
      return;
    }
    res.download(zipPath, path.basename(zipPath));
  });

  app.post('/api/tracks/:slug/install', async (req, res) => {
    try {
      const result = await installTrackToAssettoCorsa(req.params.slug);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Instalace do Assetto Corsa selhala.' });
    }
  });

  app.post('/api/tracks/:slug/uninstall', async (req, res) => {
    try {
      await uninstallTrackFromAssettoCorsa(req.params.slug);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Odinstalace selhala.' });
    }
  });

  app.delete('/api/tracks/:slug', async (req, res) => {
    try {
      await deleteSavedTrack(req.params.slug);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Smazání tratě selhalo.' });
    }
  });

  app.get('/api/geocode', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
      res.json([]);
      return;
    }
    try {
      const results = await geocodeLocation(q);
      res.json(results);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Geocoding failed' });
    }
  });

  app.post('/api/route/snap', async (req, res) => {
    try {
      const { waypoints, closeLoop } = req.body as { waypoints?: LatLng[]; closeLoop?: boolean };
      if (!Array.isArray(waypoints) || waypoints.length < 2) {
        res.status(400).json({ error: 'Vyberte alespoň 2 body na mapě.' });
        return;
      }
      const snapped = await snapRouteToRoads(waypoints, Boolean(closeLoop));
      res.json(snapped);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Route snapping failed' });
    }
  });

  app.post('/api/estimate', (req, res) => {
    const { bounds } = req.body as { bounds?: BoundingBox };
    if (!bounds) {
      res.status(400).json({ error: 'Missing bounds' });
      return;
    }
    const proj = LocalProjection.fromBounds(bounds);
    const m = proj.boundsToMeters(bounds);
    const areaKm2 = Math.round(((m.width * m.height) / 1_000_000) * 1000) / 1000;
    let warning: string | undefined;
    if (areaKm2 > 16) {
      warning = 'Vybraná oblast je větší než 16 km² — generování může trvat déle a soubor bude objemnější.';
    } else if (areaKm2 < 0.01) {
      warning = 'Vybraná oblast je velmi malá (méně než 100×100 m).';
    }
    const estimate: AreaEstimate = {
      areaKm2,
      widthMeters: Math.round(m.width),
      heightMeters: Math.round(m.height),
      estimatedSeconds: Math.max(4, Math.round(6 + areaKm2 * 4.5)),
      warning,
    };
    res.json(estimate);
  });

  app.post('/api/generate', (req, res) => {
    const body = req.body as TrackGenerationRequest;
    if (!body || !body.bounds || !body.mode) {
      res.status(400).json({ error: 'Neplatný požadavek pro generování tratě.' });
      return;
    }

    const proj = LocalProjection.fromBounds(body.bounds);
    const m = proj.boundsToMeters(body.bounds);
    const areaKm2 = (m.width * m.height) / 1_000_000;
    if (areaKm2 > 30) {
      res.status(400).json({
        error: `Vybraná oblast (${areaKm2.toFixed(1)} km²) překračuje limit 30 km². Zmenšete prosím výběr.`,
      });
      return;
    }

    if ((body.mode === 'rally' || body.mode === 'circuit') && (!body.route || body.route.length < 2)) {
      res.status(400).json({
        error: 'Pro režim Rally nebo Okruh musíte nejprve naklikat trasu na mapě (min. 2 body).',
      });
      return;
    }

    const sanitized: TrackGenerationRequest = {
      name: (body.name || 'Moje Trať').trim().slice(0, 80),
      mode: body.mode,
      bounds: body.bounds,
      polygon: body.polygon,
      route: body.route,
      spawnPoint: body.spawnPoint,
      options: {
        roadWidthScale: Math.max(0.7, Math.min(1.6, Number(body.options?.roadWidthScale) || 1.0)),
        terrainResolution: body.options?.terrainResolution || 'medium',
        includeBuildings: body.options?.includeBuildings ?? true,
        includeTrees: body.options?.includeTrees ?? true,
        includeSatelliteTexture: body.options?.includeSatelliteTexture ?? true,
        blockSideRoads: false,
        includeCspConfig: body.options?.includeCspConfig ?? true,
        pitBoxes: Math.max(2, Math.min(24, Number(body.options?.pitBoxes) || 8)),
        elevationExaggeration: Math.max(0.5, Math.min(2.5, Number(body.options?.elevationExaggeration) || 1.0)),
        style: body.options?.style || 'auto',
        country: body.options?.country,
        city: body.options?.city,
      },
    };

    const job = startTrackGenerationJob(sanitized);
    res.json(job);
  });

  app.get('/api/jobs', (_req, res) => {
    res.json(listJobs());
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = getJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'Úloha nenalezena.' });
      return;
    }
    res.json(job);
  });

  app.get('/api/jobs/:id/preview', (req, res) => {
    const art = getJobArtifacts(req.params.id);
    if (!art) {
      res.status(404).json({ error: '3D náhled zatím není k dispozici.' });
      return;
    }
    res.json(art.preview);
  });

  app.get('/api/jobs/:id/download', (req, res) => {
    const art = getJobArtifacts(req.params.id);
    if (!art || !fs.existsSync(art.zipPath)) {
      res.status(404).json({ error: 'ZIP balíček nebyl nalezen.' });
      return;
    }
    res.download(art.zipPath, `${art.slug}_ac_track.zip`);
  });

  // Serve built frontend in production & inside packaged Electron app
  const { distDir } = getAppPaths();
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

export function startApiServer(port = 3001): Promise<{ server: http.Server; port: number }> {
  const app = createApiApp();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({ server, port: actualPort });
    });
    server.on('error', reject);
  });
}

// Direct CLI execution (`npm start` / `npm run dev:server`), skipped inside Electron
const isElectronRuntime = Boolean((process.versions as Record<string, string | undefined>)?.electron);
if (!isElectronRuntime && !process.env.TARMAC_EMBEDDED_SERVER) {
  const PORT = Number(process.env.PORT) || 3001;
  startApiServer(PORT)
    .then(({ port }) => {
      console.log(`TarmacStudio API běží na http://127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error('Chyba při spouštění serveru:', err);
      process.exit(1);
    });
}
