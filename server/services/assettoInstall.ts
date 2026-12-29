import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { DesktopSettings, SavedTrackItem, TrackMode } from '../../shared/types.js';
import { getAppPaths } from '../paths.js';

interface PersistedSettings {
  acInstallDir?: string | null;
  contentManagerPath?: string | null;
}

const previewCache = new Map<string, { mtimeMs: number; dataUrl?: string }>();

function readPersistedSettings(): PersistedSettings {
  const { settingsFile } = getAppPaths();
  try {
    if (fs.existsSync(settingsFile)) {
      return JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as PersistedSettings;
    }
  } catch {
    // ignore corrupt settings
  }
  return {};
}

async function writePersistedSettings(next: PersistedSettings): Promise<void> {
  const { settingsFile } = getAppPaths();
  await fsp.mkdir(path.dirname(settingsFile), { recursive: true });
  await fsp.writeFile(settingsFile, JSON.stringify(next, null, 2), 'utf8');
}

export function isValidAssettoCorsaDir(dir: string | null | undefined): boolean {
  if (!dir) return false;
  try {
    const tracksDir = path.join(dir, 'content', 'tracks');
    const exePath = path.join(dir, 'acs.exe');
    const acsExeAlt = path.join(dir, 'AssettoCorsa.exe');
    return fs.existsSync(tracksDir) || fs.existsSync(exePath) || fs.existsSync(acsExeAlt);
  } catch {
    return false;
  }
}

/**
 * Automatically detects the Assetto Corsa installation folder across Steam library folders on Windows.
 */
export function detectAssettoCorsaDir(): string | null {
  const candidates = new Set<string>([
    'C:\\Program Files (x86)\\Steam\\steamapps\\common\\assettocorsa',
    'C:\\Program Files\\Steam\\steamapps\\common\\assettocorsa',
    'C:\\SteamLibrary\\steamapps\\common\\assettocorsa',
    'D:\\SteamLibrary\\steamapps\\common\\assettocorsa',
    'D:\\Steam\\steamapps\\common\\assettocorsa',
    'E:\\SteamLibrary\\steamapps\\common\\assettocorsa',
    'F:\\SteamLibrary\\steamapps\\common\\assettocorsa',
    'G:\\SteamLibrary\\steamapps\\common\\assettocorsa',
  ]);

  // Parse Steam's libraryfolders.vdf to discover custom drives/libraries
  const vdfCandidates = [
    'C:\\Program Files (x86)\\Steam\\steamapps\\libraryfolders.vdf',
    'C:\\Program Files\\Steam\\steamapps\\libraryfolders.vdf',
    'D:\\Steam\\steamapps\\libraryfolders.vdf',
  ];
  for (const vdfPath of vdfCandidates) {
    try {
      if (!fs.existsSync(vdfPath)) continue;
      const content = fs.readFileSync(vdfPath, 'utf8');
      const matches = content.matchAll(/"path"\s+"([^"]+)"/gi);
      for (const m of matches) {
        const libPath = m[1].replace(/\\\\/g, '\\');
        candidates.add(path.join(libPath, 'steamapps', 'common', 'assettocorsa'));
      }
    } catch {
      // ignore read errors
    }
  }

  for (const dir of candidates) {
    if (isValidAssettoCorsaDir(dir)) {
      return dir;
    }
  }
  return null;
}

/**
 * Automatically detects Assetto Corsa Content Manager executable on Windows.
 */
