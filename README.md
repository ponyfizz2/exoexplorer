# EXOEXPLORER

**Every confirmed exoplanet, explorable.** A real-time, real-data console for the 6,366 worlds humanity has confirmed beyond the Solar System — mapped in true Galactic 3D coordinates, rendered with custom GLSL shaders, and scored with published astrophysics.

---

## What it does

| View | What you get |
| --- | --- |
| **Galaxy Map** | All 6,366 planets placed in true J2000 → Galactic coordinates `(l, b, d)`, orbitable in 3D, recolourable by type / temperature / method / era / habitability, with toggleable Milky Way plane, **observational survey bias cones** (Kepler, K2, TESS, OGLE), Sol → target distance ruler, and a live discovery-year Time Machine. |
| **Atlas** | The browsable catalogue — debounced search, type, method, habitable zone, rocky size, **JWST / Spectroscopy** filter, Solar System entries, and **Compare** toggles on every card. |
| **Analytics** | Discovery timeline stacked by method, mass–radius diagram with the Chen & Kipping relation overlaid, **scientific reference bands** (Fulton Radius Valley & Neptunian Desert), optional **Solar System overlay**, and **linked 2D ↔ 3D brushing** that highlights brushed worlds live in the Galaxy Map. |
| **Habitable Worlds** | The Goldilocks List — ranked shortlist synced with the Time Machine year, with Compare buttons and transparent habitability scores. |
| **Archive** | Fast searchable, sortable raw table with per-row derived physics (including insolation and spectroscopy counts), exportable to CSV. |

**Guided Tours** in the top console bar offer one-click astrophysical stories:
- **TRAPPIST-1** — 7-world compact resonant chain inside 0.06 AU
- **51 Pegasi b (1995)** — rewinds the Time Machine to the first exoplanet around a Sun-like star
- **JWST Targets** — filters to worlds with transmission/emission spectra (uses NASA Archive `pl_ntranspec` / `pl_nespec` counts when live, or transparently falls back to 22 iconic published Cycle 1–3 targets on the offline snapshot)
- **Closest Earth-Sized** — linear 200 pc bubble with rocky worlds and distance ruler
- **Kepler Bias Cone** — flies to Cygnus (`l ≈ 76.3°, b ≈ +13.0°`) with survey cones enabled

**Compare Worlds Drawer** lets you compare up to **4 worlds side by side** plus an optional **Earth baseline**, pairing scaled visual discs and habitable-zone strips with a crisp metrics table.

**World Dossier (System View)** opens an interactive 3D Keplerian system view with:
- Smooth camera presets (**Orbit view**, **Close-up**, **Wide system**)
- Clickable planet-picker pills for multi-planet architectures (e.g. TRAPPIST-1)
- Orbital speed slider (`0×`–`10×`) and Pause/Resume
- **Live Transit Light-Curve preview** synchronized to the 3D orbital phase (`0.0` = mid-transit)
- Physical profile (including **derived insolation** and **Solar System surface temperature**), Kopparapu habitable-zone readout, Schulze-Makuch ESI breakdown, **JWST / Spectroscopy badge**, **Resonance / Multi-planet chain** indicator, size comparison, and honest interstellar travel times.

**URL-shareable state** persists your view, selected planet, filters, toggles, active tour, compare picks, and 3D camera position via debounced `history.replaceState` hash/query params.

---

## Science & Physics

Every derived number cites its published source:

- **Galactic Coordinate Transform** — Exact J2000 equatorial `(RA, Dec)` to Galactic `(l, b)` rotation (`α_NGP = 192.85948°`, `δ_NGP = 27.12825°`, `l_NCP = 122.93192°`).
- **Habitable Zones** — Kopparapu et al. (2014) piecewise polynomial fits (conservative runaway → maximum greenhouse vs optimistic recent Venus → early Mars), with a corrected Seager et al. (2013) fallback outside 2600–7200 K where conservative bounds always lie strictly inside optimistic bounds.
- **Earth Similarity Index (ESI)** — Schulze-Makuch et al. (2011) weighted geometric mean using published exponents (`radius: 0.57`, `density: 1.07`, `escape: 0.70`, `temp: 5.58`).
- **Keplerian Orbit Solver** — Newton–Raphson solver for Kepler's Equation (`M = E − e sin E`) placing the host star at the ellipse focus (`c = a·e`, `b = a√(1 − e²)`) so planets accelerate naturally at perihelion and slow at aphelion.
- **Transit Depth** — Computed directly as `(R_p / R_*)² × 10⁶` ppm and rendered with a live limb-darkened curve.
- **Missing Masses** — Chen & Kipping (2017) forecaster mass–radius relation, always marked *est* when inferred.
- **Equilibrium Temperature & Insolation** — Uses catalogued values where measured, otherwise derives insolation from luminosity and semi-major axis, and computes `T_eq = 255 K · S^0.25` before falling back to Stefan–Boltzmann.

---

## Real-Time GLSL Rendering

