import { BoundingBox, LatLng, TrackMode } from '../shared/types';

export interface LocationPreset {
  id: string;
  label: string;
  subtitle: string;
  mode: TrackMode;
  center: LatLng;
  zoom: number;
  country: string;
  city: string;
  bounds?: BoundingBox;
  waypoints?: LatLng[];
}

export const LOCATION_PRESETS: LocationPreset[] = [
  {
    id: 'rz-katerinice',
    label: 'RZ Kateřinice',
    subtitle: 'Valašská asfaltová RZ přes Mikulůvku (ČÚZK 2m LiDAR)',
    mode: 'rally',
    center: { lat: 49.403, lon: 17.895 },
    zoom: 14,
    country: 'Czech Republic',
    city: 'Mikulůvka',
    waypoints: [
      { lat: 49.3914, lon: 17.8758 },
      { lat: 49.4018, lon: 17.8895 },
      { lat: 49.4065, lon: 17.9045 },
    ],
  },
  {
    id: 'ecce-homo',
    label: 'Ecce Homo Šternberk',
    subtitle: 'Legendární český závod do vrchu',
    mode: 'rally',
    center: { lat: 49.7365, lon: 17.3095 },
    zoom: 14,
    country: 'Czech Republic',
    city: 'Šternberk',
    waypoints: [
      { lat: 49.7305, lon: 17.2995 },
      { lat: 49.7368, lon: 17.3096 },
      { lat: 49.7420, lon: 17.3210 },
    ],
  },
  {
    id: 'jested',
    label: 'Ještěd Touge',
    subtitle: 'Technické horské serpentiny u Liberce',
    mode: 'rally',
    center: { lat: 50.736, lon: 14.996 },
    zoom: 14,
    country: 'Czech Republic',
    city: 'Liberec',
    waypoints: [
      { lat: 50.7427, lon: 15.0124 },
      { lat: 50.7351, lon: 15.0021 },
      { lat: 50.7327, lon: 14.9854 },
    ],
  },
  {
    id: 'col-de-turini',
    label: 'Col de Turini',
    subtitle: 'Slavná RZ Rallye Monte Carlo',
    mode: 'rally',
    center: { lat: 43.9765, lon: 7.3915 },
    zoom: 14,
    country: 'France',
    city: 'Moulinet',
    waypoints: [
      { lat: 43.9704, lon: 7.3958 },
      { lat: 43.9772, lon: 7.3914 },
      { lat: 43.9818, lon: 7.3865 },
    ],
  },
  {
    id: 'strahov-freeroam',
    label: 'Praha — Strahov',
    subtitle: 'Free Roam & Drift kolem stadionu',
    mode: 'freeroam',
    center: { lat: 50.0806, lon: 14.3885 },
    zoom: 15,
    country: 'Czech Republic',
    city: 'Praha',
    bounds: {
      south: 50.0755,
      west: 14.3805,
      north: 50.0855,
      east: 14.3965,
    },
  },
  {
    id: 'monaco-circuit',
    label: 'Monako — Městský okruh',
    subtitle: 'Ikonický městský okruh v přístavu',
    mode: 'circuit',
    center: { lat: 43.7355, lon: 7.4235 },
    zoom: 15,
    country: 'Monaco',
    city: 'Monte Carlo',
    waypoints: [
      { lat: 43.7347, lon: 7.4214 },
      { lat: 43.7393, lon: 7.4272 },
      { lat: 43.7402, lon: 7.4301 },
      { lat: 43.7367, lon: 7.4241 },
      { lat: 43.7324, lon: 7.4207 },
    ],
  },
];
