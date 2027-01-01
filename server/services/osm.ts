import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { BoundingBox, GeocodingResult, LatLng } from '../../shared/types.js';
import { getAppPaths } from '../paths.js';

function getOsmCacheDir(): string {
  return path.join(getAppPaths().cacheDir, 'osm');
}
const USER_AGENT = 'TrackForge-AC/3.0 (https://github.com/trackforge-ac; local desktop tool)';

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];

export interface OsmRoad {
  id: number;
  points: LatLng[];
  nodeIds?: number[];
  highway: string;
  name?: string;
  lanes?: number;
  widthMeters: number;
  surface: 'asphalt' | 'gravel' | 'cobblestone' | 'dirt';
  oneway: boolean;
  isBridge: boolean;
  isTunnel?: boolean;
  isRoundabout?: boolean;
  layer?: number;
  hasSidewalk: boolean;
}

export interface OsmBuilding {
  id: number;
  footprint: LatLng[];
  heightMeters: number;
  levels: number;
  hasExplicitHeight?: boolean;
  hasExplicitLevels?: boolean;
  roofShape: 'flat' | 'gabled';
  buildingType: string;
  color?: string;
  roofColor?: string;
}

export interface OsmWaterway {
  id: number;
  points: LatLng[];
  kind: 'river' | 'stream' | 'canal';
  widthMeters: number;
}

export interface OsmTree {
  lat: number;
  lon: number;
  heightMeters: number;
}

export interface OsmForest {
  id: number;
  polygon: LatLng[];
}

export interface OsmLanduse {
  id: number;
  kind: 'meadow' | 'farmland' | 'residential' | 'industrial' | 'orchard';
  polygon: LatLng[];
}

export interface OsmBarrier {
  id: number;
  kind: 'fence' | 'wall' | 'hedge';
  points: LatLng[];
}

export interface OsmWater {
  id: number;
  polygon: LatLng[];
}

export interface OsmPlace {
  id: number;
  lat: number;
  lon: number;
  name: string;
  kind: 'city' | 'town' | 'village' | 'hamlet' | 'suburb';
}

export interface OsmTrafficSign {
  id: number;
  lat: number;
  lon: number;
  kind: 'give_way' | 'stop' | 'crossing' | 'speed_50' | 'priority';
}

export interface OsmMapData {
  roads: OsmRoad[];
  buildings: OsmBuilding[];
  trees: OsmTree[];
  forests: OsmForest[];
  landuses: OsmLanduse[];
  barriers: OsmBarrier[];
  waters: OsmWater[];
  waterways?: OsmWaterway[];
  places?: OsmPlace[];
  trafficSigns?: OsmTrafficSign[];
}

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  geometry?: { lat: number; lon: number }[];
  tags?: Record<string, string>;
}

const DEFAULT_ROAD_WIDTH: Record<string, number> = {
  motorway: 11.0,
  trunk: 9.8,
  primary: 8.2,
  secondary: 7.0,
  tertiary: 6.0,
  unclassified: 4.9,
  residential: 5.2,
  living_street: 4.6,
  service: 4.0,
  track: 3.6,
  motorway_link: 6.2,
  trunk_link: 6.0,
  primary_link: 5.8,
  secondary_link: 5.5,
  tertiary_link: 5.0,
  raceway: 11.0,
  road: 5.4,
};

function parseSurface(tags: Record<string, string>, highway: string): OsmRoad['surface'] {
  const s = (tags.surface || '').toLowerCase();
  if (s.includes('gravel') || s.includes('fine_gravel') || s.includes('compacted') || s.includes('pebblestone')) {
    return 'gravel';
  }
  if (s.includes('dirt') || s.includes('earth') || s.includes('mud') || s.includes('unpaved') || s.includes('sand')) {
    return 'dirt';
  }
  if (s.includes('cobble') || s.includes('sett') || s.includes('paving')) {
    return 'cobblestone';
  }
  if (highway === 'track' && !s.includes('asphalt') && !s.includes('paved')) {
    return 'gravel';
  }
  return 'asphalt';
}

function parseWidth(tags: Record<string, string>, highway: string): number {
  if (tags.width) {
    const parsed = parseFloat(tags.width.replace(',', '.'));
    if (!Number.isNaN(parsed) && parsed >= 2.5 && parsed <= 30) return parsed;
  }
  if (tags.lanes) {
    const lanes = parseInt(tags.lanes, 10);
    if (!Number.isNaN(lanes) && lanes >= 1 && lanes <= 8) return Math.max(4.2, lanes * 3.25);
  }
  return DEFAULT_ROAD_WIDTH[highway] ?? 5.6;
}

