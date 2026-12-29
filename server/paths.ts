import path from 'node:path';
import fs from 'node:fs';

export interface AppPaths {
  dataDir: string;
  outputDir: string;
  cacheDir: string;
  pbrDir: string;
  distDir: string;
  settingsFile: string;
}

/**
 * Resolves writable data directories and read-only bundled resource directories.
 * Works identically in:
 *  - Dev / CLI mode (uses workspace folders so existing output/ & .cache/ remain accessible)
 *  - Packaged Electron Windows .exe (uses %APPDATA%/TarmacStudio for writes and resourcesPath for assets/pbr)
 */
export function getAppPaths(): AppPaths {
  const cwd = process.cwd();
  const dataDir = process.env.TARMAC_DATA_DIR || cwd;
  const resourcesDir = process.env.TARMAC_RESOURCES_DIR || cwd;

  const isCustomDataDir = Boolean(process.env.TARMAC_DATA_DIR);
  const outputDir = isCustomDataDir
    ? path.join(dataDir, 'tracks')
    : path.join(cwd, 'output');
  const cacheDir = isCustomDataDir
    ? path.join(dataDir, 'cache')
    : path.join(cwd, '.cache');
  const settingsFile = isCustomDataDir
    ? path.join(dataDir, 'settings.json')
    : path.join(cwd, '.cache', 'tarmacstudio-settings.json');

  // Prefer bundled extraResources assets/pbr when packaged, fallback to cwd/assets/pbr
  let pbrDir = path.join(resourcesDir, 'assets', 'pbr');
  if (!fs.existsSync(pbrDir)) {
    pbrDir = path.join(cwd, 'assets', 'pbr');
  }

  let distDir = process.env.TARMAC_DIST_DIR || path.join(resourcesDir, 'dist');
  if (!fs.existsSync(distDir)) {
    distDir = path.join(cwd, 'dist');
  }

  return {
    dataDir,
    outputDir,
    cacheDir,
    pbrDir,
    distDir,
    settingsFile,
  };
}
