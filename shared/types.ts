export type TrackMode = 'freeroam' | 'rally' | 'circuit';

export type TrackStyle =
  | 'auto'
  | 'central_europe'
  | 'alpine'
  | 'mediterranean'
  | 'japan_touge'
  | 'urban';

export interface LatLng {
  lat: number;
  lon: number;
}

export interface BoundingBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface TrackOptions {
  roadWidthScale: number;
  terrainResolution: 'low' | 'medium' | 'high';
  includeBuildings: boolean;
  includeTrees: boolean;
  includeSatelliteTexture: boolean;
  blockSideRoads: boolean;
  includeCspConfig: boolean;
  pitBoxes: number;
  elevationExaggeration: number;
  style?: TrackStyle;
  country?: string;
  city?: string;
}

export interface TrackGenerationRequest {
  name: string;
  mode: TrackMode;
  bounds: BoundingBox;
  polygon?: LatLng[];
  route?: LatLng[];
  spawnPoint?: LatLng;
  options: TrackOptions;
}

export interface TrackStats {
  areaKm2: number;
  roadCount: number;
  roadLengthMeters: number;
  routeLengthMeters: number;
  buildingCount: number;
  treeCount: number;
  barrierCount: number;
  minElevation: number;
  maxElevation: number;
  elevationGain: number;
  triangleCount: number;
  vertexCount: number;
  kn5SizeBytes: number;
  zipSizeBytes: number;
  meshNodes: number;
  elevationSource?: string;
  imagerySource?: string;
  biomeLabel?: string;
}

export interface ElevationSample {
  distanceMeters: number;
  elevationMeters: number;
  gradePercent: number;
}

export type PreviewCategory =
  | 'terrain'
  | 'road'
  | 'road_aged'
  | 'route'
  | 'asphalt_edge'
  | 'markings'
  | 'gravel'
  | 'kerb'
  | 'ground_warm'
  | 'ground_modern'
  | 'ground_brick'
  | 'ground_ochre'
  | 'ground_sage'
  | 'building_warm'
  | 'building_modern'
  | 'building_brick'
  | 'building_ochre'
  | 'building_sage'
  | 'building_peach'
  | 'building_plinth'
  | 'building_window'
  | 'building_trim'
  | 'building_door'
  | 'building_metal'
  | 'building_chimney'
  | 'roof_tile'
  | 'roof_slate'
  | 'balcony'
  | 'bridge_concrete'
  | 'water'
  | 'fence'
  | 'retaining'
  | 'trunk'
  | 'trunk_birch'
  | 'foliage_deciduous'
  | 'foliage_deciduous_dark'
  | 'foliage_pine'
  | 'bush'
  | 'verge_stone'
  | 'verge_tuft'
  | 'guardrail'
  | 'post'
  | 'chevron'
  | 'village_sign'
  | 'road_sign'
  | 'lamp'
  | 'barrier'
  | 'gantry'
  | 'horizon';

export interface PreviewChunk {
  name: string;
  category: PreviewCategory;
  color: string;
  textureKey?: string;
  alphaTest?: boolean;
  doubleSided?: boolean;
  positions: number[];
  normals: number[];
  indices: number[];
  uvs?: number[];
}

export interface PreviewDummy {
  name: string;
  position: [number, number, number];
  forward: [number, number, number];
}

export interface TrackPreviewData {
  jobId: string;
  trackName: string;
  slug: string;
  mode: TrackMode;
  boundsMeters: { minX: number; maxX: number; minZ: number; maxZ: number; minY: number; maxY: number };
  chunks: PreviewChunk[];
  dummies: PreviewDummy[];
  routePath: [number, number, number][];
  elevationProfile: ElevationSample[];
  stats: TrackStats;
  satelliteDataUrl?: string;
  previewTextures?: Record<string, string>;
}

export interface GenerationJob {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  stage: string;
  logs: string[];
  slug?: string;
  trackName: string;
  mode: TrackMode;
  stats?: TrackStats;
  error?: string;
  createdAt: number;
}

export interface GeocodingResult {
  displayName: string;
  lat: number;
  lon: number;
  country?: string;
  city?: string;
  boundingBox?: BoundingBox;
}

export interface AreaEstimate {
  areaKm2: number;
  widthMeters: number;
  heightMeters: number;
  estimatedSeconds: number;
  warning?: string;
}

export interface SavedTrackItem {
  slug: string;
  zipName: string;
  name: string;
  mode: TrackMode;
  country: string;
  city: string;
  lengthMeters: number;
  pitBoxes: number;
  zipSizeBytes: number;
  createdAt: number;
  installedInAc: boolean;
  previewDataUrl?: string;
  geotags?: [string, string];
}

export interface DesktopSettings {
  acInstallDir: string | null;
  acDetectedAuto: boolean;
  contentManagerPath: string | null;
  tracksOutputDir: string;
}

export type UpdateStateKind =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateStatus {
  state: UpdateStateKind;
  currentVersion: string;
  availableVersion?: string;
  percent?: number;
  bytesPerSecond?: number;
  transferred?: number;
  total?: number;
  message?: string;
}
