import React, { useState } from 'react';
import {
  CheckCircle2,
  FolderOpen,
  HardDrive,
  Play,
  Settings2,
  AlertTriangle,
  X,
  RefreshCw,
  ArrowDownToLine,
  RotateCw,
  ExternalLink,
} from 'lucide-react';
import { DesktopSettings, UpdateStatus } from '../../shared/types';
import { saveDesktopSettings } from '../api';
import { getDesktopApi } from '../desktop';

interface AcSettingsModalProps {
  settings: DesktopSettings | null;
  updateStatus: UpdateStatus | null;
  onClose: () => void;
  onUpdated: (next: DesktopSettings) => void;
}

export const AcSettingsModal: React.FC<AcSettingsModalProps> = ({
  settings,
  updateStatus,
  onClose,
  onUpdated,
}) => {
  const desktop = getDesktopApi();
  const [acPathInput, setAcPathInput] = useState(settings?.acInstallDir ?? '');
  const [cmPathInput, setCmPathInput] = useState(settings?.contentManagerPath ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const handleBrowseAc = async () => {
    if (!desktop) return;
    setError(null);
    setInfo(null);
    try {
      const updated = await desktop.pickAcFolder();
      if (updated) {
        setAcPathInput(updated.acInstallDir ?? '');
        onUpdated(updated);
        setInfo('Složka Assetto Corsa byla uložena.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Nepodařilo se vybrat složku Assetto Corsa.');
    }
  };

  const handleBrowseCm = async () => {
    if (!desktop) return;
    setError(null);
    setInfo(null);
    try {
      const updated = await desktop.pickContentManagerExe();
      if (updated) {
        setCmPathInput(updated.contentManagerPath ?? '');
        onUpdated(updated);
        setInfo('Cesta ke Content Manageru byla uložena.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Nepodařilo se vybrat Content Manager.');
    }
  };

  const handleManualSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setInfo(null);
    try {
      const updated = await saveDesktopSettings({
        acInstallDir: acPathInput.trim() || null,
        contentManagerPath: cmPathInput.trim() || null,
      });
      onUpdated(updated);
      setInfo('Nastavení bylo uloženo.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Uložení selhalo.');
    } finally {
      setSaving(false);
    }
  };

  const handleLaunchCm = async () => {
    if (!desktop) return;
    setError(null);
    const res = await desktop.launchContentManager();
    if (!res.launched && res.error) setError(res.error);
  };

  return (
    <div className="fixed inset-0 z-[2000] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#10131A] border border-[#252B3B] rounded-lg shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#232836] flex items-center justify-between bg-[#0B0D13]">
          <div className="flex items-center gap-2.5">
            <Settings2 className="w-4 h-4 text-[#FF4D1A]" />
            <h2 className="text-sm font-bold text-[#E8ECF2]">Nastavení Assetto Corsa &amp; úložiště</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-[#8A93A5] hover:text-white rounded hover:bg-[#1A1F2B] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleManualSave} className="p-5 space-y-4">
          {/* Status banner */}
          <div
            className={`px-3.5 py-2.5 rounded-md border text-xs flex items-center justify-between gap-3 ${
              settings?.acInstallDir
                ? 'bg-[#16C784]/10 border-[#16C784]/30 text-[#9CF2CF]'
                : 'bg-[#FF4D1A]/10 border-[#FF4D1A]/35 text-[#FFB49D]'
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {settings?.acInstallDir ? (
                <CheckCircle2 className="w-4 h-4 text-[#16C784] shrink-0" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-[#FF4D1A] shrink-0" />
              )}
              <span className="truncate">
                {settings?.acInstallDir
                  ? settings.acDetectedAuto
                    ? 'Assetto Corsa detekováno automaticky — 1-klik instalace je připravena.'
                    : 'Assetto Corsa propojeno — 1-klik instalace je připravena.'
                  : 'Assetto Corsa nebylo nalezeno automaticky. Vyber instalační složku hry níže.'}
              </span>
            </div>
            {desktop && settings?.acInstallDir && (
              <button
                type="button"
                onClick={() => desktop.openAcTracksFolder()}
                className="shrink-0 px-2.5 py-1 bg-[#171B24] hover:bg-[#222836] border border-[#2C3344] text-[#E8ECF2] rounded text-[11px] font-medium cursor-pointer"
              >
                Otevřít tracks
              </button>
            )}
          </div>

          {/* AC Folder */}
          <div>
            <label className="block text-xs font-semibold text-[#C6CDD9] mb-1.5">
              Instalační složka Assetto Corsa
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={acPathInput}
                onChange={(e) => setAcPathInput(e.target.value)}
                placeholder="C:\Program Files (x86)\Steam\steamapps\common\assettocorsa"
                className="flex-1 px-3 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs font-mono text-[#E8ECF2] focus:outline-none focus:border-[#FF4D1A]"
              />
              {desktop && (
                <button
                  type="button"
                  onClick={handleBrowseAc}
                  className="px-3 py-2 bg-[#1A1F2B] hover:bg-[#242B3B] border border-[#2B3245] rounded-md text-xs font-semibold text-[#E8ECF2] flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#FF4D1A]" />
                  Vybrat
                </button>
              )}
            </div>
            <p className="mt-1 text-[11px] text-[#7B8498]">
              TarmacStudio rozbalí tratě přímo do <code className="text-[#AEB6C4]">content\tracks\&lt;nazev&gt;</code>.
            </p>
          </div>

          {/* Content Manager EXE */}
          <div>
            <label className="block text-xs font-semibold text-[#C6CDD9] mb-1.5">
              Content Manager (volitelné, pro přímé spuštění)
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                value={cmPathInput}
                onChange={(e) => setCmPathInput(e.target.value)}
                placeholder="C:\Users\...\Content Manager.exe"
                className="flex-1 px-3 py-2 bg-[#08090C] border border-[#232836] rounded-md text-xs font-mono text-[#E8ECF2] focus:outline-none focus:border-[#FF4D1A]"
              />
              {desktop && (
                <button
                  type="button"
                  onClick={handleBrowseCm}
                  className="px-3 py-2 bg-[#1A1F2B] hover:bg-[#242B3B] border border-[#2B3245] rounded-md text-xs font-semibold text-[#E8ECF2] flex items-center gap-1.5 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#8A93A5]" />
                  Najít .exe
                </button>
              )}
            </div>
          </div>

          {/* Local library folder info */}
          {settings?.tracksOutputDir && (
            <div className="px-3 py-2.5 bg-[#0B0D13] border border-[#1E2330] rounded-md flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <HardDrive className="w-4 h-4 text-[#6E788B] shrink-0" />
                <div className="min-w-0">
                  <div className="text-[11px] text-[#8A93A5]">Knihovna vygenerovaných balíčků (.ZIP)</div>
                  <div className="text-xs font-mono text-[#C6CDD9] truncate">{settings.tracksOutputDir}</div>
                </div>
              </div>
              {desktop && (
                <button
                  type="button"
                  onClick={() => desktop.openTracksFolder()}
                  className="shrink-0 px-2.5 py-1.5 bg-[#171B24] hover:bg-[#222836] border border-[#2C3344] text-[#E8ECF2] rounded text-[11px] font-medium cursor-pointer"
                >
                  Otevřít složku
                </button>
              )}
            </div>
          )}

          {/* Auto-Updater & Version Block */}
          <div className="px-3 py-2.5 bg-[#0B0D13] border border-[#1E2330] rounded-md space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-[#E8ECF2]">
                  TarmacStudio <span className="font-mono text-[#FF4D1A]">v{updateStatus?.currentVersion || __APP_VERSION__}</span>
                </div>
                <div className="text-[11px] text-[#8A93A5] mt-0.5">
                  {updateStatus?.message || 'Automatické aktualizace jsou napojené na GitHub Releases.'}
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {desktop && updateStatus?.state === 'available' && (
                  <button
                    type="button"
                    onClick={() => void desktop.downloadUpdate()}
                    className="px-2.5 py-1.5 bg-[#FF4D1A] hover:bg-[#FF6233] text-white rounded text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <ArrowDownToLine className="w-3 h-3" />
                    Stáhnout v{updateStatus.availableVersion}
                  </button>
                )}
                {desktop && updateStatus?.state === 'downloaded' && (
                  <button
                    type="button"
                    onClick={() => void desktop.installUpdateNow()}
                    className="px-2.5 py-1.5 bg-[#16C784] hover:bg-[#19DC92] text-[#05140D] rounded text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCw className="w-3 h-3" />
                    Instalovat teď
                  </button>
                )}
                {desktop && updateStatus?.state !== 'downloading' && (
                  <button
                    type="button"
                    disabled={updateStatus?.state === 'checking'}
                    onClick={() => void desktop.checkForUpdates()}
                    className="px-2.5 py-1.5 bg-[#171B24] hover:bg-[#222836] border border-[#2C3344] text-[#E8ECF2] rounded text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3 h-3 ${updateStatus?.state === 'checking' ? 'animate-spin text-[#FF4D1A]' : ''}`} />
                    Zkontrolovat
                  </button>
                )}
                {desktop && (
                  <button
                    type="button"
                    onClick={() => void desktop.openReleasesPage()}
                    title="Otevřít GitHub Releases"
                    className="p-1.5 bg-[#171B24] hover:bg-[#222836] border border-[#2C3344] text-[#8A93A5] hover:text-white rounded cursor-pointer"
                  >
                    <ExternalLink className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {error && (
            <div className="px-3 py-2 bg-[#E11D48]/12 border border-[#E11D48]/40 rounded-md text-xs text-[#FDA4AF]">
              {error}
            </div>
          )}
          {info && (
            <div className="px-3 py-2 bg-[#16C784]/12 border border-[#16C784]/40 rounded-md text-xs text-[#86EFAC]">
              {info}
            </div>
          )}

          {/* Footer actions */}
          <div className="pt-2 border-t border-[#232836] flex items-center justify-between gap-2">
            <div>
              {desktop && (settings?.contentManagerPath || settings?.acInstallDir) && (
                <button
                  type="button"
                  onClick={handleLaunchCm}
                  className="px-3 py-2 bg-[#171B24] hover:bg-[#222836] border border-[#2B3245] text-[#E8ECF2] text-xs font-semibold rounded-md flex items-center gap-1.5 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 text-[#16C784]" />
                  Spustit Content Manager
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-2 text-xs font-medium text-[#8A93A5] hover:text-white cursor-pointer"
              >
                Zavřít
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 bg-[#FF4D1A] hover:bg-[#FF6233] disabled:opacity-50 text-white text-xs font-bold rounded-md cursor-pointer"
              >
                {saving ? 'Ukládám...' : 'Uložit cesty'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
