import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  Square,
  Pentagon,
  Flag,
  ChevronRight,
  FolderKanban,
  HardDriveDownload,
  Settings2,
  Play,
  Minus,
  Maximize2,
  Minimize2,
  X,
  ChevronDown,
} from 'lucide-react';
import {
  AreaEstimate,
  BoundingBox,
  DesktopSettings,
  GenerationJob,
  LatLng,
  SavedTrackItem,
  TrackMode,
  TrackOptions,
  TrackPreviewData,
  TrackStyle,
  UpdateStatus,
} from '../shared/types';
import {
  estimateArea,
  fetchDesktopSettings,
  fetchJob,
  fetchPreview,
  fetchSavedTracks,
  getDownloadUrl,
  installTrackToAc,
  snapRoute,
  startGeneration,
} from './api';
import { getDesktopApi } from './desktop';
import { LOCATION_PRESETS, LocationPreset } from './presets';
import { FreeRoamTool, MapEditor } from './components/MapEditor';
import { Track3DPreview } from './components/Track3DPreview';
import { BrandLogo } from './components/BrandLogo';
import { MyTracksView } from './components/MyTracksView';
import { AcSettingsModal } from './components/AcSettingsModal';
import { UpdateBanner } from './components/UpdateBanner';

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
  const desktop = getDesktopApi();

  const [activeTab, setActiveTab] = useState<'map' | 'preview' | 'library'>('map');
  const [mode, setMode] = useState<TrackMode>('rally');
  const [freeRoamTool, setFreeRoamTool] = useState<FreeRoamTool>('rect');

  const [trackName, setTrackName] = useState(LOCATION_PRESETS[0].label);
  const [country, setCountry] = useState<string>(LOCATION_PRESETS[0].country);
  const [city, setCity] = useState<string>(LOCATION_PRESETS[0].city);

  // Desktop window & AC integration state
  const [isMaximized, setIsMaximized] = useState(false);
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettings | null>(null);
  const [savedTracks, setSavedTracks] = useState<SavedTrackItem[]>([]);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showPresetsMenu, setShowPresetsMenu] = useState(false);
  const [installingSlug, setInstallingSlug] = useState<string | null>(null);
  const [installBanner, setInstallBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);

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
  } | null>({
    lat: LOCATION_PRESETS[0].center.lat,
    lon: LOCATION_PRESETS[0].center.lon,
    zoom: LOCATION_PRESETS[0].zoom,
    nonce: 1,
  });

  // Generation options
  const [options, setOptions] = useState<TrackOptions>({
    roadWidthScale: 1.0,
    terrainResolution: 'medium',
    includeBuildings: true,
    includeTrees: true,
    includeSatelliteTexture: true,
    blockSideRoads: false,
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

  const refreshLibrary = useCallback(async () => {
    setLoadingLibrary(true);
    try {
      const [tracks, settings] = await Promise.all([
        fetchSavedTracks(),
        fetchDesktopSettings(),
      ]);
      setSavedTracks(tracks);
      setDesktopSettings(settings);
    } catch {
      // ignore transient network errors on startup
    } finally {
      setLoadingLibrary(false);
    }
  }, []);

  // Load saved tracks & AC settings on mount + listen to maximize state & auto-updater in Electron
  useEffect(() => {
    void refreshLibrary();
    if (!desktop) return;
    desktop.isMaximized().then(setIsMaximized).catch(() => {});
    desktop.getUpdateStatus().then(setUpdateStatus).catch(() => {});
    const unsubMax = desktop.onMaximizedChanged(setIsMaximized);
    const unsubUpd = desktop.onUpdateStatus((status) => {
      setUpdateStatus(status);
      if (status.state === 'available' || status.state === 'downloaded') {
        setUpdateBannerDismissed(false);
      }
    });
    return () => {
      unsubMax();
      unsubUpd();
    };
  }, [desktop, refreshLibrary]);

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
          void refreshLibrary();
        } else if (updated.status === 'failed') {
          clearInterval(interval);
          setErrorMsg(updated.error || 'Generování tratě selhalo.');
        }
      } catch {
        // retry on next tick
      }
    }, 650);

    return () => clearInterval(interval);
  }, [job?.id, job?.status, refreshLibrary]);

  const applyPreset = (preset: LocationPreset) => {
    setMode(preset.mode);
    setTrackName(preset.label);
    setCountry(preset.country);
    setCity(preset.city);
    setErrorMsg(null);
    setActiveTab('map');
    setShowPresetsMenu(false);

    if (preset.mode === 'freeroam') {
      setPolygon([]);
      setSpawnPoint(null);
      setFreeBounds(preset.bounds ?? null);
    } else {
      setWaypoints(preset.waypoints ?? []);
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
  };

  const handleGenerate = async () => {
    setErrorMsg(null);
    setInstallBanner(null);
    if (!effectiveBounds) {
      setErrorMsg(
        mode === 'freeroam'
          ? 'Vyber oblast na mapě (klikni 2 rohy, použij Polygon nebo „Vybrat aktuální výřez“).'
          : 'Naklikej na mapu alespoň 2 body trasy.'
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

  const handleInstallSlugToAc = async (slug: string, displayName: string) => {
    if (!desktopSettings?.acInstallDir) {
      setShowSettingsModal(true);
      return;
    }
    setInstallingSlug(slug);
    setInstallBanner(null);
    try {
      await installTrackToAc(slug);
      await refreshLibrary();
      setInstallBanner({
        kind: 'ok',
        text: `Trať „${displayName}“ byla nainstalována přímo do Assetto Corsa.`,
      });
    } catch (err) {
      setInstallBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Instalace do Assetto Corsa selhala.',
      });
    } finally {
      setInstallingSlug(null);
    }
  };

  const handleExportCurrentZip = async (slug: string, jobId?: string) => {
    if (desktop) {
      try {
        const res = await desktop.exportTrackZip(slug);
        if (res.saved && res.path) {
          setInstallBanner({ kind: 'ok', text: `ZIP exportován do ${res.path}` });
        }
      } catch (err) {
        setInstallBanner({
          kind: 'err',
          text: err instanceof Error ? err.message : 'Export ZIP selhal.',
        });
      }
    } else if (jobId) {
      window.location.href = getDownloadUrl(jobId);
    }
  };

  const activePreviewInstalled = useMemo(() => {
    if (!preview) return false;
    return savedTracks.some((t) => t.slug === preview.slug && t.installedInAc);
  }, [preview, savedTracks]);

  const activeJobInstalled = useMemo(() => {
    if (!job?.slug) return false;
    return savedTracks.some((t) => t.slug === job.slug && t.installedInAc);
  }, [job?.slug, savedTracks]);

  const isGenerating = job?.status === 'queued' || job?.status === 'running';
  const canGenerate =
    !isGenerating &&
    effectiveBounds !== null &&
    (mode === 'freeroam' || waypoints.length >= 2);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#08090C] text-[#E8ECF2] overflow-hidden select-none">
      {/* CUSTOM DESKTOP TITLEBAR (Frameless Electron drag bar + main workspace tabs) */}
      <header className="h-11 shrink-0 border-b border-[#232836] ts-carbon-bar flex items-center justify-between gap-3 pl-3.5 pr-0 relative z-[1600] ts-drag-region">
        <div className="flex items-center gap-4 ts-no-drag">
          <BrandLogo version={updateStatus?.currentVersion} />

          {/* Primary Workstation Views */}
          <nav className="flex items-center bg-[#08090C] border border-[#232836] rounded-md p-0.5">
            <button
              type="button"
              onClick={() => {
                setShowPresetsMenu(false);
                setActiveTab('map');
              }}
              className={`px-3 py-1 rounded text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'map'
                  ? 'bg-[#1A1F2C] text-white'
                  : 'text-[#8A93A5] hover:text-[#E8ECF2]'
              }`}
            >
              <MapIcon className={`w-3.5 h-3.5 ${activeTab === 'map' ? 'text-[#FF4D1A]' : 'text-[#6E788B]'}`} />
              Editor mapy
            </button>
            <button
              type="button"
              disabled={!preview}
              onClick={() => {
                setShowPresetsMenu(false);
                setActiveTab('preview');
              }}
              className={`px-3 py-1 rounded text-xs font-semibold flex items-center gap-1.5 transition ${
                !preview
                  ? 'text-[#4B5365] cursor-not-allowed'
                  : activeTab === 'preview'
                  ? 'bg-[#1A1F2C] text-white cursor-pointer'
                  : 'text-[#8A93A5] hover:text-[#E8ECF2] cursor-pointer'
              }`}
            >
              <Box className={`w-3.5 h-3.5 ${activeTab === 'preview' ? 'text-[#FF4D1A]' : 'text-[#6E788B]'}`} />
              3D Náhled
              {preview && <span className="w-1.5 h-1.5 rounded-full bg-[#16C784]" />}
            </button>
            <button
              type="button"
              onClick={() => {
                setShowPresetsMenu(false);
                setActiveTab('library');
                void refreshLibrary();
              }}
              className={`px-3 py-1 rounded text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                activeTab === 'library'
                  ? 'bg-[#1A1F2C] text-white'
                  : 'text-[#8A93A5] hover:text-[#E8ECF2]'
              }`}
            >
              <FolderKanban className={`w-3.5 h-3.5 ${activeTab === 'library' ? 'text-[#FF4D1A]' : 'text-[#6E788B]'}`} />
              Moje tratě
              <span className="px-1.5 py-0.2 bg-[#11141B] border border-[#262D3F] rounded text-[10px] font-mono text-[#AEB6C4]">
                {savedTracks.length}
              </span>
            </button>
          </nav>
        </div>

        {/* Right: Quick Presets + Assetto Corsa status + Native Windows controls */}
        <div className="flex items-center gap-2 ts-no-drag h-full">
          {/* Quick Presets Dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowPresetsMenu((v) => !v)}
              className="px-2.5 py-1 bg-[#11141B] hover:bg-[#191E2A] border border-[#232836] rounded-md text-xs text-[#C6CDD9] hover:text-white flex items-center gap-1.5 cursor-pointer"
            >
              <span>Rychlé lokality</span>
              <ChevronDown className="w-3.5 h-3.5 text-[#6E788B]" />
            </button>
            {showPresetsMenu && (
              <div className="absolute right-0 mt-1.5 w-64 bg-[#10131A] border border-[#252B3B] rounded-md shadow-2xl overflow-hidden z-[1500] divide-y divide-[#1C212E]">
                {LOCATION_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyPreset(p)}
                    className="w-full px-3 py-2 text-left hover:bg-[#191E2B] transition cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#E8ECF2]">{p.label}</span>
                      <span className="text-[10px] font-mono text-[#8A93A5]">
                        {p.mode === 'rally' ? 'Rally' : p.mode === 'circuit' ? 'Okruh' : 'Free Roam'}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#7B8498] truncate mt-0.5">{p.subtitle}</div>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Assetto Corsa connection indicator */}
          <button
            type="button"
            onClick={() => setShowSettingsModal(true)}
            title={
              desktopSettings?.acInstallDir
                ? `Assetto Corsa: ${desktopSettings.acInstallDir}`
                : 'Nastavit instalační složku Assetto Corsa'
            }
            className={`px-2.5 py-1 rounded-md border text-xs font-medium flex items-center gap-1.5 cursor-pointer transition ${
              desktopSettings?.acInstallDir
                ? 'bg-[#11141B] hover:bg-[#191E2A] border-[#232836] text-[#D2D8E4]'
                : 'bg-[#FF4D1A]/12 hover:bg-[#FF4D1A]/20 border-[#FF4D1A]/40 text-[#FFB49D]'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                desktopSettings?.acInstallDir ? 'bg-[#16C784]' : 'bg-[#FF4D1A]'
              }`}
            />
            <span className="hidden sm:inline">
              {desktopSettings?.acInstallDir ? 'Assetto Corsa' : 'Nastavit AC'}
            </span>
            <Settings2 className="w-3.5 h-3.5 text-[#8A93A5]" />
          </button>

          {/* Native Frameless Window Controls (Electron desktop mode only) */}
          {desktop ? (
            <div className="flex items-center h-full ml-1 border-l border-[#232836]">
              <button
                type="button"
                onClick={() => void desktop.minimize()}
                title="Minimalizovat"
                className="w-11 h-full flex items-center justify-center text-[#8A93A5] hover:text-white hover:bg-[#1A1F2C] transition cursor-pointer"
              >
                <Minus className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => void desktop.maximizeToggle()}
                title={isMaximized ? 'Obnovit okno' : 'Maximalizovat'}
                className="w-11 h-full flex items-center justify-center text-[#8A93A5] hover:text-white hover:bg-[#1A1F2C] transition cursor-pointer"
              >
                {isMaximized ? (
                  <Minimize2 className="w-3.5 h-3.5" />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={() => void desktop.close()}
                title="Zavřít"
                className="w-11 h-full flex items-center justify-center text-[#8A93A5] hover:text-white hover:bg-[#E11D48] transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="w-2" />
          )}
        </div>
      </header>

      {/* Auto-Update Notification Strip (appears only when an update is available/downloading/ready) */}
      {desktop && (
        <UpdateBanner
          status={updateStatus}
          dismissed={updateBannerDismissed}
          onDismiss={() => setUpdateBannerDismissed(true)}
          onDownload={() => void desktop.downloadUpdate()}
          onInstallNow={() => void desktop.installUpdateNow()}
        />
      )}

      {/* BODY */}
      <div className="flex-1 flex min-h-0">
        {/* LEFT RAIL — shown in Editor & 3D Preview; hidden in My Tracks library for full-width catalog */}
        {activeTab !== 'library' && (
          <aside className="w-[356px] shrink-0 border-r border-[#232836] bg-[#0D1017] flex flex-col min-h-0">
            <div className="flex-1 overflow-y-auto p-4 pb-8 space-y-5">
              {/* 1. Track Mode */}
              <section>
                <div className="text-xs font-semibold text-[#AEB6C4] mb-2">Režim tratě</div>
                <div className="grid grid-cols-3 gap-1.5">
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
                        className={`p-2.5 rounded-md border text-left transition cursor-pointer ${
                          active
                            ? 'bg-[#FF4D1A]/12 border-[#FF4D1A] text-white'
                            : 'bg-[#10131A] border-[#232836] text-[#8A93A5] hover:border-[#343C50] hover:text-[#E8ECF2]'
                        }`}
                      >
                        <Icon className={`w-4 h-4 mb-1.5 ${active ? 'text-[#FF4D1A]' : 'text-[#6E788B]'}`} />
                        <div className="text-xs font-bold leading-tight">{m.label}</div>
                        <div className="text-[10px] text-[#7B8498] mt-0.5">{m.desc}</div>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* 2. Selection / Routing Controls */}
              <section className="bg-[#10131A] border border-[#232836] rounded-md p-3 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[#C6CDD9]">
                    {mode === 'freeroam' ? 'Výběr oblasti' : 'Trasa na mapě'}
                  </span>
                  {snapping && (
                    <span className="flex items-center gap-1 text-[11px] text-[#FF4D1A]">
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
                            className={`py-1.5 px-2 rounded text-[11px] font-semibold flex items-center justify-center gap-1.5 border transition cursor-pointer ${
                              freeRoamTool === t.id
                                ? 'bg-[#1A1F2C] border-[#FF4D1A] text-white'
                                : 'bg-[#08090C] border-[#232836] text-[#8A93A5] hover:text-[#E8ECF2]'
                            }`}
                          >
                            <Icon className={`w-3.5 h-3.5 ${freeRoamTool === t.id ? 'text-[#FF4D1A]' : ''}`} />
                            {t.label}
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#8A93A5]">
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
                            className="p-1.5 rounded bg-[#171B24] hover:bg-[#232938] text-[#C6CDD9] cursor-pointer"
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
                          className="p-1.5 rounded bg-[#171B24] hover:bg-[#E11D48]/20 hover:text-[#FDA4AF] text-[#8A93A5] cursor-pointer"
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
                      <span className="text-[#AEB6C4] font-mono">
                        Bodů: <strong className="text-white">{waypoints.length}</strong>
                        {routeDistanceMeters > 0 && (
                          <span className="text-[#FF4D1A] ml-2 font-semibold">
                            {(routeDistanceMeters / 1000).toFixed(2)} km
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setWaypoints((w) => w.slice(0, -1))}
                          disabled={waypoints.length === 0}
                          className="px-2 py-1 rounded bg-[#171B24] hover:bg-[#232938] disabled:opacity-40 text-[#D2D8E4] text-[11px] flex items-center gap-1 cursor-pointer"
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
                          className="px-2 py-1 rounded bg-[#171B24] hover:bg-[#E11D48]/20 hover:text-[#FDA4AF] disabled:opacity-40 text-[#D2D8E4] text-[11px] flex items-center gap-1 cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" /> Smazat
                        </button>
                      </div>
                    </div>

                    {mode === 'circuit' && waypoints.length === 2 && (
                      <div className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-2.5 py-1.5">
                        Přidej alespoň 3. bod mimo původní trasu, aby se okruh uzavřel dokola.
                      </div>
                    )}

                    <label className="flex items-center justify-between text-xs text-[#C6CDD9] cursor-pointer">
                      <span>Přichytávat trasu k silnicím (OSRM)</span>
                      <input
                        type="checkbox"
                        checked={snapToRoads}
                        onChange={(e) => setSnapToRoads(e.target.checked)}
                        className="accent-[#FF4D1A] w-4 h-4 rounded"
                      />
                    </label>

                    <div>
                      <div className="flex justify-between text-[11px] text-[#8A93A5] mb-1">
                        <span>Okolní terén kolem trasy</span>
                        <span className="text-[#E8ECF2] font-mono tabular-nums">{corridorPadding} m</span>
                      </div>
                      <input
                        type="range"
                        min={100}
                        max={500}
                        step={20}
                        value={corridorPadding}
                        onChange={(e) => setCorridorPadding(Number(e.target.value))}
                        className="w-full accent-[#FF4D1A]"
                      />
                    </div>
                  </>
                )}
              </section>

              {/* 3. Track Parameters */}
              <section className="space-y-3">
                <div className="text-xs font-semibold text-[#AEB6C4]">Parametry tratě</div>

                <div>
                  <label className="block text-[11px] text-[#8A93A5] mb-1">Název v Assetto Corsa</label>
                  <input
                    type="text"
                    value={trackName}
                    onChange={(e) => setTrackName(e.target.value)}
                    placeholder="Např. Bunč RZ nebo Okruh Brno"
                    className="w-full px-3 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs text-white focus:outline-none focus:border-[#FF4D1A]"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-[#8A93A5] mb-1">Charakter &amp; biom prostředí</label>
                  <select
                    value={options.style || 'auto'}
                    onChange={(e) =>
                      setOptions((o) => ({
                        ...o,
                        style: e.target.value as TrackStyle,
                      }))
                    }
                    className="w-full px-2.5 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs text-[#E8ECF2] focus:outline-none focus:border-[#FF4D1A]"
                  >
                    <option value="auto">Automaticky podle GPS a lokality</option>
                    <option value="central_europe">Česko / Střední Evropa (vesnice &amp; lesy)</option>
                    <option value="alpine">Alpy / Horský průsmyk (skály &amp; smrky)</option>
                    <option value="mediterranean">Středomoří / Jih (terakota &amp; slunný asfalt)</option>
                    <option value="japan_touge">Japonsko / Touge (žluté čáry &amp; cedry)</option>
                    <option value="urban">Město / Okruh (pruhy, chodníky &amp; lampy)</option>
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[11px] text-[#8A93A5] mb-1">Detail terénu</label>
                    <select
                      value={options.terrainResolution}
                      onChange={(e) =>
                        setOptions((o) => ({
                          ...o,
                          terrainResolution: e.target.value as TrackOptions['terrainResolution'],
                        }))
                      }
                      className="w-full px-2.5 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs text-[#E8ECF2] focus:outline-none focus:border-[#FF4D1A]"
                    >
                      <option value="low">Rychlý (10 m)</option>
                      <option value="medium">Vyvážený (6,5 m)</option>
                      <option value="high">Vysoký (4,5 m)</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#8A93A5] mb-1">Počet pitboxů</label>
                    <select
                      value={options.pitBoxes}
                      onChange={(e) => setOptions((o) => ({ ...o, pitBoxes: Number(e.target.value) }))}
                      className="w-full px-2.5 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs text-[#E8ECF2] focus:outline-none focus:border-[#FF4D1A]"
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
                  <div className="flex justify-between text-[11px] text-[#8A93A5] mb-1">
                    <span>Šířka silnic</span>
                    <span className="text-[#E8ECF2] font-mono tabular-nums">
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
                    className="w-full accent-[#FF4D1A]"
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
                      className="flex items-center justify-between text-xs text-[#C6CDD9] cursor-pointer hover:text-white"
                    >
                      <span>{item.label}</span>
                      <input
                        type="checkbox"
                        checked={options[item.key]}
                        onChange={(e) => setOptions((o) => ({ ...o, [item.key]: e.target.checked }))}
                        className="accent-[#FF4D1A] w-4 h-4 rounded"
                      />
                    </label>
                  ))}
                </div>
              </section>

              {/* Telemetry Estimate Strip */}
              {estimate && (
                <div className="bg-[#10131A] border border-[#232836] rounded-md p-3 text-xs space-y-1.5 font-mono">
                  <div className="flex justify-between text-[#8A93A5] tabular-nums">
                    <span>Plocha mapy</span>
                    <strong className="text-[#E8ECF2]">
                      {estimate.areaKm2.toFixed(2)} km² ({estimate.widthMeters}×{estimate.heightMeters} m)
                    </strong>
                  </div>
                  <div className="flex justify-between text-[#8A93A5] tabular-nums">
                    <span>Odhad času</span>
                    <strong className="text-[#FF4D1A]">~{estimate.estimatedSeconds} s</strong>
                  </div>
                  {estimate.warning && (
                    <div className="flex items-start gap-1.5 text-[11px] font-sans text-amber-300 pt-1">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{estimate.warning}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Install banner / Error alert */}
              {installBanner && (
                <div
                  className={`p-3 rounded-md border text-xs flex items-start justify-between gap-2 ${
                    installBanner.kind === 'ok'
                      ? 'bg-[#16C784]/12 border-[#16C784]/40 text-[#9CF2CF]'
                      : 'bg-[#E11D48]/12 border-[#E11D48]/40 text-[#FDA4AF]'
                  }`}
                >
                  <span>{installBanner.text}</span>
                  {installBanner.kind === 'ok' && desktop && (
                    <button
                      type="button"
                      onClick={() => void desktop.launchContentManager()}
                      className="shrink-0 px-2 py-1 bg-[#16C784] text-[#05140D] font-bold rounded text-[11px] flex items-center gap-1 cursor-pointer"
                    >
                      <Play className="w-3 h-3" /> CM
                    </button>
                  )}
                </div>
              )}

              {errorMsg && (
                <div className="p-3 bg-[#E11D48]/12 border border-[#E11D48]/40 rounded-md text-xs text-[#FDA4AF] flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[#E11D48]" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {/* Live Build Progress / Completed Card */}
              {job && (
                <div className="bg-[#10131A] border border-[#232836] rounded-md p-3 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2 font-semibold">
                      {job.status === 'completed' ? (
                        <CheckCircle2 className="w-4 h-4 text-[#16C784]" />
                      ) : job.status === 'failed' ? (
                        <AlertTriangle className="w-4 h-4 text-[#E11D48]" />
                      ) : (
                        <Loader2 className="w-4 h-4 text-[#FF4D1A] animate-spin" />
                      )}
                      <span className="truncate max-w-[215px]">{job.stage}</span>
                    </div>
                    <span className="text-[11px] font-mono text-[#8A93A5]">{job.progress}%</span>
                  </div>

                  <div className="w-full h-1.5 bg-[#1B202C] rounded-sm overflow-hidden">
                    <div
                      className={`h-full transition-all duration-300 ${
                        job.status === 'completed'
                          ? 'bg-[#16C784]'
                          : job.status === 'failed'
                          ? 'bg-[#E11D48]'
                          : 'bg-[#FF4D1A]'
                      }`}
                      style={{ width: `${job.progress}%` }}
                    />
                  </div>

                  {job.logs.length > 0 && (
                    <div className="max-h-24 overflow-y-auto bg-[#08090C] border border-[#1B202C] rounded p-2 font-mono text-[10px] text-[#8A93A5] space-y-0.5">
                      {job.logs.slice(-6).map((l, idx) => (
                        <div key={idx} className="truncate">
                          {l}
                        </div>
                      ))}
                    </div>
                  )}

                  {job.status === 'completed' && job.slug && (
                    <div className="space-y-1.5 pt-1">
                      <button
                        type="button"
                        disabled={installingSlug === job.slug}
                        onClick={() => void handleInstallSlugToAc(job.slug!, job.trackName)}
                        className={`w-full py-2 px-3 font-bold text-xs rounded-md flex items-center justify-center gap-1.5 transition cursor-pointer disabled:opacity-60 ${
                          activeJobInstalled
                            ? 'bg-[#171B24] border border-[#16C784]/50 text-[#16C784]'
                            : 'bg-[#16C784] hover:bg-[#19DC92] text-[#05140D]'
                        }`}
                      >
                        {installingSlug === job.slug ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : activeJobInstalled ? (
                          <CheckCircle2 className="w-3.5 h-3.5" />
                        ) : (
                          <HardDriveDownload className="w-3.5 h-3.5" />
                        )}
                        {activeJobInstalled ? 'Nainstalováno v Assetto Corsa' : 'Nainstalovat do Assetto Corsa'}
                      </button>

                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => void handleExportCurrentZip(job.slug!, job.id)}
                          className="flex-1 py-1.5 px-2.5 bg-[#171B24] hover:bg-[#232938] border border-[#2C3344] text-[#E8ECF2] font-semibold text-xs rounded-md flex items-center justify-center gap-1.5 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5 text-[#FF4D1A]" />
                          Exportovat .ZIP
                        </button>
                        {preview && activeTab !== 'preview' && (
                          <button
                            type="button"
                            onClick={() => setActiveTab('preview')}
                            className="py-1.5 px-3 bg-[#171B24] hover:bg-[#232938] border border-[#2C3344] text-[#E8ECF2] text-xs font-semibold rounded-md flex items-center gap-1 cursor-pointer"
                          >
                            3D <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Sticky Primary Action Footer */}
            <div className="p-3.5 border-t border-[#232836] bg-[#0B0D13]">
              <button
                type="button"
                disabled={!canGenerate}
                onClick={() => void handleGenerate()}
                className={`w-full py-2.5 px-4 rounded-md font-bold text-sm flex items-center justify-center gap-2 transition ${
                  canGenerate
                    ? 'bg-[#FF4D1A] hover:bg-[#FF6233] text-white cursor-pointer'
                    : 'bg-[#171B24] text-[#5B6477] cursor-not-allowed'
                }`}
              >
                {isGenerating ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Kompiluji trať...
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4" />
                    Vytvořit trať pro Assetto Corsa
                  </>
                )}
              </button>
            </div>
          </aside>
        )}

        {/* MAIN WORKSPACE — keep MapEditor persistently mounted so Leaflet never drops tiles! */}
        <main className="flex-1 relative min-w-0 min-h-0 isolate z-0">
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
              <Track3DPreview
                preview={preview}
                isInstalledInAc={activePreviewInstalled}
                installingToAc={installingSlug === preview.slug}
                onInstallToAc={() => void handleInstallSlugToAc(preview.slug, preview.trackName)}
                onExportZip={() => void handleExportCurrentZip(preview.slug, preview.jobId)}
              />
            </div>
          )}

          {activeTab === 'library' && (
            <MyTracksView
              tracks={savedTracks}
              loading={loadingLibrary}
              settings={desktopSettings}
              onRefresh={refreshLibrary}
              onOpenSettings={() => setShowSettingsModal(true)}
              onCreateNew={() => setActiveTab('map')}
            />
          )}
        </main>
      </div>

      {/* Assetto Corsa Settings Modal */}
      {showSettingsModal && (
        <AcSettingsModal
          settings={desktopSettings}
          updateStatus={updateStatus}
          onClose={() => setShowSettingsModal(false)}
          onUpdated={(next) => {
            setDesktopSettings(next);
            void refreshLibrary();
          }}
        />
      )}
    </div>
  );
}
