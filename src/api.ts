import {
  AreaEstimate,
  BoundingBox,
  GenerationJob,
  GeocodingResult,
  LatLng,
  TrackGenerationRequest,
  TrackPreviewData,
} from '../shared/types';

export async function searchLocations(query: string): Promise<GeocodingResult[]> {
  const res = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`);
  if (!res.ok) throw new Error('Vyhledávání místa selhalo');
  return res.json();
}

export async function snapRoute(
  waypoints: LatLng[],
  closeLoop: boolean
): Promise<{ points: LatLng[]; distanceMeters: number }> {
  const res = await fetch('/api/route/snap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ waypoints, closeLoop }),
  });
  if (!res.ok) throw new Error('Přichycení trasy selhalo');
  return res.json();
}

export async function estimateArea(bounds: BoundingBox): Promise<AreaEstimate> {
  const res = await fetch('/api/estimate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bounds }),
  });
  if (!res.ok) throw new Error('Výpočet plochy selhal');
  return res.json();
}

export async function startGeneration(req: TrackGenerationRequest): Promise<GenerationJob> {
  const res = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Nepodařilo se spustit generování');
  return data;
}

export async function fetchJob(jobId: string): Promise<GenerationJob> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  if (!res.ok) throw new Error('Nepodařilo se načíst stav úlohy');
  return res.json();
}

export async function fetchPreview(jobId: string): Promise<TrackPreviewData> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/preview`);
  if (!res.ok) throw new Error('Nepodařilo se načíst 3D náhled');
  return res.json();
}

export function getDownloadUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/download`;
}
