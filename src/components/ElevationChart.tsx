import React from 'react';
import { ElevationSample } from '../../shared/types';

interface ElevationChartProps {
  profile: ElevationSample[];
  minElevation: number;
  maxElevation: number;
  elevationGain: number;
}

export const ElevationChart: React.FC<ElevationChartProps> = ({
  profile,
  minElevation,
  maxElevation,
  elevationGain,
}) => {
  if (profile.length < 2) return null;

  const w = 520;
  const h = 104;
  const padX = 8;
  const padY = 12;
  const maxDist = profile[profile.length - 1].distanceMeters || 1;
  const minE = Math.min(...profile.map((p) => p.elevationMeters));
  const maxE = Math.max(...profile.map((p) => p.elevationMeters));
  const spanE = Math.max(4, maxE - minE);

  const pts = profile.map((p) => {
    const x = padX + (p.distanceMeters / maxDist) * (w - padX * 2);
    const y = h - padY - ((p.elevationMeters - minE) / spanE) * (h - padY * 2);
    return { x, y };
  });

  const linePath = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L${pts[pts.length - 1].x.toFixed(1)},${h - padY} L${pts[0].x.toFixed(1)},${h - padY} Z`;

  return (
    <div className="bg-zinc-900/90 border border-zinc-800 rounded-xl p-3 backdrop-blur-md">
      <div className="flex items-center justify-between text-xs mb-1.5">
        <span className="font-semibold text-zinc-200 tracking-wide uppercase text-[11px]">
          Výškový profil trasy
        </span>
        <div className="flex items-center gap-3 text-zinc-400 tabular-nums">
          <span>Min: <strong className="text-zinc-200">{minElevation} m</strong></span>
          <span>Max: <strong className="text-zinc-200">{maxElevation} m</strong></span>
          <span>Stoupání: <strong className="text-orange-400">+{elevationGain} m</strong></span>
        </div>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-24 overflow-visible">
        <defs>
          <linearGradient id="elevFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#f97316" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#f97316" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        <line x1={padX} y1={padY} x2={w - padX} y2={padY} stroke="#27272a" strokeDasharray="3 3" />
        <line x1={padX} y1={h / 2} x2={w - padX} y2={h / 2} stroke="#27272a" strokeDasharray="3 3" />
        <line x1={padX} y1={h - padY} x2={w - padX} y2={h - padY} stroke="#3f3f46" />
        <path d={areaPath} fill="url(#elevFill)" />
        <path d={linePath} fill="none" stroke="#f97316" strokeWidth="2.2" strokeLinejoin="round" />
      </svg>
    </div>
  );
};
