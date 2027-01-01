import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  Download,
  Eye,
  Play,
  Pause,
  RotateCcw,
  Box,
  Trees,
  Globe,
  Flag,
  Car,
  HardDriveDownload,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import { TrackPreviewData } from '../../shared/types';
import { ElevationChart } from './ElevationChart';
import { getDownloadUrl } from '../api';

interface Track3DPreviewProps {
  preview: TrackPreviewData;
  isInstalledInAc?: boolean;
  installingToAc?: boolean;
  onInstallToAc?: () => void;
  onExportZip?: () => void;
}

function createSkyDome(): THREE.Mesh {
  const geo = new THREE.SphereGeometry(6500, 32, 16);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      topColor: { value: new THREE.Color('#2b65b0') },
      midColor: { value: new THREE.Color('#8ab6de') },
      horizonColor: { value: new THREE.Color('#d8e6f2') },
      groundColor: { value: new THREE.Color('#6b7a68') },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      uniform vec3 topColor;
      uniform vec3 midColor;
      uniform vec3 horizonColor;
      uniform vec3 groundColor;
      varying vec3 vWorldPos;
      void main() {
        float h = normalize(vWorldPos).y;
        vec3 col;
        if (h < 0.0) {
          col = mix(horizonColor, groundColor, clamp(-h * 3.0, 0.0, 1.0));
        } else if (h < 0.25) {
          col = mix(horizonColor, midColor, smoothstep(0.0, 0.25, h));
        } else {
          col = mix(midColor, topColor, smoothstep(0.25, 0.85, h));
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  return new THREE.Mesh(geo, mat);
}

export const Track3DPreview: React.FC<Track3DPreviewProps> = ({
  preview,
  isInstalledInAc = false,
  installingToAc = false,
  onInstallToAc,
  onExportZip,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [flythrough, setFlythrough] = useState(false);
  const [driverCam, setDriverCam] = useState(true);
  const [wireframe, setWireframe] = useState(false);
  const [showBuildings, setShowBuildings] = useState(true);
  const [showTrees, setShowTrees] = useState(true);
  const [showDummies, setShowDummies] = useState(false);
  const [useSatellite, setUseSatellite] = useState(Boolean(preview.satelliteDataUrl));

  const stateRef = useRef({
    flythrough: false,
    driverCam: true,
    flyProgress: 0,
  });
  stateRef.current.flythrough = flythrough;
  stateRef.current.driverCam = driverCam;

  const meshesByGroupRef = useRef<Map<string, THREE.Object3D[]>>(new Map());
  const terrainMatRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const satTexRef = useRef<THREE.Texture | null>(null);
  const fallbackTerrainTexRef = useRef<THREE.Texture | null>(null);
  const resetCamRef = useRef<(() => void) | null>(null);
  const jumpToStartRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth || 900;
    const height = container.clientHeight || 600;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#c8dced');
    scene.fog = new THREE.FogExp2('#c8dced', 0.00032);

    const camera = new THREE.PerspectiveCamera(62, width / height, 0.35, 10000);
    const b = preview.boundsMeters;
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    const cy = (b.minY + b.maxY) * 0.5;
    const span = Math.max(200, b.maxX - b.minX, b.maxZ - b.minZ);

    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.maxPolarAngle = Math.PI * 0.495;

    const sky = createSkyDome();
    sky.position.set(cx, cy, cz);
    scene.add(sky);

    // Jump right onto the road start looking down the stage!
    const jumpToRoadStart = () => {
      if (preview.routePath.length >= 6) {
        const p0 = preview.routePath[2];
        const p1 = preview.routePath[Math.min(preview.routePath.length - 1, 8)];
        camera.position.set(p0[0], p0[1] + 2.1, p0[2]);
        controls.target.set(p1[0], p1[1] + 1.2, p1[2]);
        controls.update();
      } else {
        camera.position.set(cx + span * 0.35, cy + span * 0.32, cz + span * 0.42);
        controls.target.set(cx, cy, cz);
        controls.update();
      }
    };

    const resetCamera = () => {
      camera.position.set(cx + span * 0.38, cy + span * 0.34, cz + span * 0.46);
      controls.target.set(cx, cy, cz);
      controls.update();
    };
    resetCamRef.current = resetCamera;
    jumpToStartRef.current = jumpToRoadStart;
    jumpToRoadStart();

    // Realistic crisp daylight lighting
    const hemi = new THREE.HemisphereLight('#cde4ff', '#4b5a3d', 0.85);
    scene.add(hemi);

    const sun = new THREE.DirectionalLight('#fff6e5', 2.15);
    sun.position.set(cx + span * 0.65, cy + span * 0.95, cz - span * 0.45);
    sun.castShadow = true;
    sun.shadow.mapSize.width = 2048;
    sun.shadow.mapSize.height = 2048;
    const shadowRad = Math.min(900, span * 0.6);
    sun.shadow.camera.left = -shadowRad;
    sun.shadow.camera.right = shadowRad;
    sun.shadow.camera.top = shadowRad;
    sun.shadow.camera.bottom = -shadowRad;
    sun.shadow.camera.near = 10;
    sun.shadow.camera.far = span * 3;
    sun.shadow.bias = -0.0005;
    sun.target.position.set(cx, cy, cz);
    scene.add(sun);
    scene.add(sun.target);

    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    const texLoader = new THREE.TextureLoader();
    const loadedTextures: THREE.Texture[] = [];

    const loadTex = (url: string, repeat: boolean, flipY = true): THREE.Texture => {
      const t = texLoader.load(url);
      t.colorSpace = THREE.SRGBColorSpace;
      t.anisotropy = maxAniso;
      t.flipY = flipY;
      if (repeat) {
        t.wrapS = THREE.RepeatWrapping;
        t.wrapT = THREE.RepeatWrapping;
      } else {
        t.wrapS = THREE.ClampToEdgeWrapping;
        t.wrapT = THREE.ClampToEdgeWrapping;
      }
      loadedTextures.push(t);
      return t;
    };

    const previewTexMap = new Map<string, THREE.Texture>();
    if (preview.previewTextures) {
      for (const [k, url] of Object.entries(preview.previewTextures)) {
        previewTexMap.set(k, loadTex(url, true, false));
      }
    }

    let satTexture: THREE.Texture | null = null;
    if (preview.satelliteDataUrl) {
      satTexture = loadTex(preview.satelliteDataUrl, false, false);
      satTexRef.current = satTexture;
    }
    fallbackTerrainTexRef.current = previewTexMap.get('terrain') ?? null;

    const groupMap = new Map<string, THREE.Object3D[]>();
    const registerGroup = (grp: string, obj: THREE.Object3D) => {
      const list = groupMap.get(grp) ?? [];
      list.push(obj);
      groupMap.set(grp, list);
    };

    for (const chunk of preview.chunks) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(chunk.positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(chunk.normals, 3));
      if (chunk.uvs && chunk.uvs.length > 0) {
        geo.setAttribute('uv', new THREE.Float32BufferAttribute(chunk.uvs, 2));
      }
      geo.setIndex(chunk.indices);

      const isTerrain = chunk.category === 'terrain';
      const isRoad =
        chunk.category === 'road' ||
        chunk.category === 'road_aged' ||
        chunk.category === 'route';
      const isBuilding =
        chunk.category === 'ground_warm' ||
        chunk.category === 'ground_modern' ||
        chunk.category === 'ground_brick' ||
        chunk.category === 'ground_ochre' ||
        chunk.category === 'ground_sage' ||
        chunk.category === 'building_warm' ||
        chunk.category === 'building_modern' ||
        chunk.category === 'building_brick' ||
        chunk.category === 'building_ochre' ||
        chunk.category === 'building_sage' ||
        chunk.category === 'building_peach' ||
        chunk.category === 'building_plinth' ||
        chunk.category === 'building_window' ||
        chunk.category === 'building_trim' ||
        chunk.category === 'building_door' ||
        chunk.category === 'building_metal' ||
        chunk.category === 'building_chimney' ||
        chunk.category === 'roof_tile' ||
        chunk.category === 'roof_slate' ||
        chunk.category === 'balcony' ||
        chunk.category === 'fence';
      const isWater = chunk.category === 'water';
      const isBridge = chunk.category === 'bridge_concrete';
      const isTree =
        chunk.category === 'trunk' ||
        chunk.category === 'trunk_birch' ||
        chunk.category === 'foliage_deciduous' ||
        chunk.category === 'foliage_deciduous_dark' ||
        chunk.category === 'foliage_pine' ||
        chunk.category === 'bush' ||
        chunk.category === 'verge_tuft';
      const isMetallic =
        chunk.category === 'guardrail' ||
        chunk.category === 'lamp' ||
        chunk.category === 'gantry' ||
        chunk.category === 'balcony' ||
        chunk.category === 'building_metal' ||
        chunk.category === 'building_window';
      const isHorizon = chunk.category === 'horizon';

      const mappedTex = isTerrain
        ? satTexture ?? fallbackTerrainTexRef.current
        : chunk.textureKey
        ? previewTexMap.get(chunk.textureKey) ?? null
        : null;

      const mat = isHorizon
        ? new THREE.MeshBasicMaterial({
            map: mappedTex,
            alphaTest: 0.35,
            side: THREE.DoubleSide,
            fog: false,
          })
        : new THREE.MeshStandardMaterial({
            color: mappedTex ? '#ffffff' : chunk.color,
            map: mappedTex,
            alphaTest: chunk.alphaTest ? 0.40 : 0,
            side: chunk.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
            roughness: isWater ? 0.16 : isTerrain ? 0.96 : isRoad ? 0.80 : isMetallic ? 0.45 : isTree ? 0.90 : 0.84,
            metalness: isWater ? 0.28 : isMetallic ? 0.5 : 0.03,
            polygonOffset: isRoad || chunk.category === 'gravel' || chunk.category === 'asphalt_edge' || chunk.category === 'markings',
            polygonOffsetFactor:
              chunk.category === 'markings'
                ? -4
                : chunk.category === 'asphalt_edge'
                ? -3
                : chunk.category === 'route'
                ? -2
                : -1,
          });

      if (isTerrain && mat instanceof THREE.MeshStandardMaterial) terrainMatRef.current = mat;

      const mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = !isHorizon && !chunk.alphaTest;
      mesh.castShadow =
        !isHorizon &&
        (isBuilding ||
          isTree ||
          isMetallic ||
          isBridge ||
          chunk.category === 'barrier' ||
          chunk.category === 'post' ||
          chunk.category === 'chevron' ||
          chunk.category === 'village_sign' ||
          chunk.category === 'road_sign' ||
          chunk.category === 'verge_stone' ||
          chunk.category === 'retaining');
      scene.add(mesh);

      if (isBuilding) registerGroup('building', mesh);
      else if (isTree) registerGroup('tree', mesh);
      else registerGroup('world', mesh);
    }

    // Optional racing spine + AC timing dummies (off by default for a clean photoreal look!)
    if (preview.routePath.length >= 2) {
      const pts = preview.routePath.map((p) => new THREE.Vector3(p[0], p[1] + 0.35, p[2]));
      const lineGeo = new THREE.BufferGeometry().setFromPoints(pts);
      const lineMat = new THREE.LineBasicMaterial({
        color: preview.mode === 'circuit' ? '#06b6d4' : '#f97316',
      });
      const routeLine = new THREE.Line(lineGeo, lineMat);
      routeLine.visible = showDummies;
      scene.add(routeLine);
      registerGroup('dummy', routeLine);
    }

    const pinGeo = new THREE.ConeGeometry(1.3, 4.2, 8);
    pinGeo.rotateX(Math.PI);
    for (const d of preview.dummies) {
      const isStart = d.name === 'AC_START_0' || d.name.startsWith('AC_AB_START');
      const isFinish = d.name.startsWith('AC_AB_FINISH');
      const isTime = d.name.startsWith('AC_TIME_');
      if (!isStart && !isFinish && !isTime) continue;

      const color = isStart ? '#10b981' : isFinish ? '#ef4444' : '#38bdf8';
      const mat = new THREE.MeshBasicMaterial({ color });
      const pin = new THREE.Mesh(pinGeo, mat);
      pin.position.set(d.position[0], d.position[1] + 3.2, d.position[2]);
      pin.visible = showDummies;
      scene.add(pin);
      registerGroup('dummy', pin);
    }

    meshesByGroupRef.current = groupMap;

    const onResize = () => {
      if (!container) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      }
    };
    const ro = new ResizeObserver(onResize);
    ro.observe(container);

    let rafId = 0;
    const clock = new THREE.Clock();
    const routePts = preview.routePath;

    const animate = () => {
      rafId = requestAnimationFrame(animate);
      const dt = Math.min(0.05, clock.getDelta());

      if (stateRef.current.flythrough && routePts.length >= 2) {
        stateRef.current.flyProgress = (stateRef.current.flyProgress + dt * 0.032) % 1;
        const floatIdx = stateRef.current.flyProgress * (routePts.length - 1);
        const i0 = Math.floor(floatIdx);
        const i1 = Math.min(routePts.length - 1, i0 + 1);
        const frac = floatIdx - i0;
        const p0 = routePts[i0];
        const p1 = routePts[i1];

        const camHeight = stateRef.current.driverCam ? 1.55 : 6.5;
        const lookAhead = stateRef.current.driverCam ? 6 : 10;
        const camX = p0[0] + (p1[0] - p0[0]) * frac;
        const camY = p0[1] + (p1[1] - p0[1]) * frac + camHeight;
        const camZ = p0[2] + (p1[2] - p0[2]) * frac;

        const lookIdx = Math.min(routePts.length - 1, i0 + lookAhead);
        const lp = routePts[lookIdx];

        camera.position.lerp(new THREE.Vector3(camX, camY, camZ), 0.16);
        controls.target.lerp(new THREE.Vector3(lp[0], lp[1] + (stateRef.current.driverCam ? 1.15 : 1.5), lp[2]), 0.16);
      }

      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      loadedTextures.forEach((t) => t.dispose());
    };
  }, [preview]);

  useEffect(() => {
    const map = meshesByGroupRef.current;
    (map.get('building') ?? []).forEach((o) => (o.visible = showBuildings));
    (map.get('tree') ?? []).forEach((o) => (o.visible = showTrees));
    (map.get('dummy') ?? []).forEach((o) => (o.visible = showDummies));

    map.forEach((objs) => {
      objs.forEach((o) => {
        if (o instanceof THREE.Mesh && o.material instanceof THREE.MeshStandardMaterial) {
          o.material.wireframe = wireframe;
        }
      });
    });

    if (terrainMatRef.current) {
      terrainMatRef.current.map =
        useSatellite && satTexRef.current ? satTexRef.current : fallbackTerrainTexRef.current;
      terrainMatRef.current.color.set(
        useSatellite && satTexRef.current ? '#ffffff' : fallbackTerrainTexRef.current ? '#ffffff' : '#4b6b3e'
      );
      terrainMatRef.current.needsUpdate = true;
    }
  }, [wireframe, showBuildings, showTrees, showDummies, useSatellite]);

  const { stats } = preview;

  return (
    <div className="relative w-full h-full bg-sky-950 overflow-hidden">
      <div ref={mountRef} className="w-full h-full" />

      {/* Top left toolbar */}
      <div className="absolute top-4 left-4 z-20 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setFlythrough((v) => !v)}
          disabled={preview.routePath.length < 2}
          className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-semibold shadow-xl transition cursor-pointer ${
            flythrough
              ? 'bg-orange-500 text-zinc-950'
              : 'bg-zinc-950/85 hover:bg-zinc-900 border border-zinc-700/80 text-zinc-100 backdrop-blur-md'
          }`}
        >
          {flythrough ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 text-orange-400" />}
          {flythrough ? 'Zastavit průlet' : 'Průlet po trati'}
        </button>

        <button
          type="button"
          onClick={() => {
            setDriverCam((v) => !v);
            if (!flythrough) jumpToStartRef.current?.();
          }}
          className={`flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium shadow-xl transition cursor-pointer backdrop-blur-md border ${
            driverCam
              ? 'bg-zinc-950/90 border-orange-500/60 text-orange-300'
              : 'bg-zinc-950/85 border-zinc-700/80 text-zinc-200 hover:bg-zinc-900'
          }`}
          title="Přepnout výšku kamery (pohled z auta vs. dron)"
        >
          <Car className="w-3.5 h-3.5" />
          {driverCam ? 'Pohled z auta' : 'Pohled z dronu'}
        </button>

        <button
          type="button"
          onClick={() => {
            setFlythrough(false);
            resetCamRef.current?.();
          }}
          className="flex items-center gap-1.5 px-3 py-2 bg-zinc-950/85 hover:bg-zinc-900 border border-zinc-700/80 rounded-xl text-xs text-zinc-200 shadow-xl backdrop-blur-md transition cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Celý pohled
        </button>

        <div className="flex items-center gap-1 p-1 bg-zinc-950/85 border border-zinc-800 rounded-xl backdrop-blur-md">
          {preview.satelliteDataUrl && (
            <button
              type="button"
              onClick={() => setUseSatellite((v) => !v)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
                useSatellite ? 'bg-zinc-800 text-orange-300' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Globe className="w-3 h-3" /> Satelit
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowBuildings((v) => !v)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
              showBuildings ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300'
            }`}
          >
            <Box className="w-3 h-3" /> Budovy
          </button>
          <button
            type="button"
            onClick={() => setShowTrees((v) => !v)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
              showTrees ? 'bg-zinc-800 text-emerald-300' : 'text-zinc-500 hover:text-zinc-300'
            }`}
          >
            <Trees className="w-3 h-3" /> 3D Stromy
          </button>
          <button
            type="button"
            onClick={() => setShowDummies((v) => !v)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
              showDummies ? 'bg-zinc-800 text-cyan-300' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Flag className="w-3 h-3" /> Časomíra
          </button>
          <button
            type="button"
            onClick={() => setWireframe((v) => !v)}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-medium flex items-center gap-1 transition cursor-pointer ${
              wireframe ? 'bg-orange-500/20 text-orange-300' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Eye className="w-3 h-3" /> Síť
          </button>
        </div>
      </div>

      {/* Top right: 1-Click AC Install, ZIP Export & Track Telemetry */}
      <div className="absolute top-4 right-4 z-20 flex flex-col items-end gap-2 w-72">
        {onInstallToAc && (
          <button
            type="button"
            disabled={installingToAc}
            onClick={onInstallToAc}
            className={`w-full flex items-center justify-center gap-2 px-4 py-2.5 font-bold text-xs rounded-md shadow-2xl transition cursor-pointer disabled:opacity-60 ${
              isInstalledInAc
                ? 'bg-[#10131A]/95 border border-[#16C784]/60 text-[#16C784] hover:bg-[#171B24]'
                : 'bg-[#16C784] hover:bg-[#19DC92] text-[#05140D]'
            }`}
          >
            {installingToAc ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : isInstalledInAc ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <HardDriveDownload className="w-4 h-4" />
            )}
            {installingToAc
              ? 'Instaluji do Assetto Corsa...'
              : isInstalledInAc
              ? 'Nainstalováno v Assetto Corsa'
              : 'Nainstalovat do Assetto Corsa'}
          </button>
        )}

        {onExportZip ? (
          <button
            type="button"
            onClick={onExportZip}
            className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-[#10131A]/92 hover:bg-[#171B24] border border-[#262D3F] text-[#E8ECF2] font-semibold text-xs rounded-md shadow-xl transition cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#FF4D1A]" />
            Exportovat .ZIP balíček
          </button>
        ) : (
          <a
            href={getDownloadUrl(preview.jobId)}
            className="w-full flex items-center justify-center gap-2 px-4 py-2 bg-[#10131A]/92 hover:bg-[#171B24] border border-[#262D3F] text-[#E8ECF2] font-semibold text-xs rounded-md shadow-xl transition"
          >
            <Download className="w-3.5 h-3.5 text-[#FF4D1A]" />
            Stáhnout .ZIP balíček
          </a>
        )}

        <div className="w-full bg-[#08090C]/92 border border-[#232836] rounded-md p-3.5 backdrop-blur-md text-xs space-y-2">
          <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
            <span className="font-semibold text-zinc-100 truncate">{preview.trackName}</span>
            <span className="px-2 py-0.5 rounded bg-orange-500/15 text-orange-300 text-[10px] font-semibold uppercase">
              {preview.mode}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px] tabular-nums">
            <div className="text-zinc-400">Délka trasy:</div>
            <div className="text-right font-medium text-zinc-100">
              {(stats.routeLengthMeters / 1000).toFixed(2)} km
            </div>
            <div className="text-zinc-400">Silnice celkem:</div>
            <div className="text-right font-medium text-zinc-100">
              {stats.roadCount} ({(stats.roadLengthMeters / 1000).toFixed(1)} km)
            </div>
            <div className="text-zinc-400">Budovy / 3D Stromy:</div>
            <div className="text-right font-medium text-zinc-100">
              {stats.buildingCount} / {stats.treeCount}
            </div>
            <div className="text-zinc-400">Trojúhelníky:</div>
            <div className="text-right font-medium text-zinc-100">
              {stats.triangleCount.toLocaleString('cs-CZ')}
            </div>
            <div className="text-zinc-400">KN5 / ZIP:</div>
            <div className="text-right font-medium text-emerald-400">
              {(stats.kn5SizeBytes / 1024 / 1024).toFixed(1)} / {(stats.zipSizeBytes / 1024 / 1024).toFixed(1)} MB
            </div>
            {stats.elevationSource && (
              <>
                <div className="text-zinc-400">Výškopis:</div>
                <div className="text-right font-medium text-cyan-300 truncate">{stats.elevationSource}</div>
              </>
            )}
            {stats.imagerySource && (
              <>
                <div className="text-zinc-400">Ortofoto:</div>
                <div className="text-right font-medium text-orange-300 truncate">{stats.imagerySource}</div>
              </>
            )}
          </div>
          <div className="pt-1.5 border-t border-zinc-800 text-[10px] text-zinc-400 leading-relaxed">
            V Assetto Corsa s <strong className="text-zinc-200">CSP</strong> se navíc zapne hustá 3D tráva{' '}
            <strong className="text-emerald-400">GrassFX</strong>, <strong className="text-cyan-400">RainFX</strong> a detailní asfaltové shadery.
          </div>
        </div>
      </div>

      {/* Bottom elevation profile */}
      {preview.elevationProfile.length >= 2 && (
        <div className="absolute bottom-4 left-4 z-20 w-[480px] max-w-[calc(100%-32px)]">
          <ElevationChart
            profile={preview.elevationProfile}
            minElevation={stats.minElevation}
            maxElevation={stats.maxElevation}
            elevationGain={stats.elevationGain}
          />
        </div>
      )}
    </div>
  );
};
