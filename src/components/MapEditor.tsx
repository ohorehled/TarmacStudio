import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import {
  Crosshair,
  Layers,
  MapPin,
  Search,
  Loader2,
  Maximize2,
  Compass,
} from 'lucide-react';
import { BoundingBox, GeocodingResult, LatLng, TrackMode } from '../../shared/types';
import { searchLocations } from '../api';

export type FreeRoamTool = 'rect' | 'polygon' | 'spawn';
type MapLayerId = 'cuzk' | 'hybrid' | 'satellite' | 'osm' | 'dark';

interface MapEditorProps {
  visible: boolean;
  mode: TrackMode;
  freeRoamTool: FreeRoamTool;
  bounds: BoundingBox | null;
  polygon: LatLng[];
  spawnPoint: LatLng | null;
  waypoints: LatLng[];
  snappedRoute: LatLng[];
  routeCorridorBounds: BoundingBox | null;
  flyToTarget: { lat: number; lon: number; zoom: number; nonce: number } | null;
  onChangeBounds: (b: BoundingBox | null) => void;
  onAddPolygonPoint: (p: LatLng) => void;
  onSetSpawnPoint: (p: LatLng) => void;
  onAddWaypoint: (p: LatLng) => void;
  onSelectLocationMeta: (meta: { name: string; country?: string; city?: string }) => void;
}

const TILE_LAYERS: Record<MapLayerId, { label: string; url: string; overlayUrl?: string; attribution: string }> = {
  cuzk: {
    label: 'ČÚZK Ortofoto ČR',
    url: 'https://ags.cuzk.gov.cz/arcgis1/rest/services/ORTOFOTO_WM/MapServer/tile/{z}/{y}/{x}',
    overlayUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
    attribution: '&copy; ČÚZK Ortofoto ČR',
  },
  hybrid: {
    label: 'Satelit + Popisky',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    overlayUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
  },
  satellite: {
    label: 'Satelit',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri',
  },
  osm: {
    label: 'OpenStreetMap',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
  },
  dark: {
    label: 'Tmavá mapa',
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap &copy; CARTO',
  },
};