- **Custom Planetary Shaders** (`SystemView`) — Real-time WebGL GLSL `ShaderMaterial` with seamless 3D spherical noise, animated cloud shell modulation, Rayleigh/Mie Fresnel atmosphere limb glow, ring shadows, strict night-side terminator lighting (lava fissures only on ultra-hot worlds; subtle city lights only on rare temperate habitable worlds), and animated stellar photosphere granulation. Deterministic seeded PRNG ensures every planet looks identical on every visit with zero main-thread texture stalls.
- **Attribute-Only Galaxy Filtering & Brushing** — All 6,366 worlds live in a single persistent GPU buffer; search, sliders, Time Machine scrubbing, and chart brushing update point attributes cleanly without tearing down WebGL geometry.
- **Survey Bias Cones** — Subtle translucent 3D volumes for Kepler (Cygnus), K2 (ecliptic fields), TESS, and OGLE (Galactic Bulge).

---

## Why the Exoplanet Cloud Is Lopsided (Corrected Coordinates)

In the real J2000 → Galactic transform, the Milky Way's thin disk has a scale height of ~300 pc, so a local census forms a thick wedge rather than a thin sheet — and observational selection bias dominates the shape:

| Region | Galactic Direction |
| --- | --- |
| **Kepler field (Cygnus)** | **l ≈ 76.3°, b ≈ +13.0°** *(note: its J2000 declination is +44.2°, not its Galactic latitude!)* |
| **Galactic Centre (Sgr A\*)** | l = 0°, b = 0° (8.15 kpc from Sol along `+x`) |
| **OGLE Bulge field** | l ≈ 0°, b ≈ −3° |

Earlier docs confused Kepler's **+44.2° declination** with Galactic latitude. The corrected transform places the Kepler plume accurately at **b ≈ +13.0°** above the Galactic plane (`l ≈ 76.3°`), right where astronomers actually pointed the spacecraft.

---

## Data Pipeline

The NASA Exoplanet Archive TAP endpoint sends no `Access-Control-Allow-Origin` header. Exoexplorer uses a three-tier resilient pipeline:

1. **`/api/planets`** — Vercel serverless proxy with strict column allow-list (including `pl_ntranspec`, `pl_nespec`, `st_lum`, `pl_dens`, `pl_orbincl`, `pl_controv_flag`, and discovery metadata), bounded LRU cache, retries, and edge CDN caching.
2. **`/snapshot.json`** — Build-time fallback snapshot of 6,366 confirmed worlds committed in the repo.
3. **`localStorage`** — Cached client payload for instant repeat loads and offline browsing.

---

## Running & Testing

```bash
npm install
npm run dev             # http://127.0.0.1:5173 (falls back to snapshot.json)
npm run typecheck       # strict TypeScript check
npm test                # astronomy & API unit tests (node:test)
npm run build           # typecheck + production bundle to dist/
npm run preview         # serve dist/ locally
npm run fetch:snapshot  # refresh public/snapshot.json from NASA TAP
```

---

## Project Layout

```
api/planets.js              NASA TAP proxy: allow-list, LRU cache, retries
scripts/build-fallback.mjs  Builds public/snapshot.json from the live archive
tests/                      Unit tests for astronomy, transforms & API helpers
src/lib/astronomy.ts        Galactic transform, Kepler solver, Kopparapu HZ, ESI, transit depth
src/lib/client.ts           Three-tier data loader
src/lib/types.ts            Domain types (NASA ps schema + derived physics)
src/data/solarSystem.ts     Solar System worlds with measured surface temperatures
src/render/galaxy.ts        3D Galactic map, survey cones, ruler, damped fly-to, attribute filtering
src/render/structure.ts     Galactic plane disc (Sol at origin, Sgr A* at 8.15 kpc) & rings
src/render/system.ts        Keplerian 3D system view with custom GLSL shaders
src/render/planetTextures.ts Procedural fallback palettes & deterministic surface generator
src/render/charts.ts        Analytics charts, ref bands, Solar overlay, brushing, transit curve & compare strip
src/ui/detail.ts            World dossier, live transit curve loop, camera presets & travel calculator
src/ui/compare.ts           Side-by-side Compare Worlds drawer
src/ui/tours.ts             1-click Guided Tours bar
src/ui/shortcuts.ts         `?` Keyboard shortcuts modal
src/ui/urlState.ts          Debounced URL hash/query state persistence
src/ui/dom.ts               Pure presentation helpers, badges & cards
src/main.ts                 Application controller
```

---

## Keyboard Shortcuts & Accessibility

Press **`?`** anywhere to open the full shortcuts modal:

- **`/`** — Focus search in the active view (Galaxy, Atlas, or Archive)
- **`1`–`5`** — Switch views (Galaxy, Atlas, Analytics, Habitable Worlds, Archive)
- **`c`** — Toggle Compare Worlds drawer
- **`Space`** — Pause/resume orbital motion inside the world dossier
- **`O` / `Z` / `W`** — Orbit view / Close-up / Wide system camera presets
- **`Esc`** — Close modal, dossier, or Compare drawer
- **`prefers-reduced-motion`** — Halts starfield drift, auto-playback, fly-to swoops, and live transit animation loops

## Data Credit

Planet data from the [NASA Exoplanet Archive](https://exoplanetarchive.ipac.caltech.edu/), operated by Caltech under contract with NASA. This project is not affiliated with or endorsed by NASA.

## License

MIT
