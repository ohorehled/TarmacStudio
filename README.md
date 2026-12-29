# TrackForge AC

Lokální webová aplikace pro převod reálných map na hratelné tratě pro **Assetto Corsa** (`.kn5` + `.zip` připravené k přetažení do Content Manageru) — bez potřeby Blenderu, `ksEditoru` ani placených API klíčů.

## Hlavní funkce
- **3 režimy tratí**:
  - **Free Roam / Drift** — výběr libovolné oblasti na mapě (obdélník 2 kliky / `Shift + tažení`, vlastní polygon nebo aktuální výřez) + volba místa spawnu přichyceného na nejbližší silnici.
  - **Rally / Vrchy (A → B)** — naklikání trasy s automatickým přichycením k reálným silnicím (OSRM), start/cíl brána a point-to-point časomíra (`AC_AB_START_L/R`, `AC_AB_FINISH_L/R`).
  - **Okruh (Circuit)** — bezešvá uzavřená smyčka s nízkými obrubníky, sektory (`AC_TIME_0..2`), boxy (`AC_PIT_0..N`) a startovním roštem (`AC_START_0..N`) za startovní čárou.
- **Reálný výškopis a ortofoto**:
  - V ČR automaticky používá **ČÚZK DMR 5G** (2m laserový LiDAR) a **ČÚZK Ortofoto ČR**.
  - Mimo ČR automaticky přepíná na globální **AWS Mapzen Terrarium DEM** a **Esri World Imagery**.
  - Plynulé metrické vyhlazení asfaltového profilu + matematické zaříznutí terénu pod úroveň vozovky (nulové prorůstání terénu a GrassFX do silnice).
- **Přímá binární kompilace `.kn5` (v5) & `ai/fast_lane.ai` (v7)**:
  - Vestavěné CC0 PBR textury (Poly Haven) kódované do DXT1/DXT5/RGBA `.dds` s mipmapami, shadery `ksMultilayer_fresnel_nm` (s `txDetailNM`), `ksTree`, `ksPerPixelNM` a `ksPerPixelAT`.
  - Regionální biomy (`central_europe`, `alpine`, `mediterranean`, `japan_touge`, `urban`, nebo `auto` podle GPS), 3D budovy se sedlovými střechami a balkony, botanické stromy a Custom Shaders Patch (`GrassFX`, `RainFX`, noční světla).
- **Interaktivní 3D náhled (Three.js)** s volnou kamerou, průletem po trati a grafem výškového profilu.

## Požadavky a spuštění

Vyžaduje **Node.js 20+**.

```bash
npm install
npm run build
npm start
```

Poté otevřete v prohlížeči: **http://127.0.0.1:3001**

Pro vývojový režim (Vite HMR + API):
```bash
npm run dev
```

### Užitečné příkazy
- `npm run typecheck` — TypeScript kontrola bez buildu
- `npm run test:kn5` — automatický self-test binárního `.kn5` a `.zip` výstupu pro Rally, Okruh i Free Roam
- `npx tsx scripts/fetchPbrAssets.ts` — opětovné stažení CC0 PBR textur z Poly Haven do `assets/pbr/`
