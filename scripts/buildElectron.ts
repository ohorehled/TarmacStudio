/**
 * Bundles electron/main.ts (including embedded Express + KN5 + LiDAR backend)
 * and electron/preload.ts into fast standalone CommonJS files in dist-electron/.
 */
import esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';

async function buildElectron() {
  const outDir = path.resolve(process.cwd(), 'dist-electron');
  await fs.mkdir(outDir, { recursive: true });

  await Promise.all([
    esbuild.build({
      entryPoints: ['electron/main.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: path.join(outDir, 'main.cjs'),
      external: ['electron'],
      sourcemap: false,
      minify: false,
    }),
    esbuild.build({
      entryPoints: ['electron/preload.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      outfile: path.join(outDir, 'preload.cjs'),
      external: ['electron'],
      sourcemap: false,
      minify: false,
    }),
  ]);

  const pkg = JSON.parse(
    await fs.readFile(path.resolve(process.cwd(), 'package.json'), 'utf8')
  ) as { version: string };
  const splashSrc = await fs.readFile(
    path.resolve(process.cwd(), 'electron', 'splash.html'),
    'utf8'
  );
  await fs.writeFile(
    path.join(outDir, 'splash.html'),
    splashSrc.replaceAll('__APP_VERSION__', pkg.version),
    'utf8'
  );

  console.log('Electron bundle built cleanly into dist-electron/ (main.cjs, preload.cjs, splash.html)');
}

buildElectron().catch((err) => {
  console.error('Electron build failed:', err);
  process.exit(1);
});
