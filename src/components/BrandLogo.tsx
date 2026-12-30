import React from 'react';

interface BrandLogoProps {
  compact?: boolean;
  version?: string;
}

export const BrandLogo: React.FC<BrandLogoProps> = ({ compact = false, version }) => {
  const displayVersion = version || __APP_VERSION__;
  return (
    <div className="flex items-center gap-2.5 select-none">
      <img
        src="/brand-icon.png"
        alt="TarmacStudio"
        draggable={false}
        className="w-7 h-7 rounded-md shadow-md shadow-black/60 shrink-0"
      />
      <div className="flex items-baseline gap-1.5 leading-none">
        <span className="text-[15px] font-extrabold tracking-tight text-[#E8ECF2]">
          Tarmac<span className="text-[#FF4D1A]">Studio</span>
        </span>
        {!compact && (
          <span className="text-[10px] font-mono text-[#6E788B] border-l border-[#232836] pl-1.5 hidden md:inline">
            v{displayVersion}
          </span>
        )}
      </div>
    </div>
  );
};
