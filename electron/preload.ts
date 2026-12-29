import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopSettings } from '../shared/types.js';

export interface TarmacDesktopBridge {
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

const bridge: TarmacDesktopBridge = {
  isDesktop: true,
  platform: process.platform,
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  isMaximized: () => ipcRenderer.invoke('window:is-maximized'),
  close: () => ipcRenderer.invoke('window:close'),
  onMaximizedChanged: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, isMax: boolean) => cb(Boolean(isMax));
    ipcRenderer.on('window:maximized-changed', handler);
    return () => ipcRenderer.removeListener('window:maximized-changed', handler);
  },
  pickAcFolder: () => ipcRenderer.invoke('dialog:pick-ac-folder'),
  pickContentManagerExe: () => ipcRenderer.invoke('dialog:pick-cm-exe'),
  exportTrackZip: (slug) => ipcRenderer.invoke('dialog:export-track-zip', slug),
  openTracksFolder: () => ipcRenderer.invoke('shell:open-tracks-folder'),
  openAcTracksFolder: () => ipcRenderer.invoke('shell:open-ac-tracks-folder'),
  launchContentManager: () => ipcRenderer.invoke('shell:launch-content-manager'),
};

contextBridge.exposeInMainWorld('tarmacDesktop', bridge);
