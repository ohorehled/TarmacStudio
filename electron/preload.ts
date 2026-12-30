import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopSettings, UpdateStatus } from '../shared/types.js';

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
  openReleasesPage: () => Promise<boolean>;
  getUpdateStatus: () => Promise<UpdateStatus>;
  checkForUpdates: () => Promise<UpdateStatus>;
  downloadUpdate: () => Promise<UpdateStatus>;
  installUpdateNow: () => Promise<boolean>;
  onUpdateStatus: (cb: (status: UpdateStatus) => void) => () => void;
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
  openReleasesPage: () => ipcRenderer.invoke('shell:open-releases'),
  getUpdateStatus: () => ipcRenderer.invoke('updater:get-status'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  downloadUpdate: () => ipcRenderer.invoke('updater:download'),
  installUpdateNow: () => ipcRenderer.invoke('updater:install-now'),
  onUpdateStatus: (cb) => {
    const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => cb(status);
    ipcRenderer.on('updater:status', handler);
    return () => ipcRenderer.removeListener('updater:status', handler);
  },
};

contextBridge.exposeInMainWorld('tarmacDesktop', bridge);
