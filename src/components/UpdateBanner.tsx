import React from 'react';
import { ArrowDownToLine, Loader2, RotateCw, Sparkles, X } from 'lucide-react';
import { UpdateStatus } from '../../shared/types';

interface UpdateBannerProps {
  status: UpdateStatus | null;
  dismissed: boolean;
  onDismiss: () => void;
  onDownload: () => void;
  onInstallNow: () => void;
}

export const UpdateBanner: React.FC<UpdateBannerProps> = ({
  status,
  dismissed,
  onDismiss,
  onDownload,
  onInstallNow,
}) => {
  if (!status || dismissed) return null;
  if (status.state !== 'available' && status.state !== 'downloading' && status.state !== 'downloaded') {
    return null;
  }

  const pct = Math.max(0, Math.min(100, Math.round(status.percent ?? 0)));
  const speedMb =
    status.bytesPerSecond && status.bytesPerSecond > 0
      ? `${(status.bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`
      : null;

  return (
    <div className="shrink-0 border-b border-[#FF4D1A]/35 bg-[#161214] px-4 py-2 flex flex-wrap items-center justify-between gap-3 z-[1500]">
      <div className="flex items-center gap-2.5 text-xs min-w-0">
        {status.state === 'downloading' ? (
          <Loader2 className="w-4 h-4 text-[#FF4D1A] animate-spin shrink-0" />
        ) : (
          <Sparkles className="w-4 h-4 text-[#FF4D1A] shrink-0" />
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <span className="font-semibold text-[#E8ECF2]">
            {status.state === 'available' &&
              `Je dostupná nová verze TarmacStudio v${status.availableVersion}`}
            {status.state === 'downloading' &&
              `Stahuji aktualizaci v${status.availableVersion ?? ''} (${pct} %)${speedMb ? ` · ${speedMb}` : ''}`}
            {status.state === 'downloaded' &&
              `Aktualizace v${status.availableVersion} je připravena k instalaci`}
          </span>

          {status.state === 'downloading' && (
            <div className="w-36 h-1.5 bg-[#242834] rounded-sm overflow-hidden">
              <div
                className="h-full bg-[#FF4D1A] transition-all duration-200"
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2">
        {status.state === 'available' && (
          <button
            type="button"
            onClick={onDownload}
            className="px-3 py-1 bg-[#FF4D1A] hover:bg-[#FF6233] text-white text-xs font-bold rounded flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowDownToLine className="w-3.5 h-3.5" />
            Stáhnout aktualizaci
          </button>
        )}

        {status.state === 'downloaded' && (
          <button
            type="button"
            onClick={onInstallNow}
            className="px-3 py-1 bg-[#16C784] hover:bg-[#19DC92] text-[#05140D] text-xs font-bold rounded flex items-center gap-1.5 cursor-pointer"
          >
            <RotateCw className="w-3.5 h-3.5" />
            Restartovat a nainstalovat
          </button>
        )}

        {status.state !== 'downloading' && (
          <button
            type="button"
            onClick={onDismiss}
            title="Skrýt upozornění"
            className="p-1 text-[#8A93A5] hover:text-white rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};
