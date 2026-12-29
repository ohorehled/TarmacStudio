import fs from 'node:fs';
import { PNG } from 'pngjs';
import { ElevationProvider } from '../services/elevation.js';
import { latLonToTileFloat } from '../generator/projection.js';

async function main() {
  // Very non-square Jalubi bbox (wide E-W, narrow N-S) to verify zero stretching/offset!
  const bounds = { south: 49.115, west: 17.410, north: 49.124, east: 17.445 };
  const p = await ElevationProvider.loadForBounds(bounds, console.log);

  const awsPng = PNG.sync.read(fs.readFileSync('.cache/dem/13_4492_2809.png'));
  function sampleAws(lat: number, lon: number) {
    const { tx, ty } = latLonToTileFloat(lat, lon, 13);
    const px = Math.floor((tx - Math.floor(tx)) * 256);
    const py = Math.floor((ty - Math.floor(ty)) * 256);
    const i = (py * 256 + px) * 4;
    return awsPng.data[i] * 256 + awsPng.data[i + 1] + awsPng.data[i + 2] / 256 - 32768;
  }

  const pts: Array<[string, number, number]> = [
    ['SW corner', 49.1155, 17.412],
    ['NW corner', 49.1235, 17.412],
    ['Center (Jalubi)', 49.1195, 17.427],
    ['SE corner', 49.1155, 17.442],
    ['NE corner', 49.1235, 17.442],
  ];
  for (const [name, lat, lon] of pts) {
    const cuzk = p.sampleRaw(lat, lon);
    const aws = sampleAws(lat, lon);
    console.log(
      `${name.padEnd(18)} CUZK: ${cuzk.toFixed(1)} m | AWS: ${aws.toFixed(1)} m | diff: ${(cuzk - aws).toFixed(1)} m`
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
