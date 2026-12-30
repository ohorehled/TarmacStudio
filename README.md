# TarmacStudio

Desktopová aplikace pro Windows (Electron + Node.js + Three.js), která převádí reálné mapy z celého světa na hratelné tratě pro **Assetto Corsa** — s **1-klik instalací přímo do hry**, **Knihovnou mých tratí**, vestavěným binárním `.kn5` kompilátorem a bez potřeby Blenderu, `ksEditoru` či placených API klíčů.

## Hlavní funkce
- **Desktop aplikace s Motorsport Telemetry rozhraním** — vlastní bezrámečkové okno, uvítací splash screen, vestavěný lokální engine (bez nutnosti spouštět terminál), automatické aktualizace (`electron-updater`) a Windows NSIS instalátor (`TarmacStudio-Setup-0.3.0.exe`).
- **1-Klik instalace do Assetto Corsa & Content Manager** — automaticky detekuje instalační složku Assetto Corsa ze Steam knihoven, rozbalí trať přímo do `content\tracks\<slug>`, zobrazuje stav instalace a umí rovnou spustit Content Manager.
- **Knihovna mých tratí** — přehled všech vygenerovaných tratí s náhledy, filtry (Rally / Okruh / Free Roam / Nainstalováno v AC), 1-klik instalací/odinstalací a exportem `.zip`.
- **3 režimy tratí**:
  - **Free Roam / Drift** — výběr oblasti 2 kliky (obdélník), `Shift + tažením`, polygonem nebo jedním klikem na aktuální výřez + vlastní spawn bod přichycený na nejbližší silnici.
  - **Rally / Vrchy (A → B)** — naklikání trasy s automatickým přichycením k reálným silnicím (OSRM), start/cíl brána a point-to-point časomíra (`AC_AB_START_L/R`, `AC_AB_FINISH_L/R`).
  - **Okruh (Circuit)** — bezešvá uzavřená smyčka s nízkými závodními obrubníky, sektory (`AC_TIME_0..2`), boxy a startovním roštem za startovní čárou.
- **3D mosty, vodní toky a plynulé křižovatky v obcích (`v0.3.0`)** — automatická detekce OSM mostů, řek a propustků s plynulou mostovkou (konec propastí v LiDARu), 3D betonové mostní pilíře a zábradlí, lesklé 3D řeky a rybníky, bezmezerné napojování vedlejších ulic bez falešných útržků a 5 stylů fasád s barvami z OSM i kostelními věžemi.
- **Reálný výškopis a ortofoto**:
  - V ČR automaticky používá **ČÚZK DMR 5G** (2m laserový LiDAR) a **ČÚZK Ortofoto ČR**.
  - Mimo ČR automaticky přepíná na globální **AWS Mapzen Terrarium DEM** a **Esri World Imagery**.
  - Metrické vyhlazení silnice + matematická garance nulového prorůstání terénu a GrassFX do vozovky.
- **Přímá binární kompilace `.kn5` (v5) & `ai/fast_lane.ai` (v7)** s vestavěnými CC0 PBR texturami (Poly Haven), 3D budovami se sedlovými střechami a balkony, botanickými stromy (`ksTree`) a CSP konfigurací (`GrassFX`, `RainFX`, noční světla).

## Stažení a instalace (Windows)

1. Otevři stránku s vydáními: **https://github.com/ohorehled/TarmacStudio/releases/latest**
2. Stáhni **`TarmacStudio-Setup-X.Y.Z.exe`** a spusť instalátor (při prvním spuštění ve Windows SmartScreen klikni *Další informace → Přesto spustit*).
3. Aplikace sama detekuje tvoji složku Assetto Corsa a při každém dalším vydání ti přímo uvnitř nabídne **automatickou aktualizaci 1 klikem**.

## Spuštění ze zdrojových kódů

Vyžaduje **Node.js 20+**.

```bash
npm install
npm run electron:start
```

## Sestavení Windows instalátoru (`.exe`)

```bash
npm run dist:win
```

Výsledný instalátor najdeš ve složce `release/TarmacStudio-Setup-0.3.0.exe` (a rozbalenou portable verzi v `release/win-unpacked/TarmacStudio.exe`).

### Další příkazy
- `npm run dev:electron` — vývojový režim (Vite HMR + Electron)
- `npm run typecheck` — TypeScript kontrola
- `npm run test:kn5` — automatický self-test `.kn5` a `.zip` výstupu pro Rally, Okruh i Free Roam
- `npm run build:icons` — přegenerování brandových ikon (`build/icon.ico`, `build/icon.png`, `public/brand-icon.png`)