export const MapEditor: React.FC<MapEditorProps> = ({
  visible,
  mode,
  freeRoamTool,
  bounds,
  polygon,
  spawnPoint,
  waypoints,
  snappedRoute,
  routeCorridorBounds,
  flyToTarget,
  onChangeBounds,
  onAddPolygonPoint,
  onSetSpawnPoint,
  onAddWaypoint,
  onSelectLocationMeta,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseLayerRef = useRef<L.TileLayer | null>(null);
  const overlayLayerRef = useRef<L.TileLayer | null>(null);
  const drawGroupRef = useRef<L.LayerGroup | null>(null);

  const dragStartRef = useRef<L.LatLng | null>(null);
  const clickRectStartRef = useRef<L.LatLng | null>(null);
  const tempRectRef = useRef<L.Rectangle | null>(null);

  // Keep latest callbacks/props in ref so Leaflet event handlers never go stale
  const propsRef = useRef({
    mode,
    freeRoamTool,
    onChangeBounds,
    onAddPolygonPoint,
    onSetSpawnPoint,
    onAddWaypoint,
  });
  propsRef.current = {
    mode,
    freeRoamTool,
    onChangeBounds,
    onAddPolygonPoint,
    onSetSpawnPoint,
    onAddWaypoint,
  };

  const [layerId, setLayerId] = useState<MapLayerId>('hybrid');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<GeocodingResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [showLayerMenu, setShowLayerMenu] = useState(false);

  // Initialize Leaflet map once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [49.7365, 17.3095],
      zoom: 14,
      zoomControl: false,
      boxZoom: false,
      preferCanvas: true,
    });
    L.control.zoom({ position: 'bottomright' }).addTo(map);

    const drawGroup = L.layerGroup().addTo(map);
    drawGroupRef.current = drawGroup;
    mapRef.current = map;

    // Click handler for rect (2-click), polygon, spawn, and rally/circuit waypoints
    map.on('click', (e: L.LeafletMouseEvent) => {
      const { mode: curMode, freeRoamTool: curTool } = propsRef.current;
      const pt: LatLng = { lat: e.latlng.lat, lon: e.latlng.lng };

      if (curMode === 'freeroam') {
        if (curTool === 'rect') {
          if (!clickRectStartRef.current) {
            clickRectStartRef.current = e.latlng;
            if (tempRectRef.current) {
              tempRectRef.current.remove();
              tempRectRef.current = null;
            }
          } else {
            const b = L.latLngBounds(clickRectStartRef.current, e.latlng);
            clickRectStartRef.current = null;
            if (tempRectRef.current) {
              tempRectRef.current.remove();
              tempRectRef.current = null;
            }
            if (b.getNorth() - b.getSouth() > 0.0003 && b.getEast() - b.getWest() > 0.0003) {
              propsRef.current.onChangeBounds({
                south: b.getSouth(),
                west: b.getWest(),
                north: b.getNorth(),
                east: b.getEast(),
              });
            }
          }
        } else if (curTool === 'polygon') {
          propsRef.current.onAddPolygonPoint(pt);
        } else if (curTool === 'spawn') {
          propsRef.current.onSetSpawnPoint(pt);
        }
      } else {
        propsRef.current.onAddWaypoint(pt);
      }
    });

    // Shift+Drag shortcut when freeRoamTool === 'rect'
    map.on('mousedown', (e: L.LeafletMouseEvent) => {
      const { mode: curMode, freeRoamTool: curTool } = propsRef.current;
      if (curMode === 'freeroam' && curTool === 'rect' && e.originalEvent.button === 0 && e.originalEvent.shiftKey) {
        map.dragging.disable();
        clickRectStartRef.current = null;
        dragStartRef.current = e.latlng;
        if (tempRectRef.current) {
          tempRectRef.current.remove();
          tempRectRef.current = null;
        }
      }
    });

    map.on('mousemove', (e: L.LeafletMouseEvent) => {
      const anchor = dragStartRef.current ?? clickRectStartRef.current;
      if (!anchor) return;
      const b = L.latLngBounds(anchor, e.latlng);
      if (!tempRectRef.current) {
        tempRectRef.current = L.rectangle(b, {
          color: '#f97316',
          weight: 2,
          fillColor: '#f97316',
          fillOpacity: 0.18,
          dashArray: '6 4',
        }).addTo(map);
      } else {
        tempRectRef.current.setBounds(b);
      }
    });

    const finishDrag = (e: L.LeafletMouseEvent) => {
      if (!dragStartRef.current) return;
      const b = L.latLngBounds(dragStartRef.current, e.latlng);
      dragStartRef.current = null;
      map.dragging.enable();
      if (tempRectRef.current) {
        tempRectRef.current.remove();
        tempRectRef.current = null;
      }
      if (b.getNorth() - b.getSouth() > 0.0003 && b.getEast() - b.getWest() > 0.0003) {
        propsRef.current.onChangeBounds({
          south: b.getSouth(),
          west: b.getWest(),
          north: b.getNorth(),
          east: b.getEast(),
        });
      }
    };

    map.on('mouseup', finishDrag);

    // Ensure Leaflet immediately recalculates viewport size whenever container resizes or tab becomes visible!
    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Refresh Leaflet tiles and cancel any partial rectangle draft when mode/tool/visibility changes
  useEffect(() => {
    clickRectStartRef.current = null;
    dragStartRef.current = null;
    if (tempRectRef.current) {
      tempRectRef.current.remove();
      tempRectRef.current = null;
    }
    if (visible && mapRef.current) {
      const m = mapRef.current;
      requestAnimationFrame(() => {
        m.invalidateSize({ animate: false });
      });
    }
  }, [visible, mode, freeRoamTool]);

  // Update tile layers when layerId changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (baseLayerRef.current) {
      map.removeLayer(baseLayerRef.current);
      baseLayerRef.current = null;
    }
    if (overlayLayerRef.current) {
      map.removeLayer(overlayLayerRef.current);
      overlayLayerRef.current = null;
    }

    const cfg = TILE_LAYERS[layerId];
    baseLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: 19,
    }).addTo(map);

    if (cfg.overlayUrl) {
      overlayLayerRef.current = L.tileLayer(cfg.overlayUrl, {
        maxZoom: 19,
        opacity: 0.78,
      }).addTo(map);
    }
  }, [layerId]);

  // Fly to preset or searched location
  useEffect(() => {
    if (!flyToTarget || !mapRef.current) return;
    mapRef.current.flyTo([flyToTarget.lat, flyToTarget.lon], flyToTarget.zoom, { duration: 0.85 });
  }, [flyToTarget]);

  // Render overlays (area bounds, polygon, spawn, waypoints, snapped route)
  useEffect(() => {
    const group = drawGroupRef.current;
    if (!group) return;
    group.clearLayers();

    if (mode === 'freeroam') {
      if (polygon.length >= 2) {
        L.polygon(
          polygon.map((p) => [p.lat, p.lon] as [number, number]),
          {
            color: '#f97316',
            weight: 2.5,
            fillColor: '#f97316',
            fillOpacity: 0.16,
          }
        ).addTo(group);

        polygon.forEach((p, idx) => {
          L.circleMarker([p.lat, p.lon], {
            radius: 5,
            color: '#fff',
            weight: 2,
            fillColor: '#f97316',
            fillOpacity: 1,
          })
            .bindTooltip(`Bod ${idx + 1}`, { direction: 'top', offset: [0, -6] })
            .addTo(group);
        });
      } else if (bounds) {
        L.rectangle(
          [
            [bounds.south, bounds.west],
            [bounds.north, bounds.east],
          ],
          {
            color: '#f97316',
            weight: 2.5,
            fillColor: '#f97316',
            fillOpacity: 0.14,
          }
        ).addTo(group);
      }

      if (spawnPoint) {
        const spawnIcon = L.divIcon({
          className: '',
          html: `<div style="width:24px;height:24px;border-radius:9999px;background:#10b981;border:2.5px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;color:#fff;">S</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        });
        L.marker([spawnPoint.lat, spawnPoint.lon], { icon: spawnIcon })
          .bindTooltip('Spawn bod (AC_START_0)', { direction: 'top', offset: [0, -12] })
          .addTo(group);
      }
    } else {
      // Corridor bounding box preview around Rally / Circuit route
      if (routeCorridorBounds) {
        L.rectangle(
          [
            [routeCorridorBounds.south, routeCorridorBounds.west],
            [routeCorridorBounds.north, routeCorridorBounds.east],
          ],
          {
            color: '#38bdf8',
            weight: 1.5,
            dashArray: '5 5',
            fillColor: '#38bdf8',
            fillOpacity: 0.06,
          }
        ).addTo(group);
      }

      // Snapped road route line
      const linePts = snappedRoute.length >= 2 ? snappedRoute : waypoints;
      if (linePts.length >= 2) {
        const latLngs = linePts.map((p) => [p.lat, p.lon] as [number, number]);
        if (mode === 'circuit' && snappedRoute.length < 2) {
          latLngs.push([linePts[0].lat, linePts[0].lon]);
        }
        // Dark outer glow
        L.polyline(latLngs, { color: '#090b10', weight: 8, opacity: 0.75 }).addTo(group);
        // Racing accent line
        L.polyline(latLngs, {
          color: mode === 'circuit' ? '#06b6d4' : '#f97316',
          weight: 4.5,
          opacity: 0.98,
        }).addTo(group);
      }

      // Waypoint pins
      waypoints.forEach((p, idx) => {
        const isStart = idx === 0;
        const isFinish = mode === 'rally' && idx === waypoints.length - 1 && waypoints.length > 1;
        const bg = isStart ? '#10b981' : isFinish ? '#ef4444' : '#f97316';
        const label = isStart ? 'S' : isFinish ? 'C' : String(idx + 1);
        const icon = L.divIcon({
          className: '',
          html: `<div style="width:24px;height:24px;border-radius:9999px;background:${bg};border:2.5px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,0.65);display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff;">${label}</div>`,
          iconSize: [24, 24],
          iconAnchor: [12, 12],
        });
        L.marker([p.lat, p.lon], { icon })
          .bindTooltip(
            isStart ? 'Start trasy' : isFinish ? 'Cíl RZ (Finish)' : `Průjezdní bod ${idx + 1}`,
            { direction: 'top', offset: [0, -12] }
          )
          .addTo(group);
      });
    }
  }, [mode, bounds, polygon, spawnPoint, waypoints, snappedRoute, routeCorridorBounds]);

  const handleSelectCurrentView = () => {
    const map = mapRef.current;
    if (!map) return;
    const b = map.getBounds();
    const latPad = (b.getNorth() - b.getSouth()) * 0.14;
    const lonPad = (b.getEast() - b.getWest()) * 0.14;
    onChangeBounds({
      south: b.getSouth() + latPad,
      west: b.getWest() + lonPad,
      north: b.getNorth() - latPad,
      east: b.getEast() - lonPad,
    });
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (searchQuery.trim().length < 2) return;
    setSearching(true);
    try {
      const res = await searchLocations(searchQuery.trim());
      setSearchResults(res);
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const pickSearchResult = (res: GeocodingResult) => {
    setSearchResults([]);
    setSearchQuery(res.displayName.split(',')[0]);
    const map = mapRef.current;
    if (map) {
      map.flyTo([res.lat, res.lon], 14, { duration: 0.9 });
    }
    onSelectLocationMeta({
      name: res.city || res.displayName.split(',')[0],
      country: res.country,
      city: res.city,
    });
  };

  const hintText =
    mode === 'freeroam'
      ? freeRoamTool === 'rect'
        ? 'Klikněte na 2 protější rohy na mapě (nebo Shift + táhněte) pro výběr oblasti, případně stiskněte „Vybrat aktuální výřez“.'
        : freeRoamTool === 'polygon'
        ? 'Klikejte na mapu pro přidání vrcholů vlastního polygonu oblasti (min. 3 body).'
        : 'Klikněte na libovolnou silnici v oblasti pro umístění startovního spawnu.'
      : mode === 'rally'
      ? 'Klikejte postupně na silnice (Start → průjezdní body → Cíl). Trasa se automaticky přichytí k reálným silnicím.'
      : 'Naklikejte alespoň 3 body okruhu v pořadí jízdy — okruh se automaticky uzavře zpět na start.';

  const useCrosshair = mode !== 'freeroam' || freeRoamTool !== 'rect';

  return (
    <div className={`relative w-full h-full overflow-hidden ${useCrosshair ? 'map-crosshair' : ''}`}>
      {/* Keep className static on the Leaflet mount node so React NEVER strips runtime leaflet-* classes! */}
      <div ref={containerRef} className="w-full h-full" />

      {/* Top floating toolbar (flex-wrapped so search & buttons NEVER overlap on narrower windows) */}
      <div className="absolute top-3 left-3 right-3 z-[900] flex flex-wrap items-start justify-between gap-2 pointer-events-none">
        <div className="pointer-events-auto w-full sm:w-[320px] max-w-full">
          <form onSubmit={handleSearch} className="relative flex items-center">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3.5 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Vyhledej město, průsmyk, obec nebo silnici..."
              className="w-full pl-10 pr-10 py-2 bg-zinc-950/90 border border-zinc-700/80 rounded-xl text-xs sm:text-sm text-zinc-100 placeholder-zinc-500 shadow-2xl backdrop-blur-md focus:outline-none focus:border-orange-500"
            />
            {searching && (
              <Loader2 className="w-4 h-4 text-orange-400 animate-spin absolute right-3.5" />
            )}
          </form>

          {searchResults.length > 0 && (
            <div className="mt-1.5 bg-zinc-950/95 border border-zinc-800 rounded-xl shadow-2xl overflow-hidden backdrop-blur-md divide-y divide-zinc-800/80">
              {searchResults.map((r, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => pickSearchResult(r)}
                  className="w-full px-3.5 py-2.5 text-left hover:bg-zinc-800/80 transition flex items-start gap-2.5 cursor-pointer"
                >
                  <MapPin className="w-4 h-4 text-orange-400 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-zinc-100 truncate">
                      {r.displayName.split(',')[0]}
                    </div>
                    <div className="text-[11px] text-zinc-400 truncate">{r.displayName}</div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="pointer-events-auto flex items-center gap-2 ml-auto">
          {mode === 'freeroam' && (
            <button
              type="button"
              onClick={handleSelectCurrentView}
              className="flex items-center gap-1.5 px-3 py-2 bg-orange-500 hover:bg-orange-400 text-zinc-950 font-semibold text-xs rounded-xl shadow-xl transition cursor-pointer whitespace-nowrap"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              Vybrat aktuální výřez
            </button>
          )}

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowLayerMenu((v) => !v)}
              className="flex items-center gap-1.5 px-3 py-2 bg-zinc-950/90 hover:bg-zinc-900 border border-zinc-700/80 text-zinc-200 text-xs font-medium rounded-xl shadow-xl backdrop-blur-md transition cursor-pointer whitespace-nowrap"
            >
              <Layers className="w-3.5 h-3.5 text-orange-400" />
              {TILE_LAYERS[layerId].label}
            </button>

            {showLayerMenu && (
              <div className="absolute right-0 mt-1.5 w-44 bg-zinc-950/95 border border-zinc-800 rounded-xl shadow-2xl overflow-hidden backdrop-blur-md">
                {(Object.keys(TILE_LAYERS) as MapLayerId[]).map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setLayerId(id);
                      setShowLayerMenu(false);
                    }}
                    className={`w-full px-3.5 py-2 text-left text-xs transition flex items-center justify-between cursor-pointer ${
                      layerId === id
                        ? 'bg-orange-500/20 text-orange-300 font-semibold'
                        : 'text-zinc-300 hover:bg-zinc-800/80'
                    }`}
                  >
                    {TILE_LAYERS[id].label}
                    {layerId === id && <span className="w-1.5 h-1.5 rounded-full bg-orange-400" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom instruction banner */}
      <div className="absolute bottom-4 left-3 right-14 z-[900] flex justify-center pointer-events-none">
        <div className="pointer-events-auto inline-flex items-center gap-2 px-3.5 py-2 bg-zinc-950/90 border border-zinc-800 rounded-2xl shadow-2xl backdrop-blur-md text-[11px] sm:text-xs text-zinc-300 max-w-full">
          {mode === 'freeroam' ? (
            <Crosshair className="w-3.5 h-3.5 text-orange-400 shrink-0" />
          ) : (
            <Compass className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
          )}
          <span className="leading-snug">{hintText}</span>
        </div>
      </div>
    </div>
  );
};