function parseBuildingDims(
  tags: Record<string, string>,
  id: number
): { height: number; levels: number; hasExplicitHeight: boolean; hasExplicitLevels: boolean } {
  const bType = (tags.building || 'yes').toLowerCase();
  const hRand = ((Math.abs(id) * 2654435761) >>> 0) / 4294967296;

  let levels = hRand < 0.56 ? 1 : 2; // Realistic Central European village mix: 1-2 floors when untagged!
  let hasExplicitLevels = false;
  let hasExplicitHeight = false;

  if (tags['building:levels']) {
    const l = parseFloat(tags['building:levels'].replace(',', '.'));
    if (!Number.isNaN(l) && l >= 1 && l <= 40) {
      levels = Math.round(l);
      hasExplicitLevels = true;
    }
  } else if (
    bType === 'garage' ||
    bType === 'garages' ||
    bType === 'shed' ||
    bType === 'hut' ||
    bType === 'greenhouse' ||
    bType === 'carport' ||
    bType === 'cabin'
  ) {
    levels = 1;
  } else if (bType === 'apartments' || bType === 'office') {
    levels = hRand < 0.5 ? 2 : 3;
  } else if (bType === 'commercial' || bType === 'retail' || bType === 'school' || bType === 'public') {
    levels = 2;
  } else if (bType === 'industrial' || bType === 'warehouse' || bType === 'barn' || bType === 'farm_auxiliary') {
    levels = hRand < 0.65 ? 1 : 2;
  } else if (bType === 'church' || bType === 'cathedral') {
    levels = 4;
  }

  // Real metric floor height: 3.0 m per floor (2.8 m for garages/sheds)
  let height = levels * 3.0;
  if (tags.height) {
    const parsed = parseFloat(tags.height.replace(',', '.'));
    if (!Number.isNaN(parsed) && parsed >= 2.4 && parsed <= 160) {
      height = parsed;
      hasExplicitHeight = true;
      if (!hasExplicitLevels) {
        levels = Math.max(1, Math.round(height / 3.0));
      }
    }
  } else if (bType === 'garage' || bType === 'garages' || bType === 'shed' || bType === 'hut') {
    height = 2.8;
  } else if (bType === 'church' || bType === 'cathedral') {
    height = 12.0;
    levels = 4;
  }

  return { height, levels, hasExplicitHeight, hasExplicitLevels };
}

export async function geocodeLocation(query: string): Promise<GeocodingResult[]> {
  const url = `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=6&q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Nominatim geocoding failed (${res.status})`);
  const items = (await res.json()) as Array<{
    display_name: string;
    lat: string;
    lon: string;
    boundingbox?: [string, string, string, string];
    address?: { country?: string; city?: string; town?: string; village?: string; municipality?: string };
  }>;

  return items.map((it) => {
    const bb = it.boundingbox;
    return {
      displayName: it.display_name,
      lat: parseFloat(it.lat),
      lon: parseFloat(it.lon),
      country: it.address?.country,
      city: it.address?.city || it.address?.town || it.address?.village || it.address?.municipality,
      boundingBox: bb
        ? { south: parseFloat(bb[0]), north: parseFloat(bb[1]), west: parseFloat(bb[2]), east: parseFloat(bb[3]) }
        : undefined,
    };
  });
}

export async function reverseGeocode(lat: number, lon: number): Promise<{ country?: string; city?: string }> {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`;
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return {};
    const data = (await res.json()) as {
      address?: { country?: string; city?: string; town?: string; village?: string; municipality?: string };
    };
    return {
      country: data.address?.country,
      city: data.address?.city || data.address?.town || data.address?.village || data.address?.municipality,
    };
  } catch {
    return {};
  }
}

export async function snapRouteToRoads(waypoints: LatLng[], closeLoop: boolean): Promise<{ points: LatLng[]; distanceMeters: number }> {
  if (waypoints.length < 2) return { points: waypoints, distanceMeters: 0 };
  const pts = closeLoop ? [...waypoints, waypoints[0]] : waypoints;
  const coords = pts.map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson&continue_straight=false`;

  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) throw new Error(`OSRM status ${res.status}`);
    const data = (await res.json()) as {
      code: string;
      routes?: Array<{ distance: number; geometry: { coordinates: [number, number][] } }>;
    };
    if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
      const route = data.routes[0];
      return {
        points: route.geometry.coordinates.map(([lon, lat]) => ({ lat, lon })),
        distanceMeters: route.distance,
      };
    }
  } catch (err) {
    console.warn('OSRM routing fallback to straight segments:', err);
  }
  return { points: pts, distanceMeters: 0 };
}

