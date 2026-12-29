import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Compass,
  Download,
  FolderOpen,
  HardDriveDownload,
  Loader2,
  MapPin,
  Mountain,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Settings2,
  Trash2,
  Unlink,
} from 'lucide-react';
import { DesktopSettings, SavedTrackItem, TrackMode } from '../../shared/types';
import {
  deleteSavedTrack,
  getTrackZipDownloadUrl,
  installTrackToAc,
  uninstallTrackFromAc,
} from '../api';
import { getDesktopApi } from '../desktop';

interface MyTracksViewProps {
  tracks: SavedTrackItem[];
  loading: boolean;
  settings: DesktopSettings | null;
  onRefresh: () => Promise<void>;
  onOpenSettings: () => void;
  onCreateNew: () => void;
}

type FilterId = 'all' | TrackMode | 'installed';

export const MyTracksView: React.FC<MyTracksViewProps> = ({
  tracks,
  loading,
  settings,
  onRefresh,
  onOpenSettings,
  onCreateNew,
}) => {
  const desktop = getDesktopApi();
  const [filter, setFilter] = useState<FilterId>('all');
  const [query, setQuery] = useState('');
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const installedCount = useMemo(() => tracks.filter((t) => t.installedInAc).length, [tracks]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tracks.filter((t) => {
      if (filter === 'installed' && !t.installedInAc) return false;
      if (filter !== 'all' && filter !== 'installed' && t.mode !== filter) return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.city.toLowerCase().includes(q) ||
        t.country.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q)
      );
    });
  }, [tracks, filter, query]);

  const showToast = (kind: 'ok' | 'err', text: string) => {
    setToast({ kind, text });
    setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  };

  const handleInstall = async (track: SavedTrackItem) => {
    if (!settings?.acInstallDir) {
      onOpenSettings();
      return;
    }
    setBusySlug(track.slug);
    try {
      await installTrackToAc(track.zipName);
      await onRefresh();
      showToast('ok', `Trať „${track.name}“ byla nainstalována do Assetto Corsa.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Instalace selhala.');
    } finally {
      setBusySlug(null);
    }
  };

  const handleUninstall = async (track: SavedTrackItem) => {
    setBusySlug(track.slug);
    try {
      await uninstallTrackFromAc(track.slug);
      await onRefresh();
      showToast('ok', `Trať „${track.name}“ byla odebrána ze složky Assetto Corsa.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Odinstalace selhala.');
    } finally {
      setBusySlug(null);
    }
  };

  const handleExportZip = async (track: SavedTrackItem) => {
    if (desktop) {
      try {
        const res = await desktop.exportTrackZip(track.zipName);
        if (res.saved && res.path) {
          showToast('ok', `ZIP uložen do ${res.path}`);
        }
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : 'Export ZIP selhal.');
      }
    } else {
      window.location.href = getTrackZipDownloadUrl(track.zipName);
    }
  };

  const handleDelete = async (track: SavedTrackItem) => {
    setBusySlug(track.slug);
    setConfirmDeleteSlug(null);
    try {
      await deleteSavedTrack(track.zipName);
      await onRefresh();
      showToast('ok', `Balíček „${track.name}“ byl odstraněn z knihovny.`);
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : 'Smazání selhalo.');
    } finally {
      setBusySlug(null);
    }
  };

  const handleLaunchCm = async () => {
    if (!desktop) return;
    const res = await desktop.launchContentManager();
    if (!res.launched && res.error) showToast('err', res.error);
  };

  const modeBadge = (m: TrackMode) => {
    if (m === 'rally') {
      return { label: 'Rally / Vrchy', icon: Mountain, cls: 'bg-[#FF4D1A]/15 text-[#FF784E] border-[#FF4D1A]/35' };
    }
    if (m === 'circuit') {
      return { label: 'Okruh', icon: Repeat, cls: 'bg-sky-500/15 text-sky-300 border-sky-500/35' };
    }
    return { label: 'Free Roam', icon: Compass, cls: 'bg-amber-500/15 text-amber-300 border-amber-500/35' };
  };

  return (
    <div className="h-full w-full flex flex-col bg-[#08090C] overflow-hidden">
      {/* Library header strip */}
      <div className="shrink-0 border-b border-[#232836] bg-[#0D1017] ts-telemetry-grid px-6 py-4">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-lg font-bold tracking-tight text-[#E8ECF2]">Knihovna mých tratí</h1>
            <p className="text-xs text-[#8A93A5] mt-0.5 font-mono">
              {tracks.length} uložených tratí · {installedCount} nainstalováno v Assetto Corsa
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {desktop && (
              <>
                <button
                  type="button"
                  onClick={() => desktop.openTracksFolder()}
                  className="px-3 py-1.5 bg-[#151923] hover:bg-[#1E2433] border border-[#262D3F] text-[#D2D8E4] text-xs font-medium rounded-md flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#8A93A5]" />
                  Složka tratí
                </button>
                <button
                  type="button"
                  onClick={handleLaunchCm}
                  className="px-3 py-1.5 bg-[#151923] hover:bg-[#1E2433] border border-[#262D3F] text-[#E8ECF2] text-xs font-semibold rounded-md flex items-center gap-1.5 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-[#16C784]" />
                  Spustit Content Manager
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onOpenSettings}
              className="px-3 py-1.5 bg-[#151923] hover:bg-[#1E2433] border border-[#262D3F] text-[#D2D8E4] text-xs font-medium rounded-md flex items-center gap-1.5 cursor-pointer"
            >
              <Settings2 className="w-3.5 h-3.5 text-[#FF4D1A]" />
              Nastavení AC
            </button>
            <button
              type="button"
              onClick={() => void onRefresh()}
              disabled={loading}
              className="p-1.5 bg-[#151923] hover:bg-[#1E2433] border border-[#262D3F] text-[#AEB6C4] rounded-md cursor-pointer"
              title="Obnovit seznam"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-[#FF4D1A]' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onCreateNew}
              className="px-3.5 py-1.5 bg-[#FF4D1A] hover:bg-[#FF6233] text-white text-xs font-bold rounded-md flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Nová trať
            </button>
          </div>
        </div>

        {/* Filter & search bar */}
        <div className="max-w-7xl mx-auto mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 bg-[#08090C] border border-[#232836] rounded-md p-0.5">
            {[
              { id: 'all' as FilterId, label: 'Vše' },
              { id: 'rally' as FilterId, label: 'Rally / Vrchy' },
              { id: 'circuit' as FilterId, label: 'Okruh' },
              { id: 'freeroam' as FilterId, label: 'Free Roam' },
              { id: 'installed' as FilterId, label: 'V Assetto Corsa' },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`px-3 py-1 rounded text-xs font-medium transition cursor-pointer ${
                  filter === tab.id
                    ? 'bg-[#1B202E] text-white'
                    : 'text-[#8A93A5] hover:text-[#E8ECF2]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-[#6E788B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filtrovat podle názvu nebo města..."
              className="w-full pl-8 pr-3 py-1.5 bg-[#08090C] border border-[#232836] rounded-md text-xs text-[#E8ECF2] placeholder-[#5F687B] focus:outline-none focus:border-[#FF4D1A]"
            />
          </div>
        </div>
      </div>

      {/* Toast message */}
      {toast && (
        <div className="px-6 pt-3 max-w-7xl mx-auto w-full">
          <div
            className={`px-3.5 py-2 rounded-md border text-xs font-medium ${
              toast.kind === 'ok'
                ? 'bg-[#16C784]/12 border-[#16C784]/40 text-[#9CF2CF]'
                : 'bg-[#E11D48]/12 border-[#E11D48]/40 text-[#FDA4AF]'
            }`}
          >
            {toast.text}
          </div>
        </div>
      )}

      {/* Grid body */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="max-w-7xl mx-auto">
          {filtered.length === 0 ? (
            <div className="border border-dashed border-[#262D3F] rounded-lg bg-[#0D1017] py-16 px-6 text-center">
              <p className="text-sm font-semibold text-[#E8ECF2]">
                {tracks.length === 0
                  ? 'Zatím nemáš vygenerovanou žádnou trať.'
                  : 'Žádná trať neodpovídá aktuálnímu filtru.'}
              </p>
              <p className="text-xs text-[#8A93A5] mt-1.5 max-w-md mx-auto">
                Vyber libovolnou silnici nebo město v editoru mapy a vygeneruj hotový mod pro Assetto Corsa během pár sekund.
              </p>
              <button
                type="button"
                onClick={onCreateNew}
                className="mt-4 px-4 py-2 bg-[#FF4D1A] hover:bg-[#FF6233] text-white text-xs font-bold rounded-md inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Otevřít editor mapy
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filtered.map((track) => {
                const badge = modeBadge(track.mode);
                const ModeIcon = badge.icon;
                const isBusy = busySlug === track.slug;
                const isConfirming = confirmDeleteSlug === track.slug;
                const lengthStr =
                  track.lengthMeters >= 1000
                    ? `${(track.lengthMeters / 1000).toFixed(2)} km`
                    : track.lengthMeters > 0
                    ? `${track.lengthMeters} m`
                    : 'Volná mapa';
                const sizeMb = (track.zipSizeBytes / 1024 / 1024).toFixed(1);
                const dateStr = new Date(track.createdAt).toLocaleDateString('cs-CZ', {
                  day: '2-digit',
                  month: '2-digit',
                  year: 'numeric',
                });

                return (
                  <article
                    key={track.zipName}
                    className="bg-[#10131A] border border-[#232836] rounded-lg overflow-hidden flex flex-col"
                  >
                    {/* Preview banner */}
                    <div className="relative h-36 bg-[#0B0D13] overflow-hidden border-b border-[#1E2330]">
                      {track.previewDataUrl ? (
                        <img
                          src={track.previewDataUrl}
                          alt={track.name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-[#3A4358] text-xs font-mono">
                          Bez náhledu
                        </div>
                      )}
                      <div className="absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-[#10131A] to-transparent" />

                      <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold border rounded backdrop-blur-md ${badge.cls}`}
                        >
                          <ModeIcon className="w-3 h-3" />
                          {badge.label}
                        </span>
                      </div>

                      {track.installedInAc && (
                        <div className="absolute top-2.5 right-2.5 inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold bg-[#08090C]/90 border border-[#16C784]/50 text-[#16C784] rounded backdrop-blur-md">
                          <CheckCircle2 className="w-3 h-3" />
                          V Assetto Corsa
                        </div>
                      )}
                    </div>

                    {/* Details */}
                    <div className="p-3.5 flex-1 flex flex-col justify-between gap-3">
                      <div>
                        <div className="flex items-start justify-between gap-2">
                          <h3 className="text-sm font-bold text-[#E8ECF2] truncate" title={track.name}>
                            {track.name}
                          </h3>
                          <span className="text-[11px] font-mono text-[#6E788B] shrink-0">{dateStr}</span>
                        </div>

                        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-[#8A93A5] truncate">
                          <MapPin className="w-3 h-3 text-[#6E788B] shrink-0" />
                          <span className="truncate">
                            {[track.city, track.country].filter(Boolean).join(', ') || track.slug}
                          </span>
                        </div>

                        <div className="mt-2.5 grid grid-cols-3 gap-2 pt-2.5 border-t border-[#1C212E] font-mono text-[11px]">
                          <div>
                            <div className="text-[#646E82] text-[10px]">Délka</div>
                            <div className="text-[#E8ECF2] font-semibold">{lengthStr}</div>
                          </div>
                          <div>
                            <div className="text-[#646E82] text-[10px]">Boxy</div>
                            <div className="text-[#E8ECF2] font-semibold">{track.pitBoxes} aut</div>
                          </div>
                          <div>
                            <div className="text-[#646E82] text-[10px]">Archiv</div>
                            <div className="text-[#E8ECF2] font-semibold">{sizeMb} MB</div>
                          </div>
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-1.5 pt-1">
                        {track.installedInAc ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleUninstall(track)}
                            className="flex-1 py-1.5 px-2.5 bg-[#171B24] hover:bg-[#232938] border border-[#2C3344] text-[#D2D8E4] text-xs font-semibold rounded-md flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <Unlink className="w-3.5 h-3.5 text-[#8A93A5]" />
                            )}
                            Odebrat z AC
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleInstall(track)}
                            className="flex-1 py-1.5 px-2.5 bg-[#16C784] hover:bg-[#19DC92] text-[#05140D] text-xs font-bold rounded-md flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isBusy ? (
                              <Loader2 className="w-3.5 h-3.5 animate-spin" />
                            ) : (
                              <HardDriveDownload className="w-3.5 h-3.5" />
                            )}
                            Nainstalovat do AC
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => void handleExportZip(track)}
                          title="Exportovat .ZIP"
                          className="p-1.5 bg-[#171B24] hover:bg-[#232938] border border-[#2C3344] text-[#C6CDD9] rounded-md cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>

                        {isConfirming ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDelete(track)}
                            className="px-2 py-1.5 bg-[#E11D48] hover:bg-[#F43F5E] text-white text-[11px] font-bold rounded-md cursor-pointer"
                          >
                            Smazat?
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteSlug(track.slug)}
                            title="Odstranit z knihovny"
                            className="p-1.5 bg-[#171B24] hover:bg-[#E11D48]/20 hover:border-[#E11D48]/40 hover:text-[#FDA4AF] border border-[#2C3344] text-[#8A93A5] rounded-md cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
