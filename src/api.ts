import {
  AreaEstimate,
  BoundingBox,
  DesktopSettings,
  GenerationJob,
  GeocodingResult,
  LatLng,
  SavedTrackItem,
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

export async function fetchDesktopSettings(): Promise<DesktopSettings> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw new Error('Nepodařilo se načíst nastavení');
  return res.json();
}

export async function saveDesktopSettings(patch: {
  acInstallDir?: string | null;
  contentManagerPath?: string | null;
}): Promise<DesktopSettings> {
  const res = await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Nepodařilo se uložit nastavení');
  return data;
}

export async function fetchSavedTracks(): Promise<SavedTrackItem[]> {
  const res = await fetch('/api/tracks');
  if (!res.ok) throw new Error('Nepodařilo se načíst knihovnu tratí');
  return res.json();
}

export async function installTrackToAc(slug: string): Promise<{ ok: boolean; slug: string; installedPath: string }> {
  const res = await fetch(`/api/tracks/${encodeURIComponent(slug)}/install`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Instalace do Assetto Corsa selhala');
  return data;
}

export async function uninstallTrackFromAc(slug: string): Promise<void> {
  const res = await fetch(`/api/tracks/${encodeURIComponent(slug)}/uninstall`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Odinstalace z Assetto Corsa selhala');
}

export async function deleteSavedTrack(slug: string): Promise<void> {
  const res = await fetch(`/api/tracks/${encodeURIComponent(slug)}`, { method: 'DELETE' });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Smazání tratě selhalo');
}

export function getTrackZipDownloadUrl(slugOrZipName: string): string {
  return `/api/tracks/${encodeURIComponent(slugOrZipName)}/download`;
}
