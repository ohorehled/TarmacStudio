# TarmacStudio — Kontext projektu pro Claude

Tento soubor shrnuje celý stav projektu **TarmacStudio**, jeho architekturu, fyzikální pravidla pro Assetto Corsa, historii změn a pracovní postup. Slouží k tomu, abys okamžitě chápal kontext bez nutnosti číst celou předchozí historii chatu.

---

## 1. Co projekt dělá

**TarmacStudio** je standalone Windows desktopová aplikace (Electron + React + Vite + Express + Three.js + TypeScript) inspirovaná projektem [WorldLaps](https://worldlaps.com/en/).

Převádí libovolnou reálnou oblast nebo silniční trasu z mapy na plně hratelný track mód pro **Assetto Corsa**:
- **Zdroje dat:** OpenStreetMap (silnice, budovy, lesy, sady, voda, stromy), výškopis **ČÚZK DMR 5G** (LiDAR v ČR) / globální DEM, satelitní snímky **ČÚZK Ortofoto** / Esri World Imagery a **CC0 PBR textury** (Poly Haven).
- **Módy tratí:**
  - `rally` — bod A → B (erzeta / kopec, včetně `AC_AB_START` / `AC_AB_FINISH`)
  - `circuit` — uzavřený okruh (startovní rošt před `AC_TIME_0`, sektory)
  - `freeroam` — volná oblast s vlastním bodem spawnu přichyceným na nejbližší silnici
- **Výstup:** binární `.kn5` (verze 5), `ai/fast_lane.ai`, `data/surfaces.ini`, `data/lighting.ini`, `data/cameras.ini`, `extension/ext_config.ini` (Custom Shaders Patch: GrassFX, RainFX, noční svícení oken, kalibrace materiálů), `ui/ui_track.json` + `.zip` pro Content Manager a **1-Click instalace** přímo do složky Assetto Corsy.
- **Auto-updater:** `electron-updater` přes GitHub Releases.
- **Repozitář:** `https://github.com/ohorehled/TarmacStudio`
- **Aktuální vydaná verze:** **`v0.7.0`**

---

## 2. Kritická pravidla a invarianty (NIKDY NEROZBIJ!)

1. **Upravuj vždy generátor obecně, nikdy ne jednu konkrétní mapu.**
2. **Nerozbij fyzické meshe Assetto Corsy:**
   - Pojízdné povrchy: `1ROAD_MAIN`, `1ROAD_NET`, `1ROAD_AGED`, `1GRASS_TERRAIN`
   - Pevné kolizní překážky: `1WALL_BRIDGE`, `1WALL_PLINTH`, `1WALL_FACADE_0`..`1WALL_FACADE_5`, `1WALL_TRUNKS`, `1WALL_TRUNKS_BIRCH`
3. **NIKDY nedávej `KEY=WALL` do `surfaces.ini`** ([server/generator/acPackager.ts](server/generator/acPackager.ts)):
   - V Assetto Corse definice `[SURFACE_*] KEY=WALL` přepíše hardcoded crash-wall kolize na pojízdný povrch a auta pak projíždějí skrz domy i stromy. Referenční trať v `reference-worldlaps/cz_katerinice/data/surfaces.ini` `KEY=WALL` také záměrně vynechává.
   - Ověřuje to automaticky `npm run test:kn5`.
4. **100 % správný outward right-handed AC KN5 triangle winding:**
   - Každý jednostranný pevný mesh musí mít `dot(cross(p1 - p0, p2 - p0), normal) > 0` (jinak v AC nefunguje kolize ani backface culling).
   - `addUpwardQuad` chrání ostré vracečky proti přeložení trojúhelníků.
   - Ověřuje to automaticky `npm run test:kn5` (`badWinding === 0`).
5. **Terén nesmí nikde vykukovat nad asfalt:**
   - Silnice vyřezávají terénní mřížku (`heightGrid`) a všechny objekty na povrchu (krajnice, pilíře mostů, domy, stromy, keře) berou výšku z **`sampleCarvedTerrainY(x, z)`**, nikdy ze surového DEM, aby nic nelevitovalo.
6. **Záměrně vypnuté rušivé silniční objekty (NEVRACET!):**
   - Uživatel výslovně chtěl okamžitě odstranit všechny značky, cedule obcí, ploty, plovoucí chodníky, zábrany, svodidla, patníky, šipky, lampy a hnědé štěrkové krajnice kolem silnic — v AC vypadaly nepřirozeně a ničily čistý profil silnice v trávě.
   - Test zakazuje prefixy: `1WALL_BARRIER`, `1WALL_GUARDRAIL`, `1WALL_RETAINING`, `1WALL_GARDEN`, `1WALL_ROAD_END`, `1KERB_NET`, `1GRAVEL_SHOULDER`, `GARDEN_FENCES`, `VILLAGE_SIGNS`, `ROAD_SIGNS`, `ROAD_POSTS`, `TURN_CHEVRONS`, `VERGE_TUFTS`, `VERGE_STONES`, `STREET_LAMPS` (`barrierCount === 0`).
7. **Zákaz kolizí domů, stromů a silnic:**
   - Domy kontrolují všechny své rohy i středy stěn proti silnicím.
   - Stromy a keře kontrolují **celý poloměr koruny** proti přesným 2D půdorysům všech domů (`buildingFootprints`) a proti okrajům všech okolních silnic (`spatialGrid.queryMinEdgeClearance`).
8. **Verzování (`electron-updater`):**
   - Používej striktně 3-dílný SemVer (`0.4.3`, nikdy 4-dílný).
   - Verze se čte dynamicky z `package.json` (`__APP_VERSION__` ve Vite + `app.getVersion()` v Electronu), nikde ji nehardcoduj.

---

## 3. Mapa projektu (klíčové soubory)

### Backend & generátor (`server/`)
- `server/index.ts` — Express API server (generování tratí, job queue, stažení `.zip`, 1-Click instalace do AC, geokódování, odhad plochy).
- `server/paths.ts` — Cesty pro dev i zabalený Electron (`assets/pbr`, `cache`, `output`).
- `server/generator/pipeline.ts` — Hlavní orchestrátor generování: OSM → Elevation → Satellite → Biomes → Textures → Geometry → AI line → KN5 → ZIP.
- `server/generator/geometry.ts` — **Jádro 3D generátoru (~4 600 řádků)**:
  - Vyhlazování silnic a výškopisu, plynulé přemostění řek/propastí (3D mosty `BRIDGE_DECK` + `1WALL_BRIDGE`), napojování křižovatek v obcích, vyřezávání `heightGrid` + `sampleCarvedTerrainY`.
  - 3D architektura domů (dělení dlouhých bloků Sutherland-Hodgmanem na 8–15 m domy, metrické 3 m patra, zapuštěná okna `1,2 × 1,4 m`, rámy, parapety, sokl `1WALL_PLINTH`, dveře `0,9 × 2,1 m` jen směrem k ulici, hladké štíty, přesahy střech, okapy `BLDG_METAL`, komíny `BLDG_CHIMNEYS`, kostelní věže).
  - 5-druhové křížené stromy (`addSpeciesTree`, 3–4 křížené plochy se sférickými normálami koruny) + lesní podrost (`addUndergrowthBush`) + přesná kolizní kontrola.
  - Sestavení `Kn5Scene` materiálů, nodů, startovních/časoměrných dummy (`AC_START_*`, `AC_PIT_*`, `AC_TIME_*`, `AC_AB_*`) a `PreviewChunk[]` pro Three.js náhled.
- `server/generator/textures.ts` — Generování a tónování všech DDS textur (asfalt, multilayer terén, 5 čistých pastelových omítek + vzácná cihla, sokl, okna, dveře, střechy, 5-druhové atlasy stromů + tmavší varianta listnáčů, březová kůra, podrost, voda, mostní beton).
- `server/generator/ddsEncoder.ts` — Čistý TypeScript DDS enkodér (`DXT1`, `DXT5`, `RGBA8888`). Pro DXT5 s `alphaTestRef` dělá **alpha-weighted RGB downsampling** (`downsample2xAlphaAware`) a **binární zachování alpha coverage** (`scaleAlphaToCoverage`) na všech úrovních mipmap.
- `server/generator/kn5Writer.ts` — Zápis a validátor binárního Assetto Corsa `.kn5` v5 formátu.
- `server/generator/acPackager.ts` — Zápis `surfaces.ini`, `lighting.ini`, `cameras.ini`, `extension/ext_config.ini` (CSP), `ui_track.json` a zabalení do `.zip`.
- `server/generator/aiLine.ts` — Generování `ai/fast_lane.ai` ze spline trasy.
- `server/generator/biomes.ts` — Regionální biomy (`central_europe`, `alpine`, `mediterranean`, `japan_touge`, `urban`) určující podíl jehličnanů, odstíny vegetace, střechy a GrassFX parametry.
- `server/generator/projection.ts` — Lokální metrická projekce (`LocalProjection`) a `pointInPolygon`.
- `server/services/osm.ts` — Overpass API klient + lokální cache (silnice, budovy, lesy, sady `orchard`, voda, vodní toky, stromy).
- `server/services/elevation.ts` — Výškopis (ČÚZK DMR 5G pro ČR s vysokou přesností, fallback na globální DEM).
- `server/services/satellite.ts` — Satelitní dlaždice (ČÚZK Ortofoto / Esri).
- `server/services/assettoInstall.ts` — Auto-detekce instalace Assetto Corsy, Content Manageru a 1-Click instalace tratě.
- `server/test/kn5SelfTest.ts` — Automatický end-to-end self-test (Rally + Circuit + Free Roam, validace KN5, winding, zákaz překážek, mosty, dělení domů, 0 kolizí stromů s domy/silnicí, `surfaces.ini` bez `KEY=WALL`, ZIP).

### Frontend (`src/`) & Desktop (`electron/`)
- `src/App.tsx` — Hlavní rozhraní (Mapa & výběr, 3D náhled, Moje tratě, nastavení AC, auto-update banner).
- `src/components/MapEditor.tsx` — Leaflet mapa, výběr trasy/okruhu/freeroamu, předvolby tratí.
- `src/components/Track3DPreview.tsx` — Interaktivní Three.js 3D náhled vygenerované tratě včetně průletu a výškového profilu.
- `src/components/MyTracksView.tsx`, `AcSettingsModal.tsx`, `UpdateBanner.tsx`, `BrandLogo.tsx`, `ElevationChart.tsx`.
- `shared/types.ts` — Sdílené TypeScript typy (`TrackGenerationRequest`, `PreviewCategory`, `TrackStats`, `UpdateStatus`...).
- `electron/main.ts`, `preload.ts`, `splash.html` — Electron wrapper, IPC, vestavěný server a `electron-updater`.
- `scripts/buildElectron.ts`, `scripts/buildBrandAssets.ts`, `scripts/fetchPbrAssets.ts`.

### Asset zdroje
- `assets/pbr/` — CC0 PBR textury (přibalují se přes `extraResources` do Windows instalátoru):
  - Asfalt, štěrk, tráva, lesní půda, skála, omítky, cihla, střechy, kůra, březová kůra (`birch_bark.png`).
  - Celokorunové CC0 2×2 atlasy: `tree_crowns_broadleaf.png` (Q0 lípa, Q1 dub, Q2 bříza, Q3 ovocný strom), `tree_crowns_conifer.png` (4 varianty smrku), `foliage_bush.png` (4 varianty podrostu).
- `reference-worldlaps/` — Referenční WorldLaps trať (`cz_katerinice`) používaná jako etalon pro KN5 shadery, `surfaces.ini` a materiály.

---

## 4. Historie dokončených verzí

- **`v0.1.0`** — Převod z webovky na desktopovou aplikaci **TarmacStudio** (branding, Electron, 1-Click AC Install, Moje tratě).
- **`v0.2.0`** — Auto-updater (`electron-updater`), Windows NSIS instalátor (`TarmacStudio-Setup-X.Y.Z.exe`) a GitHub Releases distribuce.
- **`v0.3.0`** — 3D mosty bez propastí pod LiDAR řekami, plynulé napojení vesnických křižovatek, 3D řeky a rybníky, oprava módů Free Roam a Okruh.
- **`v0.4.0`** — Oprava fyzických kolizí (`1WALL_*` — odstraněno `KEY=WALL` ze `surfaces.ini`), oprava 100 % inverted triangle windingu v KN5, usazení objektů na `sampleCarvedTerrainY` proti levitaci, přechod na CC0 foliage textury.
- **`v0.4.1`** — Kompletní přestavba domů na reálné metrické 3D budovy: 3 m patra, ve vesnici bez tagů 1–2 patra, dělení dlouhých monolitů (`>= 17,5 m`) na 8–15 m řadovky, zapuštěná okna `1,2 × 1,4 m` s rámy a parapety, dveře `0,9 × 2,1 m` jen k ulici, hladké štíty, kamenný sokl, okapy, přesahy střech, komíny, 5 čistých pastelových omítek (cihla jen vzácně ~4 %), noční svícení jen na skle `bldg_window_glass`.
- **`v0.4.2`** — Dynamické zobrazování verze aplikace v UI, splash screenu a nastavení (`__APP_VERSION__` + `app.getVersion()`).
- **`v0.4.3`** — Kompletní přestavba stromů a podrostu:
  - Konec plochých „hvězdic“ a „palem“ → koruny ze **3–4 křížených ploch** s CC0 alfa texturami a sférickými normálami.
  - **5 místních druhů:** lípa, dub, bříza (s bílou březovou kůrou `1WALL_TRUNKS_BIRCH`), smrk, ovocný strom.
  - Náhodná výška, šířka, rotace a ztlumené odstíny (2 palety listnáčů + 4 odstíny smrku, nižší `ksAmbient=0.27` / `ksDiffuse=0.21` v KN5 i CSP).
  - **Alpha-coverage mipmapy** v DXT5 (`ddsEncoder.ts`).
  - Níže posazené koruny (`10–26 %` výšky) a lesní **podrost** (`TREES_BUSH`) v lesích, na okrajích i u potoků.
  - Přísný zákaz kolizí (celá koruna i kmen mimo půdorysy domů a mimo průjezdný profil silnic).
- **`v0.4.4`** — Zeleň v obci, sjednocení Freeroam/Rally, čistý ořez silnic, mosty, křižovatky a automatický validátor:
  - Zeleň v `landuse=residential` (15–30 stromů+keřů/ha) a zahradách, dlaždicové rozpočty 250×250 m, kaskádový fallback (velký strom → ovocný/bříza → keř), diagnostika vyřazených pozic a jednotná plná hustota do 30 m od všech silnic ve Freeroamu i Rally.
  - Přesný Liang-Barsky ořez OSM silnic i vodních toků na oblast + 200 m přesah terénu + interpolace chybějících DEM dlaždic/NaN + koncové zábrany `1WALL_ROAD_END` jen na hranici mapy.
  - Graf křižovatek (`RoadJunction`, T/X/Y/kruháky), potlačení krajnic/obrubníků/zábradlí v křižovatce, sdílené zaoblené asfalty a čisté mosty (`bridge=yes`, `layer`, `tunnel=yes`, volný podjezd).
  - Nový automatický validátor geometrie (`server/generator/validator.ts`) v `pipeline.ts` i `kn5SelfTest.ts`.
- **`v0.5.0`** — Experimentální cedule, značky, chodníky a ploty (vizuálně nevyhovující v AC → v `v0.5.1` kompletně odstraněny).
- **`v0.5.1`** — **Velká vizuální oprava silnic, stromů, potoků a mostů:**
  - **Silnice zapuštěné do trávy:** silnice sníženy ze `+16 cm` na `+4 cm` nad terén, terén pod krajnicí vyrovnán na `-3,5 cm` (místo `-60 cm` příkopu), odstraněny plovoucí bílé chodníky (`1KERB_NET`), hnědé štěrkové náspy (`1GRAVEL_SHOULDER`), prázdné obdélníky kolem křižovatek i všechny značky/cedule/ploty/zábrany. GrassFX roste těsně až k rozbitému okraji asfaltu (`ROAD_EDGE_DECAL`).
  - **Plně 3D větvené stromy s jemným CC0 listím:** nahrazeny ploché „kartonové“ X-plochy a čtvercový strop koruny za skutečné 3D kmeny a 3D větve (`TREE_BRANCHES`, `TREE_BRANCHES_BIRCH`) s jemnými vzdušnými trsy listí (CC0 textury s drobnými lístky 11–26 px a prosvítajícím nebem) a kalibrovaným `ksTree` osvětlením podle WorldLaps (`ksAmbient=0.34`, `ksDiffuse=0.16`).
  - **Čisté mosty a přirozené potoky:** 3D mostní zídky jen u explicitních `bridge=yes` nebo širokých řek (`>= 8 m`), zvětralý tmavě šedý beton místo světlé omítky, a tmavá zemitá voda potoků zapuštěná `-42 cm` do koryta místo azurové „bazénové“ vody.
  - **Maximální detail terénu natvrdo:** odstraněn přepínač „Detail terénu“ z UI, generátor vždy používá nejvyšší adaptivní rozlišení (`3,5 m` krok, až `460 × 460` mřížka).
- **`v0.6.0`** — **Fáze 1: Oprava AC/CSP shaderů, terénních UV, stínů, vody, větru a fyziky:**
  - **Asfalt & DDS opravný balík (`ddsEncoder.ts`, `textures.ts`, `geometry.ts`):** opraven `detailNMMult.valueB` (`[18,18]`, `[22,22]`, `[tileMult,tileMult]`) takže normal mapy asfaltu a terénu konečně fungují; přepnuto `asphalt_mask.dds` (512×512 izotropní 4-kanálová maska, `R+G+B+A=255`), `asphalt_base.dds` a `asphalt_aged.dds` na **DXT5** s organickou Fresnel alfou `[64..98]` (konec 2× přepálení a plastového lesku); 4 odlišné detaily zrna asfaltu; **world-space planární UV** `(x/24, z/24)` bez švů v křižovatkách; normal-mapovaná krajnice `asphalt_edge` (`ksPerPixelAT_NM`); re-normalizované mipmapy všech normal map + 4×4 Bayer dithering v DXT1.
  - **Terén, stíny a čáry:** ortofoto a `512×512` měkce rozostřená maska (`terrain_mask.dds`) pokrývají i `±180 m` přesah terénu (konec rozmazaného prstence kolem mapy); `1GRASS_TERRAIN` má `castShadows: true`; silniční značení sníženo na `+6 mm` se zvětralou DXT5 texturou a automatickou plnou čarou v ostrých zatáčkách.
  - **Domy & noční světla:** zklidněné polední fasády (`ksAmbient=0.21, ksDiffuse=0.25`), 2×2 atlas oken se záclonami/žaluziemi, zrcadlová okna (`ksPerPixelReflection`), realistické rozdělení `BLDG_WINDOWS` (~45 % svítí v noci) vs `BLDG_WINDOWS_DARK` (~55 % tma) a noční pouliční světla `[LIGHT_*]` jen v obcích (0 světel v lese).
  - **CSP & fyzika (`acPackager.ts`):** živá zvlněná voda `[Material_Water]`, vítr na stromech `[WIND]`, `DOUBLESIDED_SHADOWS = 1`, funkční `SEASON_AUTUMN` / `SEASON_WINTER`, opravené `lighting.ini` (`SUN_PITCH_ANGLE` / `SUN_HEADING_ANGLE`), TV kamery mířící na trať (`cameras.ini`), vyladěný `[GRASS_FX]` + `[RAIN_FX]` a `surfaces.ini` s `WAV_PITCH=extended-0`, `KEY=ROAD_AGED` a `_EXT_SURFACE_TYPE=GRAVEL` (stále bez `KEY=WALL`).
- **`v0.7.0`** — **Opravy ze screenshotů v0.6.0 + Fáze 2 (VAO stíny, 3D DEM horizont, 2×2 HD terén, klopené silnice):**
  - **Opravy silnic, mostů, vody, střech a oken:** ztmaveno `asphalt_edge.dds` na barvu zvětralého asfaltu (`0,42 m`) a potlačeno uvnitř křižovatek + přidány zaoblené rohy křižovatek (`3–4,5 m`); 3D mosty jen na skutečných kříženích (`>= 12 m` / řeka `>= 6 m` / spád `>= 1,2 m`) s nízkými tmavými zídkami (`62 cm`) bez bílých křídel a bez mezery/trávy přes cestu; odstraněno rozbité `[Material_Water]` (i `[WIND]` a sezóny) a nahrazeno nativním `ksPerPixelReflection` v hlubším U-korytě (bez drobných strouh `< 2,5 m`); břidlice ztmavena na antracit + nové `roof_clay_aged` a `roof_metal_dark` + 3D hřebenáče; opravena CSP syntaxe zrcadlových oken (`PROP_0..PROP_7`).
  - **Nativní `.vao-patch` baker (`server/generator/vaoBaker.ts`):** čistě TypeScriptové zapékání kontaktních ambient occlusion stínů pod stromy, uvnitř korun, kolem domů, pod okapy a pod mosty (`<slug>.vao-patch` v ZIPu i 1-klik instalaci).
  - **Skutečný 3D DEM horský horizont (`server/generator/distantTerrain.ts`):** plochý válec `HORIZON_RING` kompletně nahrazen 3D prstencem okolních kopců `DISTANT_TERRAIN` (`5,5 km`, reálný DEM + atmosférický opar).
  - **2×2 dlaždicovaný HD terén + prostorové dělení meshů + 5-sloupcové klopené silnice:** 4× ostřejší dlaždice `1GRASS_TERRAIN_0_0..1_1`, 250m prostorové buňky pro stromy/domy, jemné venkovské příkopy, 5-sloupcový asfalt s 2% korunou, klopením zatáček a jemnými FFB mikro-nerovnostmi + alpha dekaly `ROAD_WEAR` a `ROAD_SKIDS`.

---

## 5. Příkazy (Windows / PowerShell)

```powershell
# Kontrola typů
npm run typecheck

# Povinný end-to-end self-test generátoru (KN5, winding, kolize, ZIP, všechny 3 módy)
npm run test:kn5

# Produkční build frontendu + Electronu
npm run build

# Vývojový režim (Vite + Express API / Electron)
npm run dev
npm run dev:electron

# Sestavení Windows NSIS instalátoru (vytvoří release/TarmacStudio-Setup-X.Y.Z.exe, .blockmap, latest.yml)
npx electron-builder --win --publish never
```

### Postup vydání nové verze (když uživatel požádá o release)
1. Zvýšit `version` v `package.json` a `package-lock.json` (3-dílný SemVer, např. `0.4.4`).
2. Spustit `npm run typecheck`, `npm run test:kn5` a `npm run build` — vše musí projít bez chyb.
3. Spustit `npx electron-builder --win --publish never` a ověřit `release/latest.yml`.
4. Commitnout změny na `main` a pushnout (`git push origin main`).
5. Vytvořit GitHub Release `vX.Y.Z` a nahrát všechny 3 soubory potřebné pro `electron-updater`:
   - `release/TarmacStudio-Setup-X.Y.Z.exe`
   - `release/TarmacStudio-Setup-X.Y.Z.exe.blockmap`
   - `release/latest.yml`

---

## 6. Očekávaný styl spolupráce s uživatelem

- Komunikuj **česky**, stručně a věcně.
- Při úpravách generátoru **nejdřív najdi relevantní kód, popiš příčinu problému a navrhni plán**, pak ho implementuj a vždy ověř přes `npm run typecheck` a `npm run test:kn5`.
- Na GitHub pushuj a vydávej release až po potvrzení uživatele (pokud výslovně nenapíše „přímo na git“ nebo podobně).
- **Co se pravděpodobně bude řešit dál:** další vizuální a jízdní realističnost tratí v Assetto Corse (např. terén/tráva/svahy/krajnice, asfalt a povrchy, vodní toky, křižovatky nebo další detaily v generátoru podle testování uživatele přímo ve hře).