export function detectContentManagerPath(acDir: string | null): string | null {
  const localAppData = process.env.LOCALAPPDATA || '';
  const userProfile = process.env.USERPROFILE || '';
  const candidates: string[] = [];

  if (acDir) {
    candidates.push(path.join(acDir, 'Content Manager.exe'));
  }
  if (localAppData) {
    candidates.push(path.join(localAppData, 'AcTools Content Manager', 'Content Manager.exe'));
  }
  if (userProfile) {
    candidates.push(
      path.join(userProfile, 'Desktop', 'Content Manager.exe'),
      path.join(userProfile, 'Downloads', 'Content Manager.exe'),
      path.join(userProfile, 'Documents', 'Content Manager.exe')
    );
  }
  candidates.push('C:\\Content Manager\\Content Manager.exe', 'D:\\Content Manager\\Content Manager.exe');

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

export function getDesktopSettings(): DesktopSettings {
  const saved = readPersistedSettings();
  const { outputDir } = getAppPaths();

  let acInstallDir: string | null = null;
  let acDetectedAuto = false;

  if (saved.acInstallDir && isValidAssettoCorsaDir(saved.acInstallDir)) {
    acInstallDir = saved.acInstallDir;
  } else {
    const detected = detectAssettoCorsaDir();
    if (detected) {
      acInstallDir = detected;
      acDetectedAuto = true;
    }
  }

  const contentManagerPath =
    saved.contentManagerPath && fs.existsSync(saved.contentManagerPath)
      ? saved.contentManagerPath
      : detectContentManagerPath(acInstallDir);

  return {
    acInstallDir,
    acDetectedAuto,
    contentManagerPath,
    tracksOutputDir: outputDir,
  };
}

export async function updateDesktopSettings(patch: {
  acInstallDir?: string | null;
  contentManagerPath?: string | null;
}): Promise<DesktopSettings> {
  const current = readPersistedSettings();
  if (patch.acInstallDir !== undefined) {
    if (patch.acInstallDir && !isValidAssettoCorsaDir(patch.acInstallDir)) {
      throw new Error(
        'Zvolená složka nevypadá jako instalace Assetto Corsa (chybí složka content\\tracks nebo acs.exe).'
      );
    }
    current.acInstallDir = patch.acInstallDir;
  }
  if (patch.contentManagerPath !== undefined) {
    current.contentManagerPath = patch.contentManagerPath;
  }
  await writePersistedSettings(current);
  return getDesktopSettings();
}

function getInstalledTrackDir(acInstallDir: string, slug: string): string {
  // Sanitize slug strictly to prevent path traversal
  const safeSlug = path.basename(slug).replace(/[^a-z0-9_-]/gi, '');
  return path.join(acInstallDir, 'content', 'tracks', safeSlug);
}

export function isTrackInstalledInAc(slug: string, acInstallDir?: string | null): boolean {
  const acDir = acInstallDir ?? getDesktopSettings().acInstallDir;
  if (!acDir) return false;
  const target = getInstalledTrackDir(acDir, slug);
  return fs.existsSync(target) && fs.existsSync(path.join(target, 'models.ini'));
}

/**
 * Lists all generated track .ZIP packages stored on disk with metadata, preview thumbnails & AC install status.
 */
export async function listSavedTracks(): Promise<SavedTrackItem[]> {
  const { outputDir } = getAppPaths();
  const settings = getDesktopSettings();

  if (!fs.existsSync(outputDir)) return [];

  const entries = await fsp.readdir(outputDir, { withFileTypes: true });
  const zipFiles = entries.filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.zip') && !e.name.startsWith('_'));

  const items: SavedTrackItem[] = [];

  for (const file of zipFiles) {
    const fullPath = path.join(outputDir, file.name);
    const stat = await fsp.stat(fullPath).catch(() => null);
    if (!stat) continue;

    const slugFromFile = file.name.replace(/\.zip$/i, '');
    let slug = slugFromFile;
    let name = slugFromFile.replace(/_/g, ' ');
    let mode: TrackMode = 'rally';
    let country = 'Real World';
    let city = '';
    let lengthMeters = 0;
    let pitBoxes = 8;
    let geotags: [string, string] | undefined;
    let previewDataUrl: string | undefined;

    try {
      const cachedPrev = previewCache.get(fullPath);
      const zip = new AdmZip(fullPath);
      const zipEntries = zip.getEntries();

      const uiEntry = zipEntries.find((e) => e.entryName.endsWith('/ui/ui_track.json'));
      if (uiEntry) {
        const match = uiEntry.entryName.match(/^content\/tracks\/([^/]+)\//);
        if (match) slug = match[1];
        const parsed = JSON.parse(uiEntry.getData().toString('utf8')) as {
          name?: string;
          tags?: string[];
          run?: string;
          country?: string;
          city?: string;
          length?: string;
          pitboxes?: string;
          geotags?: [string, string];
        };
        if (parsed.name) name = parsed.name;
        if (parsed.country) country = parsed.country;
        if (parsed.city) city = parsed.city;
        if (parsed.length) lengthMeters = Number(parsed.length) || 0;
        if (parsed.pitboxes) pitBoxes = Number(parsed.pitboxes) || 8;
        if (Array.isArray(parsed.geotags) && parsed.geotags.length === 2) {
          geotags = [String(parsed.geotags[0]), String(parsed.geotags[1])];
        }
        if (parsed.run === 'free-roam' || parsed.tags?.includes('free-roam')) mode = 'freeroam';
        else if (parsed.run === 'clockwise' || parsed.tags?.includes('circuit')) mode = 'circuit';
        else mode = 'rally';
      }

      if (cachedPrev && cachedPrev.mtimeMs === stat.mtimeMs) {
        previewDataUrl = cachedPrev.dataUrl;
      } else {
        const prevEntry = zipEntries.find((e) => e.entryName.endsWith('/ui/preview.png'));
        if (prevEntry) {
          previewDataUrl = `data:image/png;base64,${prevEntry.getData().toString('base64')}`;
        }
        previewCache.set(fullPath, { mtimeMs: stat.mtimeMs, dataUrl: previewDataUrl });
      }
    } catch {
      // ignore corrupted zip metadata, still show file entry
    }

    items.push({
      slug,
      zipName: file.name,
      name,
      mode,
      country,
      city,
      lengthMeters,
      pitBoxes,
      zipSizeBytes: stat.size,
      createdAt: Math.round(stat.mtimeMs),
      installedInAc: isTrackInstalledInAc(slug, settings.acInstallDir),
      previewDataUrl,
      geotags,
    });
  }

  return items.sort((a, b) => b.createdAt - a.createdAt);
}

export function resolveSavedTrackZipPath(slugOrZipName: string): string | null {
  const { outputDir } = getAppPaths();
  const base = path.basename(slugOrZipName);
  const direct = path.join(outputDir, base.endsWith('.zip') ? base : `${base}.zip`);
  if (fs.existsSync(direct)) return direct;
  return null;
}

/**
 * 1-Click extracts a TarmacStudio track .ZIP directly into Assetto Corsa's content/tracks/<slug> folder!
 */
export async function installTrackToAssettoCorsa(slugOrZipName: string): Promise<{
  slug: string;
  installedPath: string;
}> {
  const settings = getDesktopSettings();
  if (!settings.acInstallDir) {
    throw new Error(
      'Složka Assetto Corsa nebyla nalezena. Nastav ji prosím v pravém horním rohu v „Nastavení AC“.'
    );
  }

  const zipPath = resolveSavedTrackZipPath(slugOrZipName);
  if (!zipPath) {
    throw new Error('Soubor tratě (.zip) nebyl nalezen na disku.');
  }

  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();

  let detectedSlug = path.basename(zipPath, '.zip');
  for (const e of entries) {
    const m = e.entryName.match(/^content\/tracks\/([^/]+)\//);
    if (m) {
      detectedSlug = m[1];
      break;
    }
  }

  const trackRootDir = getInstalledTrackDir(settings.acInstallDir, detectedSlug);
  const tracksParent = path.join(settings.acInstallDir, 'content', 'tracks');
  await fsp.mkdir(tracksParent, { recursive: true });

  // Clean old copy if reinstalling the same slug
  if (fs.existsSync(trackRootDir)) {
    await fsp.rm(trackRootDir, { recursive: true, force: true });
  }

  const prefix = `content/tracks/${detectedSlug}/`;
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    if (!entry.entryName.startsWith(prefix)) continue;
    const relPath = entry.entryName.slice(prefix.length);
    if (!relPath || relPath.includes('..') || path.isAbsolute(relPath)) continue;

    const destPath = path.join(trackRootDir, ...relPath.split('/'));
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    await fsp.writeFile(destPath, entry.getData());
  }

  return { slug: detectedSlug, installedPath: trackRootDir };
}

export async function uninstallTrackFromAssettoCorsa(slug: string): Promise<void> {
  const settings = getDesktopSettings();
  if (!settings.acInstallDir) {
    throw new Error('Složka Assetto Corsa není nastavena.');
  }
  const target = getInstalledTrackDir(settings.acInstallDir, slug);
  if (fs.existsSync(target)) {
    await fsp.rm(target, { recursive: true, force: true });
  }
}

export async function deleteSavedTrack(slugOrZipName: string): Promise<void> {
  const zipPath = resolveSavedTrackZipPath(slugOrZipName);
  if (!zipPath) return;
  previewCache.delete(zipPath);
  await fsp.unlink(zipPath);
}
