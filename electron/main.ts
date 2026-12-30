import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import type http from 'node:http';
import type { UpdateStatus } from '../shared/types.js';
import {
  getDesktopSettings,
  resolveSavedTrackZipPath,
  updateDesktopSettings,
} from '../server/services/assettoInstall.js';
import { getAppPaths } from '../server/paths.js';

// Prevent server/index.ts from auto-listening on 3001 when bundled into Electron main
process.env.TARMAC_EMBEDDED_SERVER = '1';

const RELEASES_URL = 'https://github.com/ohorehled/TarmacStudio/releases/latest';

let mainWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let apiServer: http.Server | null = null;
let currentUpdateStatus: UpdateStatus = {
  state: 'idle',
  currentVersion: app.getVersion(),
};

function broadcastUpdateStatus(patch: Partial<UpdateStatus>): void {
  currentUpdateStatus = {
    ...currentUpdateStatus,
    ...patch,
    currentVersion: app.getVersion(),
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', currentUpdateStatus);
  }
}

function setupAutoUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    broadcastUpdateStatus({
      state: 'checking',
      message: 'Kontroluji dostupnost nové verze na GitHubu...',
    });
  });

  autoUpdater.on('update-available', (info) => {
    broadcastUpdateStatus({
      state: 'available',
      availableVersion: info.version,
      percent: 0,
      message: `Je dostupná nová verze TarmacStudio v${info.version}.`,
    });
  });

  autoUpdater.on('update-not-available', () => {
    broadcastUpdateStatus({
      state: 'not-available',
      availableVersion: undefined,
      percent: undefined,
      message: `Používáš nejnovější verzi (v${app.getVersion()}).`,
    });
  });

  autoUpdater.on('download-progress', (prog) => {
    broadcastUpdateStatus({
      state: 'downloading',
      percent: Math.round(prog.percent * 10) / 10,
      bytesPerSecond: prog.bytesPerSecond,
      transferred: prog.transferred,
      total: prog.total,
      message: `Stahuji aktualizaci v${currentUpdateStatus.availableVersion ?? ''} (${Math.round(prog.percent)} %)...`,
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    broadcastUpdateStatus({
      state: 'downloaded',
      availableVersion: info.version,
      percent: 100,
      message: `Aktualizace v${info.version} je stažena a připravena k instalaci.`,
    });
  });

  autoUpdater.on('error', (err) => {
    broadcastUpdateStatus({
      state: 'error',
      message: err instanceof Error ? err.message : 'Kontrola aktualizací selhala.',
    });
  });
}

function configureRuntimePaths(): void {
  if (app.isPackaged) {
    // Packaged Windows app: writable userData in %APPDATA%\TarmacStudio, read-only resources in resourcesPath
    process.env.TARMAC_DATA_DIR = app.getPath('userData');
    process.env.TARMAC_RESOURCES_DIR = process.resourcesPath;
    process.env.TARMAC_DIST_DIR = path.join(app.getAppPath(), 'dist');
  } else {
    // Local development: share workspace folders so existing output/ & .cache/ stay visible
    process.env.TARMAC_RESOURCES_DIR = process.cwd();
    process.env.TARMAC_DIST_DIR = path.join(process.cwd(), 'dist');
  }
}

function getAppIconPath(): string | undefined {
  const candidates = [
    path.join(process.resourcesPath, 'build', 'icon.ico'),
    path.join(app.getAppPath(), 'build', 'icon.ico'),
    path.join(process.cwd(), 'build', 'icon.ico'),
    path.join(process.cwd(), 'build', 'icon.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function createSplashWindow(): BrowserWindow {
  const splash = new BrowserWindow({
    width: 460,
    height: 290,
    frame: false,
    resizable: false,
    center: true,
    transparent: false,
    backgroundColor: '#08090C',
    alwaysOnTop: true,
    skipTaskbar: false,
    icon: getAppIconPath(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const splashPath = path.join(__dirname, 'splash.html');
  if (fs.existsSync(splashPath)) {
    splash.loadFile(splashPath);
  }
  return splash;
}

async function createMainWindow(targetUrl: string): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    frame: false,
    backgroundColor: '#08090C',
    title: 'TarmacStudio — Assetto Corsa Track Engine',
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', true);
  });
  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window:maximized-changed', false);
  });

  // Open external links in the system default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.close();
        splashWindow = null;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.show();
        mainWindow.focus();
      }
    }, 450);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  await mainWindow.loadURL(targetUrl);
}

