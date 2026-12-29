import fs from 'node:fs/promises';
import path from 'node:path';

const OUT_DIR = path.resolve(process.cwd(), 'assets', 'pbr');

interface TextureSpec {
  id: string;
  outName: string;
  needNormal: boolean;
}

const SPECS: TextureSpec[] = [
  { id: 'asphalt_02', outName: 'asphalt_clean', needNormal: true },
  { id: 'asphalt_04', outName: 'asphalt_aged', needNormal: true },
  { id: 'leafy_grass', outName: 'grass_lush', needNormal: true },
  { id: 'sparse_grass', outName: 'grass_dry', needNormal: true },
  { id: 'brown_mud_leaves_01', outName: 'forest_floor', needNormal: true },
  { id: 'brown_mud_dry', outName: 'soil_dry', needNormal: true },
  { id: 'gravel', outName: 'gravel_road', needNormal: true },
  { id: 'cliff_side', outName: 'rock_cliff', needNormal: true },
  { id: 'bark_brown_02', outName: 'tree_bark', needNormal: true },
  { id: 'beige_wall_001', outName: 'plaster_warm', needNormal: true },
  { id: 'concrete_wall_003', outName: 'plaster_modern', needNormal: true },
  { id: 'brick_wall_001', outName: 'brick_wall', needNormal: true },
  { id: 'clay_roof_tiles', outName: 'roof_clay', needNormal: true },
  { id: 'grey_roof_tiles_02', outName: 'roof_slate', needNormal: true },
  { id: 'byzantine_stone_wall', outName: 'retaining_stone', needNormal: true },
];

async function downloadFile(url: string, dest: string): Promise<void> {
  try {
    await fs.access(dest);
    return; // already downloaded
  } catch {
    // download
  }
  const res = await fetch(url, { headers: { 'User-Agent': 'TrackForge-AC/3.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} downloading ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
}

async function fetchOne(spec: TextureSpec): Promise<void> {
  const metaRes = await fetch(`https://api.polyhaven.com/files/${spec.id}`, {
    headers: { 'User-Agent': 'TrackForge-AC/3.0' },
  });
  if (!metaRes.ok) throw new Error(`Poly Haven metadata failed for ${spec.id}`);
  const files = (await metaRes.json()) as Record<string, any>;

  const diffUrl: string | undefined =
    files.Diffuse?.['1k']?.jpg?.url ||
    files.Diffuse?.['1k']?.png?.url ||
    files.albedo?.['1k']?.jpg?.url;

  if (!diffUrl) {
    throw new Error(`No 1k Diffuse found for ${spec.id}`);
  }
  const diffExt = diffUrl.endsWith('.png') ? 'png' : 'jpg';
  await downloadFile(diffUrl, path.join(OUT_DIR, `${spec.outName}_diff.${diffExt}`));

  if (spec.needNormal) {
    const nmUrl: string | undefined =
      files.nor_dx?.['1k']?.jpg?.url ||
      files.nor_gl?.['1k']?.jpg?.url ||
      files.nor_dx?.['1k']?.png?.url ||
      files.nor_gl?.['1k']?.png?.url;
    if (nmUrl) {
      const nmExt = nmUrl.endsWith('.png') ? 'png' : 'jpg';
      await downloadFile(nmUrl, path.join(OUT_DIR, `${spec.outName}_nm.${nmExt}`));
    }
  }
  console.log(`OK: ${spec.outName} (${spec.id})`);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  for (let i = 0; i < SPECS.length; i += 4) {
    await Promise.all(SPECS.slice(i, i + 4).map(fetchOne));
  }
  console.log('All CC0 Poly Haven PBR textures downloaded to assets/pbr!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
