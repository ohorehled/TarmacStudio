import type { DesktopSettings } from '../shared/types';

export interface TarmacDesktopApi {
  isDesktop: true;
  platform: string;
  minimize: () => Promise<void>;
  maximizeToggle: () => Promise<boolean>;
  isMaximized: () => Promise<boolean>;
  close: () => Promise<void>;
  onMaximizedChanged: (cb: (isMax: boolean) => void) => () => void;
  pickAcFolder: () => Promise<DesktopSettings | null>;
  pickContentManagerExe: () => Promise<DesktopSettings | null>;
  exportTrackZip: (slugOrZipName: string) => Promise<{ saved: boolean; path?: string }>;
  openTracksFolder: () => Promise<boolean>;
  openAcTracksFolder: () => Promise<boolean>;
  launchContentManager: () => Promise<{ launched: boolean; target?: string; error?: string }>;
}

declare global {
  interface Window {
    tarmacDesktop?: TarmacDesktopApi;
  }
}

export function getDesktopApi(): TarmacDesktopApi | null {
  return typeof window !== 'undefined' && window.tarmacDesktop?.isDesktop
    ? window.tarmacDesktop
    : null;
}

export function isDesktopApp(): boolean {
  return getDesktopApi() !== null;
}