function registerIpcHandlers(): void {
  ipcMain.handle('window:minimize', () => {
    mainWindow?.minimize();
  });
  ipcMain.handle('window:maximize-toggle', () => {
    if (!mainWindow) return false;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
      return false;
    }
    mainWindow.maximize();
    return true;
  });
  ipcMain.handle('window:is-maximized', () => {
    return mainWindow?.isMaximized() ?? false;
  });
  ipcMain.handle('window:close', () => {
    mainWindow?.close();
  });

  ipcMain.handle('dialog:pick-ac-folder', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Vyberte instalační složku Assetto Corsa (obsahuje acs.exe a content\\tracks)',
      properties: ['openDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const chosen = res.filePaths[0];
    const updated = await updateDesktopSettings({ acInstallDir: chosen });
    return updated;
  });

  ipcMain.handle('dialog:pick-cm-exe', async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: 'Vyberte spustitelný soubor Content Manager.exe',
      filters: [{ name: 'Spustitelné soubory', extensions: ['exe'] }],
      properties: ['openFile'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const chosen = res.filePaths[0];
    const updated = await updateDesktopSettings({ contentManagerPath: chosen });
    return updated;
  });

  ipcMain.handle('dialog:export-track-zip', async (_event, slugOrZipName: string) => {
    if (!mainWindow) return { saved: false };
    const src = resolveSavedTrackZipPath(slugOrZipName);
    if (!src) throw new Error('Soubor tratě (.zip) nebyl nalezen.');

    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Exportovat balíček tratě (.ZIP) pro Content Manager',
      defaultPath: path.basename(src),
      filters: [{ name: 'ZIP archiv (Assetto Corsa Mod)', extensions: ['zip'] }],
    });
    if (res.canceled || !res.filePath) return { saved: false };
    await fsp.copyFile(src, res.filePath);
    return { saved: true, path: res.filePath };
  });

  ipcMain.handle('shell:open-tracks-folder', async () => {
    const { outputDir } = getAppPaths();
    await fsp.mkdir(outputDir, { recursive: true });
    await shell.openPath(outputDir);
    return true;
  });

  ipcMain.handle('shell:open-ac-tracks-folder', async () => {
    const settings = getDesktopSettings();
    if (!settings.acInstallDir) return false;
    const dir = path.join(settings.acInstallDir, 'content', 'tracks');
    if (fs.existsSync(dir)) {
      await shell.openPath(dir);
      return true;
    }
    await shell.openPath(settings.acInstallDir);
    return true;
  });

  ipcMain.handle('shell:launch-content-manager', async () => {
    const settings = getDesktopSettings();
    if (settings.contentManagerPath && fs.existsSync(settings.contentManagerPath)) {
      const child = spawn(settings.contentManagerPath, [], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { launched: true, target: 'content_manager' };
    }
    if (settings.acInstallDir) {
      const acExe = path.join(settings.acInstallDir, 'AssettoCorsa.exe');
      if (fs.existsSync(acExe)) {
        const child = spawn(acExe, [], {
          cwd: settings.acInstallDir,
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return { launched: true, target: 'assetto_corsa' };
      }
      await shell.openPath(path.join(settings.acInstallDir, 'content', 'tracks'));
      return { launched: true, target: 'folder' };
    }
    return { launched: false, error: 'Content Manager ani Assetto Corsa nebyla nalezena.' };
  });

  ipcMain.handle('shell:open-releases', async () => {
    await shell.openExternal(RELEASES_URL);
    return true;
  });

  ipcMain.handle('updater:get-status', () => {
    return { ...currentUpdateStatus, currentVersion: app.getVersion() };
  });

  ipcMain.handle('updater:check', async () => {
    if (!app.isPackaged) {
      broadcastUpdateStatus({
        state: 'not-available',
        message: `Vývojový režim (v${app.getVersion()}) — automatické aktualizace běží v nainstalované verzi.`,
      });
      return currentUpdateStatus;
    }
    try {
      await autoUpdater.checkForUpdates();
    } catch (err) {
      broadcastUpdateStatus({
        state: 'error',
        message: err instanceof Error ? err.message : 'Nepodařilo se zkontrolovat aktualizace.',
      });
    }
    return currentUpdateStatus;
  });

  ipcMain.handle('updater:download', async () => {
    if (!app.isPackaged) return currentUpdateStatus;
    try {
      broadcastUpdateStatus({
        state: 'downloading',
        percent: 0,
        message: `Spouštím stahování verze v${currentUpdateStatus.availableVersion ?? ''}...`,
      });
      await autoUpdater.downloadUpdate();
    } catch (err) {
      broadcastUpdateStatus({
        state: 'error',
        message: err instanceof Error ? err.message : 'Stahování aktualizace selhalo.',
      });
    }
    return currentUpdateStatus;
  });

  ipcMain.handle('updater:install-now', () => {
    if (!app.isPackaged) return false;
    if (apiServer) {
      apiServer.close();
      apiServer = null;
    }
    autoUpdater.quitAndInstall(false, true);
    return true;
  });
}

// Single-instance lock so launching TarmacStudio twice focuses the existing window
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    configureRuntimePaths();
    setupAutoUpdater();
    registerIpcHandlers();
    splashWindow = createSplashWindow();

    try {
      const devViteUrl = process.env.VITE_DEV_SERVER_URL;
      if (devViteUrl) {
        // Dev mode: Vite dev server proxies /api to backend on 3001
        const { startApiServer } = await import('../server/index.js');
        const started = await startApiServer(3001);
        apiServer = started.server;
        await createMainWindow(devViteUrl);
      } else {
        // Production / Packaged .exe mode: embed API + static dist on random free local port
        const { startApiServer } = await import('../server/index.js');
        const started = await startApiServer(0);
        apiServer = started.server;
        await createMainWindow(`http://127.0.0.1:${started.port}`);
      }

      // Silently check GitHub Releases 4 seconds after startup in packaged Windows app
      if (app.isPackaged) {
        setTimeout(() => {
          autoUpdater.checkForUpdates().catch(() => {});
        }, 4000);
      }
    } catch (err) {
      dialog.showErrorBox(
        'Chyba při spuštění TarmacStudio',
        err instanceof Error ? err.message : String(err)
      );
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (apiServer) {
      apiServer.close();
      apiServer = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
