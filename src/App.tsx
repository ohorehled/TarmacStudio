import React, { useEffect, useMemo, useState } from 'react';
import {
  Map as MapIcon,
  Mountain,
  Repeat,
  Compass,
  Sparkles,
  Download,
  Undo2,
  Trash2,
  Box,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  Sliders,
  Square,
  Pentagon,
  Flag,
  ChevronRight,
} from 'lucide-react';
import {
  AreaEstimate,
  BoundingBox,
  GenerationJob,
  LatLng,
  TrackMode,
  TrackOptions,
  TrackPreviewData,
  TrackStyle,
} from '../shared/types';
import {
  estimateArea,
  fetchJob,
  fetchPreview,
  getDownloadUrl,
  snapRoute,
  startGeneration,
} from './api';
import { LOCATION_PRESETS, LocationPreset } from './presets';
import { FreeRoamTool, MapEditor } from './components/MapEditor';
import { Track3DPreview } from './components/Track3DPreview';

function computeBoundsFromPoints(pts: LatLng[], padMeters = 180): BoundingBox | null {
  if (pts.length === 0) return null;
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
  for (const p of pts) {
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
    if (p.lon < west) west = p.lon;
    if (p.lon > east) east = p.lon;
  }
  const midLat = (south + north) * 0.5;
  const dLat = padMeters / 111320;
  const dLon = padMeters / (111320 * Math.max(0.2, Math.cos((midLat * Math.PI) / 180)));
  return {
    south: south - dLat,
    north: north + dLat,
    west: west - dLon,
    east: east + dLon,
  };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'map' | 'preview'>('map');
  const [mode, setMode] = useState<TrackMode>('rally');
  const [freeRoamTool, setFreeRoamTool] = useState<FreeRoamTool>('rect');

  const [trackName, setTrackName] = useState('Ecce Homo Šternberk');
  const [country, setCountry] = useState<string>('Czech Republic');
  const [city, setCity] = useState<string>('Šternberk');

  // Map selection state
  const [freeBounds, setFreeBounds] = useState<BoundingBox | null>(null);
  const [polygon, setPolygon] = useState<LatLng[]>([]);
  const [spawnPoint, setSpawnPoint] = useState<LatLng | null>(null);

  const [waypoints, setWaypoints] = useState<LatLng[]>(LOCATION_PRESETS[0].waypoints ?? []);
  const [snappedRoute, setSnappedRoute] = useState<LatLng[]>([]);
  const [routeDistanceMeters, setRouteDistanceMeters] = useState<number>(0);
  const [snapToRoads, setSnapToRoads] = useState<boolean>(true);
  const [snapping, setSnapping] = useState<boolean>(false);
  const [corridorPadding, setCorridorPadding] = useState<number>(220);

  const [flyToTarget, setFlyToTarget] = useState<{
    lat: number;
    lon: number;
    zoom: number;
    nonce: number;
  } | null>(null);

  // Generation options
  const [options, setOptions] = useState<TrackOptions>({
    roadWidthScale: 1.0,
    terrainResolution: 'medium',
    includeBuildings: true,
    includeTrees: true,
    includeSatelliteTexture: true,
    blockSideRoads: true,
    includeCspConfig: true,
    pitBoxes: 8,
    elevationExaggeration: 1.0,
    style: 'auto',
  });

  // Live area estimate
  const [estimate, setEstimate] = useState<AreaEstimate | null>(null);

  // Active job & preview
  const [job, setJob] = useState<GenerationJob | null>(null);
  const [preview, setPreview] = useState<TrackPreviewData | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Auto-snap waypoints whenever they change in Rally or Circuit mode
  useEffect(() => {
    if (mode === 'freeroam') return;
    if (waypoints.length < 2) {
      setSnappedRoute([]);
      setRouteDistanceMeters(0);
      return;
    }

    if (!snapToRoads) {
      const pts = mode === 'circuit' ? [...waypoints, waypoints[0]] : waypoints;
      setSnappedRoute(pts);
      return;
    }

    let cancelled = false;
    setSnapping(true);
    snapRoute(waypoints, mode === 'circuit')
      .then((res) => {
        if (cancelled) return;
        setSnappedRoute(res.points);
        setRouteDistanceMeters(res.distanceMeters);
      })
      .catch(() => {
        if (cancelled) return;
        setSnappedRoute(mode === 'circuit' ? [...waypoints, waypoints[0]] : waypoints);
      })
      .finally(() => {
        if (!cancelled) setSnapping(false);
      });

    return () => {
      cancelled = true;
    };
  }, [waypoints, mode, snapToRoads]);

  // Effective bounding box for current selection
  const effectiveBounds = useMemo<BoundingBox | null>(() => {
    if (mode === 'freeroam') {
      if (polygon.length >= 3) {
        return computeBoundsFromPoints(polygon, 30);
      }
      return freeBounds;
    }
    const pts = snappedRoute.length >= 2 ? snappedRoute : waypoints;
    return computeBoundsFromPoints(pts, corridorPadding);
  }, [mode, freeBounds, polygon, snappedRoute, waypoints, corridorPadding]);

  // Fetch area estimate from backend when bounds change
  useEffect(() => {
    if (!effectiveBounds) {
      setEstimate(null);
      return;
    }
    let cancelled = false;
    estimateArea(effectiveBounds)
      .then((est) => {
        if (!cancelled) setEstimate(est);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [effectiveBounds]);

  // Poll running job until completion
  useEffect(() => {
    if (!job || job.status === 'completed' || job.status === 'failed') return;

    const interval = setInterval(async () => {
      try {
        const updated = await fetchJob(job.id);
        setJob(updated);
        if (updated.status === 'completed') {
          clearInterval(interval);
          const prev = await fetchPreview(updated.id);
          setPreview(prev);
          setActiveTab('preview');
        } else if (updated.status === 'failed') {
          clearInterval(interval);
          setErrorMsg(updated.error || 'Generování tratě selhalo.');
        }
      } catch {
        // retry on next tick
      }
    }, 650);

    return () => clearInterval(interval);
  }, [job?.id, job?.status]);

  const applyPreset = (preset: LocationPreset) => {
    setMode(preset.mode);
    setTrackName(preset.label);
    setCountry(preset.country);
    setCity(preset.city);
    setErrorMsg(null);
    setActiveTab('map');

    if (preset.mode === 'freeroam') {
      setPolygon([]);
      setSpawnPoint(null);
      setFreeBounds(preset.bounds ?? null);
      setOptions((o) => ({ ...o, blockSideRoads: false }));
    } else {
      setWaypoints(preset.waypoints ?? []);
      setOptions((o) => ({ ...o, blockSideRoads: true }));
    }

    setFlyToTarget({
      lat: preset.center.lat,
      lon: preset.center.lon,
      zoom: preset.zoom,
      nonce: Date.now(),
    });
  };

  const handleModeSwitch = (nextMode: TrackMode) => {
    setMode(nextMode);
    setActiveTab('map');
    setErrorMsg(null);
    setOptions((o) => ({ ...o, blockSideRoads: nextMode !== 'freeroam' }));
  };

  const handleGenerate = async () => {
    setErrorMsg(null);
    if (!effectiveBounds) {
      setErrorMsg(
        mode === 'freeroam'
          ? 'Vyberte nejprve oblast na mapě (tlačítko „Vybrat aktuální výřez“ nebo Shift + tažení).'
          : 'Naklikejte na mapu alespoň 2 body trasy.'
      );
      return;
    }

    try {
      const created = await startGeneration({
        name: trackName.trim() || 'Moje Trať',
        mode,
        bounds: effectiveBounds,
        polygon: mode === 'freeroam' && polygon.length >= 3 ? polygon : undefined,
        route: mode !== 'freeroam' ? (snappedRoute.length >= 2 ? snappedRoute : waypoints) : undefined,
        spawnPoint: mode === 'freeroam' && spawnPoint ? spawnPoint : undefined,
        options: {
          ...options,
          country,
          city,
        },
      });
      setJob(created);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Chyba při spouštění generování');
    }
  };

  const isGenerating = job?.status === 'queued' || job?.status === 'running';
  const canGenerate =
    !isGenerating &&
    effectiveBounds !== null &&
    (mode === 'freeroam' || waypoints.length >= 2);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#090b10] text-zinc-100 overflow-hidden select-none">
      {/* TOP BAR */}
      <header className="h-14 shrink-0 border-b border-zinc-800/90 bg-zinc-950/90 px-4 flex items-center justify-between gap-4 z-30">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-orange-500 to-red-600 flex items-center justify-center shadow-lg shadow-orange-500/20">
            <Mountain className="w-4.5 h-4.5 text-white" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-sm tracking-tight text-white">TrackForge AC</span>
              <span className="text-[10px] font-semibold uppercase tracking-wider px-1.5 py-0.5 rounded bg-orange-500/15 text-orange-400 border border-orange-500/25">
                Real-World to KN5
              </span>
            </div>
            <p className="text-[11px] text-zinc-400 leading-none mt-0.5">
              OpenStreetMap + AWS DEM + Satelit → Assetto Corsa Mod
            </p>
          </div>
        </div>

        {/* Center view switcher */}
        <div className="flex items-center bg-zinc-900 border border-zinc-800 rounded-xl p-1">
          <button
            type="button"
            onClick={() => setActiveTab('map')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
              activeTab === 'map'
                ? 'bg-zinc-800 text-white shadow'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <MapIcon className="w-3.5 h-3.5 text-orange-400" />
            Mapa & Výběr
          </button>
          <button
            type="button"
            disabled={!preview}
            onClick={() => setActiveTab('preview')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
              !preview
                ? 'text-zinc-600 cursor-not-allowed'
                : activeTab === 'preview'
                ? 'bg-zinc-800 text-white shadow cursor-pointer'
                : 'text-zinc-300 hover:text-white cursor-pointer'
            }`}
          >
            <Box className="w-3.5 h-3.5 text-cyan-400" />
            3D Náhled
            {preview && <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />}
          </button>
        </div>

        {/* Right: Quick Presets */}
        <div className="hidden xl:flex items-center gap-1.5 overflow-x-auto">
          <span className="text-[11px] text-zinc-500 mr-1">Rychlé tratě:</span>
          {LOCATION_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p)}
              title={p.subtitle}
              className="px-2.5 py-1 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 hover:border-zinc-700 rounded-lg text-[11px] text-zinc-300 hover:text-white transition whitespace-nowrap cursor-pointer"
            >
              {p.label}
            </button>
          ))}
        </div>
      </header>

      {/* BODY */}
      <div className="flex-1 flex min-h-0">
        {/* LEFT SIDEBAR */}
        <aside className="w-[360px] shrink-0 border-r border-zinc-800/90 bg-[#0c0f16] flex flex-col min-h-0">
          <div className="flex-1 overflow-y-auto p-4 pb-8 space-y-5">
            {/* 1. Mode Selection */}
            <section>
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-400 mb-2">
                1. Režim tratě
              </label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 'freeroam' as TrackMode, label: 'Free Roam', desc: 'Otevřená mapa', icon: Compass },
                  { id: 'rally' as TrackMode, label: 'Rally / Vrchy', desc: 'Trasa A → B', icon: Mountain },
                  { id: 'circuit' as TrackMode, label: 'Okruh', desc: 'Uzavřený okruh', icon: Repeat },
                ].map((m) => {
                  const Icon = m.icon;
                  const active = mode === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => handleModeSwitch(m.id)}
                      className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                        active
                          ? 'bg-orange-500/15 border-orange-500/70 text-white shadow-inner'
                          : 'bg-zinc-900/70 border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                      }`}
                    >
                      <Icon className={`w-4 h-4 mb-1.5 ${active ? 'text-orange-400' : 'text-zinc-500'}`} />
                      <div className="text-xs font-semibold leading-tight">{m.label}</div>
                      <div className="text-[10px] text-zinc-400 mt-0.5">{m.desc}</div>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* 2. Mode-specific Selection Tools */}
            <section className="bg-zinc-900/60 border border-zinc-800/80 rounded-xl p-3 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                  {mode === 'freeroam' ? '2. Výběr oblasti' : '2. Trasování na mapě'}
                </span>
                {snapping && (
                  <span className="flex items-center gap-1 text-[11px] text-orange-400">
                    <Loader2 className="w-3 h-3 animate-spin" /> Přichytávám...
                  </span>
                )}
              </div>

              {mode === 'freeroam' ? (
                <>
                  <div className="grid grid-cols-3 gap-1.5">
                    {[
                      { id: 'rect' as FreeRoamTool, label: 'Obdélník', icon: Square },
                      { id: 'polygon' as FreeRoamTool, label: 'Polygon', icon: Pentagon },
                      { id: 'spawn' as FreeRoamTool, label: 'Spawn', icon: Flag },
                    ].map((t) => {
                      const Icon = t.icon;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setFreeRoamTool(t.id)}
                          className={`py-1.5 px-2 rounded-lg text-[11px] font-medium flex items-center justify-center gap-1.5 border transition cursor-pointer ${
                            freeRoamTool === t.id
                              ? 'bg-zinc-800 border-orange-500/60 text-orange-300'
                              : 'bg-zinc-950/60 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                          }`}
                        >
                          <Icon className="w-3.5 h-3.5" />
                          {t.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-zinc-400">
                      {polygon.length >= 3
                        ? `Polygon (${polygon.length} ${polygon.length <= 4 ? 'body' : 'bodů'})`
                        : freeBounds
                        ? 'Obdélníkový výběr aktivní'
                        : 'Klikni 2 rohy na mapě nebo „Vybrat výřez“'}
                    </span>
                    <div className="flex items-center gap-1">
                      {polygon.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setPolygon((p) => p.slice(0, -1))}
                          className="p-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 cursor-pointer"
                          title="Vrátit poslední bod"
                        >
                          <Undo2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setFreeBounds(null);
                          setPolygon([]);
                          setSpawnPoint(null);
                        }}
                        className="p-1.5 rounded-lg bg-zinc-800 hover:bg-red-500/20 hover:text-red-400 text-zinc-400 cursor-pointer"
                        title="Vymazat výběr"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-zinc-300">
                      Bodů: <strong className="text-white">{waypoints.length}</strong>
                      {routeDistanceMeters > 0 && (
                        <span className="text-zinc-400 ml-2">
                          • <strong className="text-orange-400">{(routeDistanceMeters / 1000).toFixed(2)} km</strong>
                        </span>
                      )}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setWaypoints((w) => w.slice(0, -1))}
                        disabled={waypoints.length === 0}
                        className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 disabled:opacity-40 text-zinc-200 text-[11px] flex items-center gap-1 cursor-pointer"
                      >
                        <Undo2 className="w-3 h-3" /> Zpět
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setWaypoints([]);
                          setSnappedRoute([]);
                          setRouteDistanceMeters(0);
                        }}
                        disabled={waypoints.length === 0}
                        className="px-2 py-1 rounded-lg bg-zinc-800 hover:bg-red-500/20 hover:text-red-400 disabled:opacity-40 text-zinc-300 text-[11px] flex items-center gap-1 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" /> Smazat
                      </button>
                    </div>
                  </div>

                  {mode === 'circuit' && waypoints.length === 2 && (
                    <div className="text-[11px] text-amber-400 bg-amber-500/10 border border-amber-500/25 rounded-lg px-2.5 py-1.5">
                      Přidej ještě alespoň 3. bod mimo původní trasu, aby se okruh uzavřel dokola.
                    </div>
                  )}

                  <label className="flex items-center justify-between text-xs text-zinc-300 cursor-pointer">
                    <span>Přichytávat trasu k silnicím (OSRM)</span>
                    <input
                      type="checkbox"
                      checked={snapToRoads}
                      onChange={(e) => setSnapToRoads(e.target.checked)}
                      className="accent-orange-500 w-4 h-4 rounded"
                    />
                  </label>

                  <div>
                    <div className="flex justify-between text-[11px] text-zinc-400 mb-1">
                      <span>Okolní terén kolem trasy</span>
                      <span className="text-zinc-200 tabular-nums">{corridorPadding} m</span>
                    </div>
                    <input
                      type="range"
                      min={100}
                      max={500}
                      step={20}
                      value={corridorPadding}
                      onChange={(e) => setCorridorPadding(Number(e.target.value))}
                      className="w-full accent-orange-500"
                    />
                  </div>
                </>
              )}
            </section>

            {/* 3. Track Name & Generation Settings */}
            <section className="space-y-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                <Sliders className="w-3.5 h-3.5 text-orange-400" />
                3. Nastavení tratě
              </div>

              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">Název tratě v Assetto Corsa</label>
                <input
                  type="text"
                  value={trackName}
                  onChange={(e) => setTrackName(e.target.value)}
                  placeholder="Např. Můj okresní průsmyk"
                  className="w-full px-3 py-2 bg-zinc-900 border border-zinc-800 rounded-lg text-xs text-white focus:outline-none focus:border-orange-500"
                />
              </div>

              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">Charakter & biom prostředí</label>
                <select
                  value={options.style || 'auto'}
                  onChange={(e) =>
                    setOptions((o) => ({
                      ...o,
                      style: e.target.value as TrackStyle,
                    }))
                  }
                  className="w-full px-2.5 py-2 bg-zinc-900 border border-zinc-800 rounded-lg text-xs text-zinc-100 focus:outline-none focus:border-orange-500"
                >
                  <option value="auto">Automaticky podle GPS a lokality</option>
                  <option value="central_europe">Česko / Střední Evropa (vesnice & lesy)</option>
                  <option value="alpine">Alpy / Horský průsmyk (skály & smrky)</option>
                  <option value="mediterranean">Středomoří / Jih (terakota & slunný asfalt)</option>
                  <option value="japan_touge">Japonsko / Touge (žluté čáry & cedry)</option>
                  <option value="urban">Město / Okruh (pruhy, chodníky & lampy)</option>
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Detail terénu</label>
                  <select
                    value={options.terrainResolution}
                    onChange={(e) =>
                      setOptions((o) => ({
                        ...o,
                        terrainResolution: e.target.value as TrackOptions['terrainResolution'],
                      }))
                    }
                    className="w-full px-2.5 py-2 bg-zinc-900 border border-zinc-800 rounded-lg text-xs text-zinc-100 focus:outline-none focus:border-orange-500"
                  >
                    <option value="low">Rychlý (18 m)</option>
                    <option value="medium">Vyvážený (11 m)</option>
                    <option value="high">Vysoký (7 m)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Počet pitboxů</label>
                  <select
                    value={options.pitBoxes}
                    onChange={(e) => setOptions((o) => ({ ...o, pitBoxes: Number(e.target.value) }))}
                    className="w-full px-2.5 py-2 bg-zinc-900 border border-zinc-800 rounded-lg text-xs text-zinc-100 focus:outline-none focus:border-orange-500"
                  >
                    {[4, 8, 12, 16, 24].map((n) => (
                      <option key={n} value={n}>
                        {n} aut
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <div className="flex justify-between text-[11px] text-zinc-400 mb-1">
                  <span>Šířka silnic</span>
                  <span className="text-zinc-200 tabular-nums">
                    {Math.round(options.roadWidthScale * 100)} %
                  </span>
                </div>
                <input
                  type="range"
                  min={0.8}
                  max={1.4}
                  step={0.05}
                  value={options.roadWidthScale}
                  onChange={(e) =>
                    setOptions((o) => ({ ...o, roadWidthScale: Number(e.target.value) }))
                  }
                  className="w-full accent-orange-500"
                />
              </div>

              <div className="space-y-2 pt-1">
                {[
                  { key: 'includeSatelliteTexture' as const, label: 'HD Ortofoto / Satelitní textura terénu' },
                  { key: 'includeBuildings' as const, label: '3D budovy a střechy (OSM)' },
                  { key: 'includeTrees' as const, label: 'Botanické 3D stromy a lesy' },
                  { key: 'includeCspConfig' as const, label: 'CSP podpora (GrassFX, RainFX, noční světla)' },
                ].map((item) => (
                  <label
                    key={item.key}
                    className="flex items-center justify-between text-xs text-zinc-300 cursor-pointer hover:text-white"
                  >
                    <span>{item.label}</span>
                    <input
                      type="checkbox"
                      checked={options[item.key]}
                      onChange={(e) => setOptions((o) => ({ ...o, [item.key]: e.target.checked }))}
                      className="accent-orange-500 w-4 h-4 rounded"
                    />
                  </label>
                ))}
              </div>
            </section>

            {/* Area Estimate Box */}
            {estimate && (
              <div className="bg-zinc-900/80 border border-zinc-800 rounded-xl p-3 text-xs space-y-1.5">
                <div className="flex justify-between text-zinc-400 tabular-nums">
                  <span>Plocha mapy:</span>
                  <strong className="text-zinc-100">
                    {estimate.areaKm2.toFixed(2)} km² ({estimate.widthMeters} × {estimate.heightMeters} m)
                  </strong>
                </div>
                <div className="flex justify-between text-zinc-400 tabular-nums">
                  <span>Odhad času generování:</span>
                  <strong className="text-orange-400">~{estimate.estimatedSeconds} s</strong>
                </div>
                {estimate.warning && (
                  <div className="flex items-start gap-1.5 text-[11px] text-amber-400 pt-1">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{estimate.warning}</span>
                  </div>
                )}
              </div>
            )}

            {/* Error alert */}
            {errorMsg && (
              <div className="p-3 bg-red-500/10 border border-red-500/40 rounded-xl text-xs text-red-300 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* Live Progress / Completed Card */}
            {job && (
              <div className="bg-zinc-900 border border-zinc-800 rounded-xl p-3 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2 font-semibold">
                    {job.status === 'completed' ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    ) : job.status === 'failed' ? (
                      <AlertTriangle className="w-4 h-4 text-red-400" />
                    ) : (
                      <Loader2 className="w-4 h-4 text-orange-400 animate-spin" />
                    )}
                    <span className="truncate max-w-[220px]">{job.stage}</span>
                  </div>
                  <span className="text-[11px] font-mono text-zinc-400">{job.progress}%</span>
                </div>

                <div className="w-full h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      job.status === 'completed'
                        ? 'bg-emerald-500'
                        : job.status === 'failed'
                        ? 'bg-red-500'
                        : 'bg-gradient-to-r from-orange-500 to-amber-400'
                    }`}
                    style={{ width: `${job.progress}%` }}
                  />
                </div>

                {job.logs.length > 0 && (
                  <div className="max-h-24 overflow-y-auto bg-zinc-950/90 rounded-lg p-2 font-mono text-[10px] text-zinc-400 space-y-0.5">
                    {job.logs.slice(-6).map((l, idx) => (
                      <div key={idx} className="truncate">
                        {l}
                      </div>
                    ))}
                  </div>
                )}

                {job.status === 'completed' && (
                  <div className="flex gap-2 pt-1">
                    <a
                      href={getDownloadUrl(job.id)}
                      className="flex-1 py-2 px-3 bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-bold text-xs rounded-lg flex items-center justify-center gap-1.5 transition"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Stáhnout .ZIP
                    </a>
                    {preview && activeTab !== 'preview' && (
                      <button
                        type="button"
                        onClick={() => setActiveTab('preview')}
                        className="py-2 px-3 bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-semibold rounded-lg flex items-center gap-1 cursor-pointer"
                      >
                        3D <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Sticky Generate CTA Footer */}
          <div className="p-4 border-t border-zinc-800/90 bg-zinc-950/80">
            <button
              type="button"
              disabled={!canGenerate}
              onClick={handleGenerate}
              className={`w-full py-3 px-4 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition shadow-xl ${
                canGenerate
                  ? 'bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-400 hover:to-amber-400 text-zinc-950 shadow-orange-500/20 cursor-pointer'
                  : 'bg-zinc-800 text-zinc-500 cursor-not-allowed'
              }`}
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Generuji Assetto Corsa trať...
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4" />
                  Vygenerovat trať (.KN5 + .ZIP)
                </>
              )}
            </button>
          </div>
        </aside>

        {/* MAIN VIEWPORT — keep MapEditor mounted so switching tabs/modes never drops tiles or zoom state! */}
        <main className="flex-1 relative min-w-0 min-h-0">
          <div className={activeTab === 'map' ? 'w-full h-full' : 'hidden'}>
            <MapEditor
              visible={activeTab === 'map'}
              mode={mode}
              freeRoamTool={freeRoamTool}
              bounds={freeBounds}
              polygon={polygon}
              spawnPoint={spawnPoint}
              waypoints={waypoints}
              snappedRoute={snappedRoute}
              routeCorridorBounds={effectiveBounds}
              flyToTarget={flyToTarget}
              onChangeBounds={(b) => {
                setPolygon([]);
                setFreeBounds(b);
              }}
              onAddPolygonPoint={(pt) => setPolygon((prev) => [...prev, pt])}
              onSetSpawnPoint={(pt) => setSpawnPoint(pt)}
              onAddWaypoint={(pt) => setWaypoints((prev) => [...prev, pt])}
              onSelectLocationMeta={(meta) => {
                setTrackName(meta.name);
                if (meta.country) setCountry(meta.country);
                if (meta.city) setCity(meta.city);
              }}
            />
          </div>
          {activeTab === 'preview' && preview && (
            <div className="w-full h-full">
              <Track3DPreview preview={preview} />
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
