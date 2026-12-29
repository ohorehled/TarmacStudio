import { BoundingBox, TrackMode, TrackStyle } from '../../shared/types.js';

export interface BiomeProfile {
  id: Exclude<TrackStyle, 'auto'>;
  label: string;
  preferAgedAsphaltOnNarrow: boolean;
  markingMinWidthMeters: number;
  centerLineYellow: boolean;
  pineRatio: number;
  treeDensityMult: number;
  bushDensityMult: number;
  rockDensityMult: number;
  addRetainingWallsOnSteepCuts: boolean;
  guardrailCurvatureThreshold: number;
  grassShapeSize: number;
  grassBrightness: number;
  /** RGB tint multipliers for terrain & foliage regional character */
  foliageTint: [number, number, number];
  asphaltBrightness: number;
  facadeWarmWeight: number;
  facadeModernWeight: number;
  facadeBrickWeight: number;
  tileRoofRatio: number;
  balconyChance: number;
  skyTopHex: string;
  skyHorizonHex: string;
  fogHex: string;
}

const PROFILES: Record<Exclude<TrackStyle, 'auto'>, BiomeProfile> = {
  central_europe: {
    id: 'central_europe',
    label: 'Česko / Střední Evropa (venkov & lesy)',
    preferAgedAsphaltOnNarrow: true,
    markingMinWidthMeters: 7.4, // Narrow Czech village & rally roads stay realistic without fake stripes!
    centerLineYellow: false,
    pineRatio: 0.48,
    treeDensityMult: 1.15,
    bushDensityMult: 1.25,
    rockDensityMult: 0.75,
    addRetainingWallsOnSteepCuts: true,
    guardrailCurvatureThreshold: 0.22,
    grassShapeSize: 2.9,
    grassBrightness: 0.88,
    foliageTint: [0.95, 1.0, 0.90],
    asphaltBrightness: 0.92,
    facadeWarmWeight: 0.58,
    facadeModernWeight: 0.24,
    facadeBrickWeight: 0.18,
    tileRoofRatio: 0.72,
    balconyChance: 0.55,
    skyTopHex: '#2f6bb8',
    skyHorizonHex: '#d5e4f0',
    fogHex: '#c9dceb',
  },
  alpine: {
    id: 'alpine',
    label: 'Alpy / Horský průsmyk (skály & jehličnany)',
    preferAgedAsphaltOnNarrow: true,
    markingMinWidthMeters: 6.8,
    centerLineYellow: false,
    pineRatio: 0.82,
    treeDensityMult: 1.25,
    bushDensityMult: 0.9,
    rockDensityMult: 1.85,
    addRetainingWallsOnSteepCuts: true,
    guardrailCurvatureThreshold: 0.15,
    grassShapeSize: 2.4,
    grassBrightness: 0.86,
    foliageTint: [0.88, 0.96, 0.88],
    asphaltBrightness: 0.96,
    facadeWarmWeight: 0.50,
    facadeModernWeight: 0.20,
    facadeBrickWeight: 0.30,
    tileRoofRatio: 0.35,
    balconyChance: 0.70,
    skyTopHex: '#1f58a8',
    skyHorizonHex: '#cfe3f5',
    fogHex: '#c2d8ec',
  },
  mediterranean: {
    id: 'mediterranean',
    label: 'Středomoří / Jih (terakota & slunný asfalt)',
    preferAgedAsphaltOnNarrow: true,
    markingMinWidthMeters: 6.6,
    centerLineYellow: false,
    pineRatio: 0.32,
    treeDensityMult: 0.85,
    bushDensityMult: 1.35,
    rockDensityMult: 1.5,
    addRetainingWallsOnSteepCuts: true,
    guardrailCurvatureThreshold: 0.18,
    grassShapeSize: 2.1,
    grassBrightness: 0.95,
    foliageTint: [1.06, 0.98, 0.82],
    asphaltBrightness: 1.14,
    facadeWarmWeight: 0.74,
    facadeModernWeight: 0.18,
    facadeBrickWeight: 0.08,
    tileRoofRatio: 0.88,
    balconyChance: 0.75,
    skyTopHex: '#1c63c2',
    skyHorizonHex: '#e6e9df',
    fogHex: '#dce2da',
  },
  japan_touge: {
    id: 'japan_touge',
    label: 'Japonsko / Touge (horský les & žluté čáry)',
    preferAgedAsphaltOnNarrow: false,
    markingMinWidthMeters: 5.2,
    centerLineYellow: true,
    pineRatio: 0.74,
    treeDensityMult: 1.45,
    bushDensityMult: 1.3,
    rockDensityMult: 1.2,
    addRetainingWallsOnSteepCuts: true,
    guardrailCurvatureThreshold: 0.14,
    grassShapeSize: 2.6,
    grassBrightness: 0.85,
    foliageTint: [0.90, 1.02, 0.88],
    asphaltBrightness: 0.88,
    facadeWarmWeight: 0.25,
    facadeModernWeight: 0.65,
    facadeBrickWeight: 0.10,
    tileRoofRatio: 0.30,
    balconyChance: 0.65,
    skyTopHex: '#2c68b2',
    skyHorizonHex: '#d9e3e8',
    fogHex: '#cedae2',
  },
  urban: {
    id: 'urban',
    label: 'Město / Okruh (chodníky, pruhy & zástavba)',
    preferAgedAsphaltOnNarrow: false,
    markingMinWidthMeters: 5.8,
    centerLineYellow: false,
    pineRatio: 0.20,
    treeDensityMult: 0.65,
    bushDensityMult: 0.5,
    rockDensityMult: 0.2,
    addRetainingWallsOnSteepCuts: false,
    guardrailCurvatureThreshold: 0.26,
    grassShapeSize: 1.8,
    grassBrightness: 0.90,
    foliageTint: [0.96, 1.02, 0.92],
    asphaltBrightness: 0.94,
    facadeWarmWeight: 0.32,
    facadeModernWeight: 0.50,
    facadeBrickWeight: 0.18,
    tileRoofRatio: 0.40,
    balconyChance: 0.68,
    skyTopHex: '#2e69b5',
    skyHorizonHex: '#dbe4ed',
    fogHex: '#cfd9e4',
  },
};

export function resolveBiomeProfile(
  requested: TrackStyle | undefined,
  bounds: BoundingBox,
  avgElevation: number,
  buildingDensityPerKm2: number,
  mode: TrackMode
): BiomeProfile {
  if (requested && requested !== 'auto' && PROFILES[requested]) {
    return PROFILES[requested];
  }

  const lat = (bounds.south + bounds.north) * 0.5;
  const lon = (bounds.west + bounds.east) * 0.5;

  // Japan bounding box
  if (lat >= 30 && lat <= 46 && lon >= 128 && lon <= 146) {
    return PROFILES.japan_touge;
  }

  // Dense urban center or city circuit
  if (mode === 'circuit' && buildingDensityPerKm2 > 180) {
    return PROFILES.urban;
  }
  if (buildingDensityPerKm2 > 420) {
    return PROFILES.urban;
  }

  // High altitude alpine passes (> 780m in Europe or > 1100m globally)
  if (avgElevation > 780 && lat >= 43 && lat <= 48.5 && lon >= 5 && lon <= 17) {
    return PROFILES.alpine;
  }
  if (avgElevation > 1150) {
    return PROFILES.alpine;
  }

  // Mediterranean belt (Southern France, Spain, Italy, Greece, Croatia coast)
  if (lat >= 35 && lat <= 44.3 && lon >= -10 && lon <= 28) {
    return PROFILES.mediterranean;
  }

  return PROFILES.central_europe;
}