export async function fetchOsmData(
  bounds: BoundingBox,
  includeBuildings: boolean,
  includeTrees: boolean,
  onLog?: (msg: string) => void
): Promise<OsmMapData> {
  const cacheDir = getOsmCacheDir();
  await fs.mkdir(cacheDir, { recursive: true });

  const bStr = `${bounds.south.toFixed(5)},${bounds.west.toFixed(5)},${bounds.north.toFixed(5)},${bounds.east.toFixed(5)}`;
  const keyHash = crypto
    .createHash('sha1')
    .update(`${bStr}|b=${includeBuildings}|t=${includeTrees}|v5`)
    .digest('hex');
  const cacheFile = path.join(cacheDir, `${keyHash}.json`);

  let rawJson: { elements: OverpassElement[] } | null = null;

  try {
    const cached = await fs.readFile(cacheFile, 'utf8');
    rawJson = JSON.parse(cached) as { elements: OverpassElement[] };
    onLog?.('Načtena kešovaná data z OpenStreetMap.');
  } catch {
    // Cache miss
  }

  if (!rawJson) {
    const parts: string[] = [
      `way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|track|raceway|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"](${bStr});`,
      `way["landuse"~"^(meadow|farmland|grass|residential|industrial|orchard|vineyard|forest)$"](${bStr});`,
      `way["barrier"~"^(fence|wall|hedge|retaining_wall)$"](${bStr});`,
      `way["waterway"~"^(river|stream|canal)$"](${bStr});`,
      `node["place"~"^(city|town|village|hamlet|suburb)$"](${bStr});`,
      `node["highway"~"^(give_way|stop|crossing)$"](${bStr});`,
    ];
    if (includeBuildings) {
      parts.push(`way["building"](${bStr});`);
    }
    if (includeTrees) {
      parts.push(`node["natural"="tree"](${bStr});`);
      parts.push(`way["natural"~"^(wood|scrub|grassland)$"](${bStr});`);
    }
    parts.push(`way["natural"="water"](${bStr});`);

    const query = `[out:json][timeout:45];(\n${parts.join('\n')}\n);out body geom;`;

    let lastErr: Error | null = null;
    for (const endpoint of OVERPASS_ENDPOINTS) {
      try {
        onLog?.(`Stahuji OpenStreetMap data z ${new URL(endpoint).hostname}...`);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 50_000);
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'User-Agent': USER_AGENT,
          },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
        const parsed = (await res.json()) as { elements?: OverpassElement[] };
        if (parsed && Array.isArray(parsed.elements)) {
          rawJson = { elements: parsed.elements };
          await fs.writeFile(cacheFile, JSON.stringify(rawJson), 'utf8').catch(() => {});
          break;
        }
      } catch (err) {
        lastErr = err as Error;
        onLog?.(`Server ${new URL(endpoint).hostname} selhal (${lastErr.message}), zkouším záložní...`);
      }
    }

    if (!rawJson) {
      throw new Error(`Nepodařilo se stáhnout data z OpenStreetMap: ${lastErr?.message ?? 'Neznámá chyba'}`);
    }
  }

  const roads: OsmRoad[] = [];
  const buildings: OsmBuilding[] = [];
  const trees: OsmTree[] = [];
  const forests: OsmForest[] = [];
  const landuses: OsmLanduse[] = [];
  const barriers: OsmBarrier[] = [];
  const waters: OsmWater[] = [];
  const waterways: OsmWaterway[] = [];
  const places: OsmPlace[] = [];
  const trafficSigns: OsmTrafficSign[] = [];

  for (const el of rawJson.elements) {
    const tags = el.tags ?? {};
    if (el.type === 'node' && el.lat !== undefined && el.lon !== undefined) {
      if (tags.natural === 'tree') {
        const h = tags.height ? parseFloat(tags.height) : 8 + ((el.id * 17) % 8);
        trees.push({ lat: el.lat, lon: el.lon, heightMeters: Number.isNaN(h) ? 10 : Math.max(4, Math.min(24, h)) });
      } else if (tags.place && tags.name) {
        const pk = tags.place.toLowerCase();
        if (pk === 'city' || pk === 'town' || pk === 'village' || pk === 'hamlet' || pk === 'suburb') {
          places.push({ id: el.id, lat: el.lat, lon: el.lon, name: tags.name.trim(), kind: pk });
        }
      } else if (tags.highway === 'give_way' || tags.highway === 'stop' || tags.highway === 'crossing') {
        trafficSigns.push({ id: el.id, lat: el.lat, lon: el.lon, kind: tags.highway });
      }
      continue;
    }

    if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) continue;
    const geom = el.geometry.map((g) => ({ lat: g.lat, lon: g.lon }));

    if (tags.highway) {
      if (tags.area === 'yes') continue;
      const hw = tags.highway;
      const sidewalkTag = (tags.sidewalk || '').toLowerCase();
      const hasSidewalk =
        sidewalkTag === 'both' || sidewalkTag === 'left' || sidewalkTag === 'right' || sidewalkTag === 'yes';
      const bridgeTag = (tags.bridge || '').toLowerCase();
      const tunnelTag = (tags.tunnel || '').toLowerCase();
      const junctionTag = (tags.junction || '').toLowerCase();
      const isTunnel = tunnelTag.length > 0 && tunnelTag !== 'no';
      const isBridge = !isTunnel && ((bridgeTag.length > 0 && bridgeTag !== 'no') || tags.man_made === 'bridge');
      const isRoundabout = junctionTag === 'roundabout' || junctionTag === 'circular';
      const parsedLayer = tags.layer ? parseInt(tags.layer, 10) : 0;

      roads.push({
        id: el.id,
        points: geom,
        nodeIds: el.nodes && el.nodes.length === geom.length ? el.nodes : undefined,
        highway: hw,
        name: tags.name,
        lanes: tags.lanes ? parseInt(tags.lanes, 10) : undefined,
        widthMeters: parseWidth(tags, hw),
        surface: parseSurface(tags, hw),
        oneway: tags.oneway === 'yes' || tags.oneway === '1' || isRoundabout,
        isBridge,
        isTunnel,
        isRoundabout,
        layer: Number.isNaN(parsedLayer) ? 0 : parsedLayer,
        hasSidewalk,
      });
    } else if (tags.building && geom.length >= 4) {
      const dims = parseBuildingDims(tags, el.id);
      const roofTag = (tags['roof:shape'] || '').toLowerCase();
      buildings.push({
        id: el.id,
        footprint: geom,
        heightMeters: dims.height,
        levels: dims.levels,
        hasExplicitHeight: dims.hasExplicitHeight,
        hasExplicitLevels: dims.hasExplicitLevels,
        roofShape: roofTag === 'flat' || dims.levels >= 5 || tags.building === 'industrial' || tags.building === 'warehouse' ? 'flat' : 'gabled',
        buildingType: (tags.building || 'yes').toLowerCase(),
        color: tags['building:colour'],
        roofColor: tags['roof:colour'],
      });
    } else if (tags.waterway && geom.length >= 2) {
      const ww = tags.waterway.toLowerCase();
      if (ww === 'river' || ww === 'stream' || ww === 'canal') {
        let wM = ww === 'river' ? 14 : ww === 'canal' ? 9 : 4.2;
        if (tags.width) {
          const parsedW = parseFloat(tags.width.replace(',', '.'));
          if (!Number.isNaN(parsedW) && parsedW >= 1.5 && parsedW <= 120) wM = parsedW;
        }
        waterways.push({ id: el.id, points: geom, kind: ww, widthMeters: wM });
      }
    } else if (tags.barrier && geom.length >= 2) {
      const bk = tags.barrier.toLowerCase();
      barriers.push({
        id: el.id,
        kind: bk === 'wall' || bk === 'retaining_wall' ? 'wall' : bk === 'hedge' ? 'hedge' : 'fence',
        points: geom,
      });
    } else if ((tags.natural === 'wood' || tags.natural === 'scrub' || tags.landuse === 'forest') && geom.length >= 4) {
      forests.push({ id: el.id, polygon: geom });
    } else if (tags.landuse && geom.length >= 4) {
      const lu = tags.landuse.toLowerCase();
      if (lu === 'meadow' || lu === 'grass') landuses.push({ id: el.id, kind: 'meadow', polygon: geom });
      else if (lu === 'farmland') landuses.push({ id: el.id, kind: 'farmland', polygon: geom });
      else if (lu === 'residential') landuses.push({ id: el.id, kind: 'residential', polygon: geom });
      else if (lu === 'industrial') landuses.push({ id: el.id, kind: 'industrial', polygon: geom });
      else if (lu === 'orchard' || lu === 'vineyard') landuses.push({ id: el.id, kind: 'orchard', polygon: geom });
    } else if (tags.natural === 'water' && geom.length >= 4) {
      waters.push({ id: el.id, polygon: geom });
    }
  }

  const bridgeCount = roads.filter((r) => r.isBridge).length;
  onLog?.(
    `OSM načteno: ${roads.length} silnic (${bridgeCount} mostů), ${buildings.length} budov, ${forests.length} lesů, ${places.length} obcí, ${barriers.length} plotů/zídek, ${waterways.length} vodních toků.`
  );
  return { roads, buildings, trees, forests, landuses, barriers, waters, waterways, places, trafficSigns };
}
