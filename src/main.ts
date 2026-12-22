/**
 * EXOEXPLORER — application controller.
 *
 * Five views over one dataset, coordinated with modular UI helpers:
 *   src/ui/tours.ts     — 1-click guided astrophysics stories
 *   src/ui/compare.ts   — side-by-side Compare Worlds drawer
 *   src/ui/detail.ts    — 3D system dossier + live transit light curve
 *   src/ui/shortcuts.ts — `?` keyboard shortcuts modal
 *   src/ui/urlState.ts  — URL-shareable hash/query state sync
 *   src/ui/dom.ts       — pure presentation helpers
 */

import { derive, CLASS_COLORS, PLANET_CLASSES } from "./lib/astronomy";
import { loadFleet } from "./lib/client";
import type { DerivedPlanet, Fleet, PlanetClass } from "./lib/types";
import { clamp, escapeHtml, formatLightYears, formatMass, formatPeriod, formatRadius, formatTemp, int } from "./lib/utils";
import {
  AXIS_PRESETS, axisSpec, createMethodDonut, createScatterChart, createTimeline,
  DEFAULT_COLOR_BY, type ChartHandle, type ColorMode,
} from "./render/charts";
import { GalaxyView, methodColor, type ScaleMode, type SizeMode } from "./render/galaxy";
import { Starfield } from "./render/starfield";
import { ICONS } from "./ui/icons";
import {
  emptyState, hasSpectraData, headerStats, icon, leaderRow, notice, planetCard,
  selectOptions, sortKeyFor, sortOptions, spectraCount, swatchStyle,
} from "./ui/dom";
import {
  destroySystemView, detailSidebarHtml, focusSystemBody, getSystemSpeed, isSystemPaused,
  mountSystemView, renderSizeCompare, renderSystem, setSystemCameraPreset, setSystemPaused,
  setSystemSpeed, startTransitCurveLoop, stopTransitCurveLoop, systemDebugState, wireTravel,
  type CameraPreset,
} from "./ui/detail";
import { CompareDrawer } from "./ui/compare";
import { ShortcutsModal } from "./ui/shortcuts";
import { renderToursBar, TOURS, type TourId } from "./ui/tours";
import { parseUrlState, writeUrlStateDebounced, type ViewName } from "./ui/urlState";

// --- Small DOM helpers ------------------------------------------------------

function $(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing element #${id}`);
  return node;
}

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// --- State ------------------------------------------------------------------

interface FilterState {
  search: string;
  classes: Set<PlanetClass>;
  methods: Set<string>;
  maxDistance: number;
  yearFrom: number;
  yearTo: number;
  habitableOnly: boolean;
  rockyOnly: boolean;
  spectraOnly: boolean;
  includeSolar: boolean;
  sort: string;
}

interface AppState {
  fleet: Fleet;
  derived: DerivedPlanet[];
  derivedById: Map<string, DerivedPlanet>;
  filtered: DerivedPlanet[];
  byHost: Map<string, DerivedPlanet[]>;
  solar: DerivedPlanet[];
  hasArchiveSpectra: boolean;
  datasetMaxDistance: number;
  filters: FilterState;
  view: ViewName;
  gridVisible: number;
  tablePage: number;
  tableSort: string;
  selected: string | null;
  focusedPlanetId: string | null;
  galaxyYear: number;
  yearPlaying: boolean;
  surveyConesVisible: boolean;
  distanceRulerVisible: boolean;
  showRefBands: boolean;
  solarOverlay: boolean;
  activeTour: TourId | null;
  brushedIds: Set<string> | null;
  warnings: string[];
}

const state: Partial<AppState> = {};
let galaxy: GalaxyView | null = null;
let compareDrawer: CompareDrawer | null = null;
let shortcutsModal: ShortcutsModal | null = null;
let detailOpen = false;
let searchDebounceTimer = 0;

const VIEWS: { id: ViewName; label: string; icon: keyof typeof ICONS; hint: string }[] = [
  { id: "galaxy", label: "Galaxy Map", icon: "orbit", hint: "3D map" },
  { id: "atlas", label: "Atlas", icon: "grid", hint: "browse" },
  { id: "lab", label: "Analytics", icon: "chart", hint: "charts" },
  { id: "worlds", label: "Habitable Worlds", icon: "trophy", hint: "ranking" },
  { id: "data", label: "Archive", icon: "table", hint: "table" },
];

// --- URL Sync Helper --------------------------------------------------------

function syncUrl(): void {
  const s = state as AppState;
  if (!s.filters) return;
  const camState = galaxy?.getCameraState?.();
  writeUrlStateDebounced(
    {
      view: s.view,
      planet: detailOpen ? s.selected : null,
      search: s.filters.search || undefined,
      cls: [...s.filters.classes][0] || undefined,
      method: [...s.filters.methods][0] || undefined,
      maxDist: s.filters.maxDistance,
      hab: s.filters.habitableOnly || undefined,
      rocky: s.filters.rockyOnly || undefined,
      spectra: s.filters.spectraOnly || undefined,
      solar: s.solarOverlay || s.filters.includeSolar || undefined,
      refBands: s.showRefBands,
      cones: s.surveyConesVisible || undefined,
      ruler: s.distanceRulerVisible || undefined,
      mw: galaxy?.galaxyVisibleValue || undefined,
      year: s.galaxyYear,
      color: galaxy?.colorModeValue,
      size: galaxy?.sizeModeValue,
      scale: galaxy?.scaleModeValue,
      tour: s.activeTour,
      cmp: compareDrawer?.selectedIds ? [...compareDrawer.selectedIds] : undefined,
      cam: s.view === "galaxy" && !detailOpen ? camState?.pos : undefined,
      target: s.view === "galaxy" && !detailOpen ? camState?.target : undefined,
    },
    { yearTo: s.filters.yearTo, maxDistance: s.datasetMaxDistance },
  );
}

// --- Boot -------------------------------------------------------------------

async function boot(): Promise<void> {
  const starfield = new Starfield(document.getElementById("starfield") as HTMLCanvasElement);
  void starfield;

  const bootEl = $("boot");
  const statusEl = $("boot-status");
  const messages = [
    "Contacting the NASA Exoplanet Archive…",
    "Downloading confirmed-planet records…",
    "Computing habitable zones…",
    "Deriving masses, densities and escape velocities…",
    "Placing worlds in galactic coordinates…",
  ];
  let messageIndex = 0;
  const cycle = window.setInterval(() => {
    messageIndex = (messageIndex + 1) % messages.length;
    statusEl.textContent = messages[messageIndex];
  }, 900);

  let fleet: Fleet;
  let warnings: string[] = [];
  try {
    const result = await loadFleet();
    fleet = result.fleet;
    warnings = result.warnings;
  } catch (error) {
    window.clearInterval(cycle);
    statusEl.textContent = "Could not reach any data source.";
    showFatal(error instanceof Error ? error.message : String(error));
    return;
  }

  window.clearInterval(cycle);
  statusEl.textContent = `Analysing ${fleet.planets.length.toLocaleString("en-US")} worlds…`;

  await nextFrame();
  const derived = fleet.planets.map(derive);
  derived.sort((a, b) => b.habitability - a.habitability);

  const derivedById = new Map<string, DerivedPlanet>();
  const byHost = new Map<string, DerivedPlanet[]>();
  let hasArchiveSpectra = false;

  for (const d of derived) {
    derivedById.set(d.id, d);
    if (spectraCount(d) > 0) hasArchiveSpectra = true;
    const list = byHost.get(d.planet.hostname);
    if (list) list.push(d);
    else byHost.set(d.planet.hostname, [d]);
  }
  for (const list of byHost.values()) {
    list.sort((a, b) => (a.semiMajorAxis ?? Number.POSITIVE_INFINITY) - (b.semiMajorAxis ?? Number.POSITIVE_INFINITY));
  }

  const distances = derived.map((d) => d.planet.sy_dist).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const years = derived.map((d) => d.planet.disc_year).filter((v) => Number.isFinite(v));
  const datasetMaxDistance = Math.ceil(Math.max(...distances, 100));
  const yearFrom = Math.min(...years);
  const yearTo = Math.max(...years);

  // Load Solar System early so Earth baseline & overlays are always ready.
  const { SOLAR_SYSTEM } = await import("./data/solarSystem");
  const solar = SOLAR_SYSTEM.map(derive);
  const solarById = new Map(solar.map((d) => [d.id, d]));

  const urlSnap = parseUrlState();

  Object.assign(state, {
    fleet,
    derived,
    derivedById,
    filtered: derived,
    byHost,
    solar,
    hasArchiveSpectra,
    datasetMaxDistance,
    warnings,
    gridVisible: 60,
    tablePage: 0,
    tableSort: "habitability_desc",
    selected: null,
    focusedPlanetId: null,
    galaxyYear: urlSnap.year !== undefined ? clamp(urlSnap.year, yearFrom, yearTo) : yearTo,
    yearPlaying: false,
    surveyConesVisible: Boolean(urlSnap.cones),
    distanceRulerVisible: Boolean(urlSnap.ruler),
    showRefBands: urlSnap.refBands ?? true,
    solarOverlay: Boolean(urlSnap.solar),
    activeTour: urlSnap.tour ?? null,
    brushedIds: null,
    view: urlSnap.view ?? "galaxy",
    filters: {
      search: urlSnap.search ?? "",
      classes: new Set<PlanetClass>(urlSnap.cls && PLANET_CLASSES.includes(urlSnap.cls as PlanetClass) ? [urlSnap.cls as PlanetClass] : []),
      methods: new Set<string>(urlSnap.method ? [urlSnap.method] : []),
      maxDistance: urlSnap.maxDist !== undefined ? clamp(urlSnap.maxDist, 10, datasetMaxDistance) : datasetMaxDistance,
      yearFrom,
      yearTo,
      habitableOnly: Boolean(urlSnap.hab),
      rockyOnly: Boolean(urlSnap.rocky),
      spectraOnly: Boolean(urlSnap.spectra),
      includeSolar: Boolean(urlSnap.solar),
      sort: "habitability_desc",
    } satisfies FilterState,
  });

  // Init Compare Drawer & Shortcuts Modal
  $("compare-btn-icon").innerHTML = ICONS.compare;
  $("shortcuts-btn-icon").innerHTML = ICONS.keyboard;

  const lookupPlanet = (id: string): DerivedPlanet | undefined => derivedById.get(id) ?? solarById.get(id);
  const getEarth = (): DerivedPlanet | undefined => solarById.get("Earth");

  compareDrawer = new CompareDrawer($("compare-drawer"), lookupPlanet, getEarth, {
    onOpenDetail: (id) => {
      compareDrawer?.setOpen(false);
      $("compare-open-btn").setAttribute("aria-expanded", "false");
      openDetail(id);
    },
    onRemove: (id) => {
      compareDrawer?.remove(id);
      updateCompareUI();
      syncUrl();
    },
    onClear: () => {
      compareDrawer?.clear();
      updateCompareUI();
      syncUrl();
    },
    onToggleEarth: () => syncUrl(),
    onClose: () => {
      $("compare-open-btn").setAttribute("aria-expanded", "false");
    },
  });
  if (urlSnap.cmp?.length) {
    compareDrawer.setIds(urlSnap.cmp.filter((id) => Boolean(lookupPlanet(id))));
  }
  updateCompareUI();

  shortcutsModal = new ShortcutsModal($("shortcuts-modal"));

  renderHeaderStats();
  renderTabs();
  renderTours();
  applyFilters({ skipUrl: true });

  bootEl.classList.add("hidden");
  $("shell").hidden = false;

  // Activate the starting view BEFORE anything measures the 3D stage.
  setViewInitial((state as AppState).view);
  window.setTimeout(() => bootEl.remove(), 800);

  for (const warning of warnings) toast("warn", "Reduced mode", warning);
  if (fleet.meta.origin === "snapshot") {
    toast("info", "Bundled snapshot", "The live archive feed was unavailable, so the app is showing its bundled snapshot of the catalogue.");
  }

  await initGalaxy(urlSnap);

  if ((state as AppState).view === "atlas") renderAtlas();
  if ((state as AppState).view === "lab") renderLab();
  if ((state as AppState).view === "worlds") renderWorlds();
  if ((state as AppState).view === "data") renderDataTable();

  if (urlSnap.planet && lookupPlanet(urlSnap.planet)) {
    openDetail(urlSnap.planet);
  }

  window.addEventListener("hashchange", applyHash);
}

function showFatal(message: string): void {
  const bootEl = $("boot");
  bootEl.innerHTML = `
    <div class="boot-inner">
      <div style="width:52px;height:52px;margin:0 auto 18px;color:var(--rose)">${ICONS.warning}</div>
      <h2 style="color:var(--rose)">Uplink failed</h2>
      <p style="max-width:44ch;margin:0 auto 18px;line-height:1.6">${escapeHtml(message)}</p>
      <button class="btn btn--primary" onclick="location.reload()" type="button">Retry connection</button>
    </div>`;
}

// --- Header, tabs, tours, toasts --------------------------------------------

function renderHeaderStats(): void {
  const s = state as AppState;
  const habitable = s.derived.filter((d) => d.potentiallyHabitable).length;
  const earthLike = s.derived.filter((d) => d.radiusEarth !== null && d.radiusEarth >= 0.8 && d.radiusEarth <= 1.5).length;
  const nearest = s.derived.reduce<number | null>((min, d) => {
    const dist = d.planet.sy_dist;
    if (typeof dist !== "number" || dist <= 0) return min;
    return min === null || dist < min ? dist : min;
  }, null);
  const methods = new Set(s.derived.map((d) => d.planet.discoverymethod)).size;
  $("header-stats").innerHTML = headerStats({ total: s.derived.length, habitable, earthLike, nearest, methods });

  const chip = $("feed-status");
  const text = $("feed-status-text");
  const origin = s.fleet.meta.origin ?? "network";
  chip.classList.toggle("warn", origin !== "network");
  text.textContent = origin === "network" ? "LIVE ARCHIVE" : origin === "snapshot" ? "SNAPSHOT" : "CACHED";
  chip.title = `${s.fleet.meta.source}\nFetched ${new Date(s.fleet.meta.fetchedAt).toLocaleString()}`;
}

function renderTabs(): void {
  const bar = $("tabbar");
  bar.innerHTML = VIEWS.map((v) => `
    <button class="tab" role="tab" id="tab-${v.id}" data-view="${v.id}" aria-selected="${v.id === state.view}" aria-controls="view-${v.id}" type="button">
      <span class="tab-icon" style="width:14px;height:14px;display:inline-flex">${ICONS[v.icon]}</span>
      ${v.label}
      ${v.id === "worlds" ? `<span class="tab-badge" id="worlds-badge">0</span>` : ""}
    </button>`).join("");

  bar.querySelectorAll<HTMLButtonElement>(".tab").forEach((tab) => {
    tab.addEventListener("click", () => setView(tab.dataset.view as ViewName));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const index = VIEWS.findIndex((v) => v.id === state.view);
      const next = VIEWS[(index + (event.key === "ArrowRight" ? 1 : VIEWS.length - 1)) % VIEWS.length];
      setView(next.id);
      bar.querySelector<HTMLButtonElement>(`[data-view="${next.id}"]`)?.focus();
    });
  });

  const badge = document.getElementById("worlds-badge");
  if (badge) badge.textContent = String((state as AppState).derived.filter((d) => d.potentiallyHabitable).length);
}

function renderTours(): void {
  const s = state as AppState;
  renderToursBar($("tours-bar"), s.activeTour, (id) => runTour(id), () => clearTour());
}

function runTour(id: TourId): void {
  const s = state as AppState;
  const spec = TOURS.find((t) => t.id === id);
  if (!spec) return;

  stopYearPlay(true);
  s.activeTour = id;
  renderTours();

  // Clear narrow filters first so each story starts cleanly.
  s.filters.search = "";
  s.filters.classes = new Set();
  s.filters.methods = new Set();
  s.filters.habitableOnly = false;
  s.filters.rockyOnly = false;
  s.filters.spectraOnly = false;
  s.filters.maxDistance = s.datasetMaxDistance;
  s.galaxyYear = s.filters.yearTo;

  if (id === "trappist") {
    s.filters.search = "TRAPPIST-1";
    setView("galaxy");
    applyFilters({ skipUrl: true });
    galaxy?.setScaleMode("nearby");
    galaxy?.setColorMode("habitability");
    galaxy?.focusPlanet("TRAPPIST-1 e");
    syncGalaxyControlsUI();
    window.setTimeout(() => openDetail("TRAPPIST-1 e"), prefersReducedMotion() ? 40 : 480);
  } else if (id === "peg51") {
    s.galaxyYear = 1995;
    setView("galaxy");
    applyFilters({ skipUrl: true });
    galaxy?.setYear(1995);
    galaxy?.setScaleMode("nearby");
    galaxy?.setColorMode("method");
    galaxy?.focusPlanet("51 Peg b");
    syncGalaxyControlsUI();
    renderGalaxyHud();
  } else if (id === "jwst") {
    s.filters.spectraOnly = true;
    setView("galaxy");
    applyFilters({ skipUrl: true });
    galaxy?.setColorMode("habitability");
    galaxy?.setScaleMode("spread");
    syncGalaxyControlsUI();
    if (!s.hasArchiveSpectra) {
      toast("info", "Curated JWST targets", "Bundled offline snapshot omits archive spectrum counts, so this highlights 22 iconic published JWST Cycle 1–3 targets.");
    }
  } else if (id === "closest") {
    s.filters.rockyOnly = true;
    s.filters.maxDistance = 200;
    s.filters.sort = "dist_asc";
    setView("galaxy");
    applyFilters({ skipUrl: true });
    galaxy?.setScaleMode("nearby");
    galaxy?.setColorMode("habitability");
    galaxy?.setDistanceRulerVisible(true);
    s.distanceRulerVisible = true;
    syncGalaxyControlsUI();
  } else if (id === "kepler") {
    s.surveyConesVisible = true;
    setView("galaxy");
    applyFilters({ skipUrl: true });
    galaxy?.setSurveyConesVisible(true);
    galaxy?.setColorMode("method");
    galaxy?.setScaleMode("spread");
    galaxy?.focusGalacticDirection(76.3, 13.0, 800);
    syncGalaxyControlsUI();
  }

  toast("info", spec.label, spec.story);
  syncUrl();
}

function clearTour(): void {
  const s = state as AppState;
  s.activeTour = null;
  resetAllFilters();
  renderTours();
  syncUrl();
}

function setViewInitial(view: ViewName): void {
  const s = state as AppState;
  s.view = view;
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.setAttribute("aria-selected", String((tab as HTMLElement).dataset.view === view));
  });
  document.querySelectorAll<HTMLElement>(".view").forEach((section) => {
    section.classList.toggle("active", section.id === `view-${view}`);
  });
}

function setView(view: ViewName): void {
  const s = state as AppState;
  s.view = view;
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.setAttribute("aria-selected", String((tab as HTMLElement).dataset.view === view));
  });
  document.querySelectorAll<HTMLElement>(".view").forEach((section) => {
    section.classList.toggle("active", section.id === `view-${view}`);
  });

  if (view === "galaxy") {
    window.setTimeout(() => {
      galaxy?.resizeIfNeeded();
      renderGalaxyHud();
      renderGalaxyLegend();
    }, 40);
  }
  if (view === "atlas") renderAtlas();
  if (view === "lab") renderLab();
  if (view === "worlds") renderWorlds();
  if (view === "data") renderDataTable();
  syncUrl();
}

function toast(kind: "error" | "warn" | "info", title: string, message: string): void {
  const host = $("toasts");
  const node = document.createElement("div");
  node.className = `toast toast--${kind}`;
  node.innerHTML = `<div style="width:16px;height:16px;flex:0 0 auto;color:${kind === "error" ? "var(--rose)" : kind === "warn" ? "var(--amber)" : "var(--cyan)"}">${kind === "info" ? ICONS.info : ICONS.warning}</div>
    <div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(message)}</p></div>`;
  host.appendChild(node);
  window.setTimeout(() => {
    node.style.transition = "opacity .4s ease, transform .4s ease";
    node.style.opacity = "0";
    node.style.transform = "translateX(26px)";
    window.setTimeout(() => node.remove(), 420);
  }, 6500);
}

// --- Compare helpers --------------------------------------------------------

function handleToggleCompare(id: string): void {
  if (!compareDrawer) return;
  const result = compareDrawer.toggle(id);
  if (result === "full") {
    toast("warn", "Compare limit reached", "You can compare up to 4 worlds side by side (plus Earth). Remove one to add another.");
    return;
  }
  updateCompareUI();
  syncUrl();
}

function updateCompareUI(): void {
  if (!compareDrawer) return;
  const count = compareDrawer.size;
  const badge = document.getElementById("compare-badge");
  if (badge) badge.textContent = String(count);
  const btn = document.getElementById("compare-open-btn");
  if (btn) btn.setAttribute("aria-expanded", String(compareDrawer.isOpen));

  // Sync every visible compare toggle button in-place without full re-render.
  document.querySelectorAll<HTMLButtonElement>("[data-compare]").forEach((el) => {
    const id = el.dataset.compare!;
    const active = compareDrawer!.has(id);
    el.classList.toggle("active", active);
    el.setAttribute("aria-pressed", String(active));
    const isDetailBtn = el.id === "detail-compare-btn";
    el.innerHTML = `${icon(active ? "check" : "compare", isDetailBtn ? 12 : 11)}<span>${active ? (isDetailBtn ? "In Compare" : "Added") : "Compare"}</span>`;
  });
}

// --- Filtering --------------------------------------------------------------

function applyFilters(options: { skipUrl?: boolean } = {}): void {
  const s = state as AppState;
  const f = s.filters;
  const search = f.search.trim().toLowerCase();
  const curatedFallback = !s.hasArchiveSpectra;

  const result = s.derived.filter((d) => {
    if (search && !(d.planet.pl_name.toLowerCase().includes(search) || d.planet.hostname.toLowerCase().includes(search))) return false;
    if (f.classes.size && !f.classes.has(d.cls)) return false;
    if (f.methods.size && !f.methods.has(d.planet.discoverymethod)) return false;
    if (typeof d.planet.sy_dist === "number" && d.planet.sy_dist > f.maxDistance) return false;
    if (d.planet.disc_year < f.yearFrom || d.planet.disc_year > f.yearTo) return false;
    if (f.habitableOnly && !d.potentiallyHabitable) return false;
    if (f.rockyOnly && !(d.radiusEarth !== null && d.radiusEarth <= 1.8)) return false;
    if (f.spectraOnly && !hasSpectraData(d, curatedFallback)) return false;
    return true;
  });

  result.sort((a, b) => {
    const key = sortKeyFor(f.sort);
    const va = key(a);
    const vb = key(b);
    if (typeof va === "string" || typeof vb === "string") return String(va).localeCompare(String(vb));
    return (va as number) - (vb as number);
  });

  s.filtered = result;
  s.gridVisible = 60;

  // Attribute-only GPU filter update — NEVER rebuild BufferGeometry on keystrokes!
  if (galaxy) {
    const allMatch = result.length === s.derived.length;
    galaxy.setFilterIds(allMatch ? null : new Set(result.map((d) => d.id)));
  }

  if (s.view === "galaxy") {
    syncGalaxyControlsUI();
    updateGalaxyTopList();
    renderGalaxyHud();
    renderGalaxyLegend();
  }
  if (s.view === "atlas") renderAtlas();
  if (s.view === "lab") renderLab();
  if (s.view === "worlds") renderWorlds();
  if (s.view === "data") renderDataTable();
  if (!options.skipUrl) syncUrl();
}

function scheduleSearch(value: string): void {
  const s = state as AppState;
  s.filters.search = value;
  window.clearTimeout(searchDebounceTimer);
  searchDebounceTimer = window.setTimeout(() => {
    applyFilters();
  }, 160);
}

function resetAllFilters(): void {
  const s = state as AppState;
  s.filters.search = "";
  s.filters.classes = new Set();
  s.filters.methods = new Set();
  s.filters.habitableOnly = false;
  s.filters.rockyOnly = false;
  s.filters.spectraOnly = false;
  s.filters.maxDistance = s.datasetMaxDistance;
  s.filters.sort = "habitability_desc";
  s.galaxyYear = s.filters.yearTo;
  s.activeTour = null;
  stopYearPlay(true);
  galaxy?.setYear(s.galaxyYear);
  galaxy?.focusPlanet(null);
  clearBrush(true);
  renderTours();
  applyFilters();
  if (s.view === "atlas") syncAtlasControlsUI();
  if (s.view === "data") syncDataSearchUI();
}

// --- Brushing (Linked 2D <-> 3D) --------------------------------------------

function setBrushedIds(ids: Set<string> | null): void {
  const s = state as AppState;
  s.brushedIds = ids && ids.size > 0 ? new Set(ids) : null;
  galaxy?.setHighlightIds(s.brushedIds);
  updateBrushBadges();
  renderGalaxyHud();
}

function clearBrush(silent = false): void {
  const s = state as AppState;
  s.brushedIds = null;
  galaxy?.setHighlightIds(null);
  for (const chart of charts) chart.clearBrush?.();
  updateBrushBadges();
  if (!silent) renderGalaxyHud();
}

function updateBrushBadges(): void {
  const s = state as AppState;
  const count = s.brushedIds?.size ?? 0;
  document.querySelectorAll<HTMLElement>("[data-brush-badge]").forEach((host) => {
    if (count > 0) {
      host.hidden = false;
      host.innerHTML = `<span class="chip chip--violet">${int(count)} brushed</span><button class="btn btn--sm btn--ghost" type="button" data-clear-brush="1">Clear</button>`;
      host.querySelector<HTMLButtonElement>("[data-clear-brush]")?.addEventListener("click", () => clearBrush());
    } else {
      host.hidden = true;
      host.innerHTML = "";
    }
  });
}

// --- Galaxy view ------------------------------------------------------------

async function initGalaxy(urlSnap: ReturnType<typeof parseUrlState>): Promise<void> {
  const s = state as AppState;
  const stage = $("galaxy-stage");
  const canvasHost = $("galaxy-canvas");
  for (let attempt = 0; attempt < 30 && (!stage.clientWidth || !stage.clientHeight); attempt += 1) {
    await nextFrame();
  }

  galaxy = new GalaxyView(canvasHost, { reducedMotion: prefersReducedMotion() });
  // Load full dataset once so filtering uses attribute-only setFilterIds().
  galaxy.setPlanets(s.derived);
  if (s.filtered.length !== s.derived.length) {
    galaxy.setFilterIds(new Set(s.filtered.map((d) => d.id)));
  }
  galaxy.setYear(s.galaxyYear);
  if (urlSnap.color) galaxy.setColorMode(urlSnap.color as ColorMode);
  if (urlSnap.size) galaxy.setSizeMode(urlSnap.size as SizeMode);
  if (urlSnap.scale) galaxy.setScaleMode(urlSnap.scale as ScaleMode);
  if (urlSnap.mw) galaxy.setGalaxyVisible(true);
  galaxy.setSurveyConesVisible(s.surveyConesVisible);
  galaxy.setDistanceRulerVisible(s.distanceRulerVisible);
  if (urlSnap.cam && urlSnap.target) {
    galaxy.setCameraState(urlSnap.cam, urlSnap.target);
  }

  galaxy.onHoverChange((d, event) => {
    const tooltip = $("galaxy-tooltip");
    if (!d || !event) { tooltip.classList.remove("visible"); return; }
    const temp = formatTemp(d.equilibriumTemp);
    const radius = formatRadius(d.radiusEarth);
    tooltip.innerHTML = `
      <div class="tooltip-title">${escapeHtml(d.planet.pl_name)}</div>
      <div class="tooltip-sub">${escapeHtml(d.planet.hostname)} · ${d.cls}</div>
      <div class="tooltip-row"><span>Distance</span><b>${formatLightYears(d.planet.sy_dist)}</b></div>
      <div class="tooltip-row"><span>Radius</span><b>${radius.value} ${radius.unit}</b></div>
      <div class="tooltip-row"><span>Eq. temp</span><b>${temp.value} ${temp.unit}</b></div>
      <div class="tooltip-row"><span>Habitability</span><b>${d.habitability.toFixed(1)}</b></div>
      <div class="tooltip-row"><span>Discovered</span><b>${d.planet.disc_year}</b></div>
      <div style="font-family:var(--font-mono);font-size:12.5px;color:var(--text-faint);margin-top:5px">click to open dossier</div>`;
    tooltip.classList.add("visible");
    const rect = stage.getBoundingClientRect();
    const x = clamp(event.clientX - rect.left + 16, 8, rect.width - 240);
    const y = clamp(event.clientY - rect.top - 20, 8, rect.height - 140);
    tooltip.style.transform = `translate(${x}px, ${y}px)`;
  });
  galaxy.onSelectPlanet((d) => openDetail(d.id));

  // Sync camera state lazily after user drags or zooms.
  const saveCam = () => { if (s.view === "galaxy" && !detailOpen) syncUrl(); };
  canvasHost.addEventListener("pointerup", saveCam);
  canvasHost.addEventListener("wheel", saveCam, { passive: true });

  renderGalaxySidebar();
  renderGalaxyHud();
  renderGalaxyLegend();
}

function renderGalaxySidebar(): void {
  const s = state as AppState;
  const sidebar = $("galaxy-sidebar");
  if (sidebar.dataset.built) {
    syncGalaxyControlsUI();
    updateGalaxyTopList();
    return;
  }

  const colorModes: { id: ColorMode; label: string }[] = [
    { id: "class", label: "Type" },
    { id: "temperature", label: "Temp" },
    { id: "method", label: "Method" },
    { id: "year", label: "Era" },
    { id: "habitability", label: "Habitability" },
  ];
  const sizeModes: { id: SizeMode; label: string }[] = [
    { id: "radius", label: "Radius" },
    { id: "mass", label: "Mass" },
    { id: "year", label: "Year" },
    { id: "distance", label: "Distance" },
    { id: "uniform", label: "Equal" },
  ];
  const methods = [...new Set(s.derived.map((d) => d.planet.discoverymethod))].sort();

  sidebar.innerHTML = `
    <div class="side-section">
      <h3><i class="h3-mark"></i> Show overlays</h3>
      <label class="switch side-switch">
        <input type="checkbox" id="show-exoplanets" checked disabled />
        <span class="switch-track"></span>
        <span>${int(s.derived.length)} exoplanets <span style="color:var(--text-faint)">(always on)</span></span>
      </label>
      <label class="switch side-switch">
        <input type="checkbox" id="show-galaxy" ${galaxy?.galaxyVisibleValue ? "checked" : ""} />
        <span class="switch-track"></span>
        <span>Milky Way &amp; distance rings</span>
      </label>
      <label class="switch side-switch">
        <input type="checkbox" id="show-cones" ${s.surveyConesVisible ? "checked" : ""} />
        <span class="switch-track"></span>
        <span>Survey bias cones (Kepler / K2 / TESS)</span>
      </label>
      <label class="switch side-switch">
        <input type="checkbox" id="show-ruler" ${s.distanceRulerVisible ? "checked" : ""} />
        <span class="switch-track"></span>
        <span>Sol → target distance ruler</span>
      </label>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Orbit around</h3>
      <div class="seg" style="width:100%" id="centre-mode">
        <button type="button" data-centre="sun" aria-pressed="true" style="flex:1">The Sun</button>
        <button type="button" data-centre="data" aria-pressed="false" style="flex:1">Data centre</button>
      </div>
      <p class="side-note">
        Heliocentric frame with Sol at origin. Kepler's plume points toward Cygnus
        (<b>l ≈ 76.3°, b ≈ +13.0°</b>; declination +44°), illustrating survey selection bias.
      </p>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Distance scale</h3>
      <div class="seg" style="width:100%;flex-wrap:wrap" id="scale-mode">
        <button type="button" data-scale="spread" aria-pressed="true" style="flex:1">All distances</button>
        <button type="button" data-scale="nearby" aria-pressed="false" style="flex:1">Within 200 pc</button>
        <button type="button" data-scale="log" aria-pressed="false" style="flex:1">Logarithmic</button>
      </div>
      <p class="side-note" id="scale-note"></p>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Find a world</h3>
      <div class="search-box" style="flex:1">
        ${ICONS.search}
        <input class="field field--sm" id="galaxy-search" type="search" placeholder="Name or host star… (/)" value="${escapeHtml(s.filters.search)}" />
      </div>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Colour by</h3>
      <div class="seg" style="width:100%;flex-wrap:wrap" id="color-mode">${colorModes.map((m) => `<button type="button" data-mode="${m.id}" aria-pressed="false">${m.label}</button>`).join("")}</div>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Size by</h3>
      <div class="seg" style="width:100%;flex-wrap:wrap" id="size-mode">${sizeModes.map((m) => `<button type="button" data-mode="${m.id}" aria-pressed="false">${m.label}</button>`).join("")}</div>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Narrow the field</h3>
      <div class="select-wrap" style="margin-bottom:8px">
        <select class="field field--sm" id="galaxy-class">${selectOptions([{ value: "", label: "All planet types" }, ...PLANET_CLASSES.map((c) => ({ value: c, label: c }))], [...s.filters.classes][0] ?? "")}</select>
      </div>
      <div class="select-wrap" style="margin-bottom:8px">
        <select class="field field--sm" id="galaxy-method">${selectOptions([{ value: "", label: "All discovery methods" }, ...methods.map((m) => ({ value: m, label: m }))], [...s.filters.methods][0] ?? "")}</select>
      </div>
      <label class="range-label">
        <span>Max distance</span><span id="distance-label" style="color:var(--cyan)">${int(s.filters.maxDistance)} pc</span>
      </label>
      <input class="range" type="range" id="galaxy-distance" min="10" max="${s.datasetMaxDistance}" step="10" value="${s.filters.maxDistance}" aria-label="Maximum distance in parsecs" />
      <label class="switch side-switch" style="margin-top:8px">
        <input type="checkbox" id="galaxy-habitable" ${s.filters.habitableOnly ? "checked" : ""} />
        <span class="switch-track"></span>
        <span>Habitable-zone rocky worlds</span>
      </label>
      <label class="switch side-switch">
        <input type="checkbox" id="galaxy-spectra" ${s.filters.spectraOnly ? "checked" : ""} />
        <span class="switch-track"></span>
        <span>JWST / Spectra only${s.hasArchiveSpectra ? "" : " (curated)"}</span>
      </label>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Most habitable</h3>
      <div style="display:flex;flex-direction:column;gap:6px" id="galaxy-top"></div>
    </div>

    <div class="side-section">
      <h3><i class="h3-mark"></i> Time machine</h3>
      <div style="font-family:var(--font-mono);font-size:14px;color:var(--text-faint);line-height:1.6;margin-bottom:8px">
        Showing <b id="year-count-live" style="color:var(--cyan)">0</b> of <span id="year-total-live">${int(s.filtered.length)}</span> worlds<br />
        discovered by <b id="year-live" style="color:#fff">${s.galaxyYear}</b>
      </div>
      <input class="range" type="range" id="year-range" min="${s.filters.yearFrom}" max="${s.filters.yearTo}" step="1" value="${s.galaxyYear}" aria-label="Discovery year" />
      <div style="display:flex;gap:6px;margin-top:6px">
        <button class="btn btn--sm" type="button" id="year-play" style="flex:1;justify-content:center">▶ Play history</button>
        <button class="btn btn--sm" type="button" id="year-reset" title="Reset to latest year">${ICONS.reset}</button>
      </div>
    </div>

    <div class="side-section" style="margin-top:auto">
      <button class="btn btn--ghost btn--sm" type="button" id="galaxy-reset" style="width:100%;justify-content:center">${ICONS.reset} Clear all filters</button>
    </div>
  `;
  sidebar.dataset.built = "1";

  // Wire controls once — zero DOM teardown during typing or scrubbing!
  sidebar.querySelector<HTMLInputElement>("#galaxy-search")?.addEventListener("input", (event) => {
    scheduleSearch((event.target as HTMLInputElement).value);
  });

  sidebar.querySelectorAll<HTMLButtonElement>("#centre-mode button").forEach((button) => {
    button.addEventListener("click", () => {
      galaxy?.setCentredOnData(button.dataset.centre === "data");
      syncGalaxyControlsUI();
      syncUrl();
    });
  });

  sidebar.querySelector<HTMLInputElement>("#show-galaxy")?.addEventListener("change", (event) => {
    galaxy?.setGalaxyVisible((event.target as HTMLInputElement).checked);
    renderGalaxyHud();
    syncUrl();
  });

  sidebar.querySelector<HTMLInputElement>("#show-cones")?.addEventListener("change", (event) => {
    s.surveyConesVisible = (event.target as HTMLInputElement).checked;
    galaxy?.setSurveyConesVisible(s.surveyConesVisible);
    renderGalaxyHud();
    syncUrl();
  });

  sidebar.querySelector<HTMLInputElement>("#show-ruler")?.addEventListener("change", (event) => {
    s.distanceRulerVisible = (event.target as HTMLInputElement).checked;
    galaxy?.setDistanceRulerVisible(s.distanceRulerVisible);
    syncUrl();
  });

  sidebar.querySelectorAll<HTMLButtonElement>("#scale-mode button").forEach((button) => {
    button.addEventListener("click", () => {
      galaxy?.setScaleMode(button.dataset.scale as ScaleMode);
      syncGalaxyControlsUI();
      renderGalaxyHud();
      syncUrl();
    });
  });

  sidebar.querySelectorAll<HTMLButtonElement>("#color-mode button").forEach((button) => {
    button.addEventListener("click", () => {
      galaxy?.setColorMode(button.dataset.mode as ColorMode);
      syncGalaxyControlsUI();
      renderGalaxyLegend();
      renderGalaxyHud();
      syncUrl();
    });
  });

  sidebar.querySelectorAll<HTMLButtonElement>("#size-mode button").forEach((button) => {
    button.addEventListener("click", () => {
      galaxy?.setSizeMode(button.dataset.mode as SizeMode);
      syncGalaxyControlsUI();
      syncUrl();
    });
  });

  sidebar.querySelector<HTMLSelectElement>("#galaxy-class")?.addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    s.filters.classes = new Set(value ? [value as PlanetClass] : []);
    applyFilters();
  });

  sidebar.querySelector<HTMLSelectElement>("#galaxy-method")?.addEventListener("change", (event) => {
    const value = (event.target as HTMLSelectElement).value;
    s.filters.methods = new Set(value ? [value] : []);
    applyFilters();
  });

  const distanceSlider = sidebar.querySelector<HTMLInputElement>("#galaxy-distance");
  distanceSlider?.addEventListener("input", () => {
    s.filters.maxDistance = Number(distanceSlider.value);
    const label = document.getElementById("distance-label");
    if (label) label.textContent = `${int(s.filters.maxDistance)} pc`;
    // Fast attribute-only filter update while sliding.
    applyFilters({ skipUrl: true });
  });
  distanceSlider?.addEventListener("change", () => syncUrl());

  sidebar.querySelector<HTMLInputElement>("#galaxy-habitable")?.addEventListener("change", (event) => {
    s.filters.habitableOnly = (event.target as HTMLInputElement).checked;
    applyFilters();
  });

  sidebar.querySelector<HTMLInputElement>("#galaxy-spectra")?.addEventListener("change", (event) => {
    s.filters.spectraOnly = (event.target as HTMLInputElement).checked;
    applyFilters();
    if (s.filters.spectraOnly && !s.hasArchiveSpectra) {
      toast("info", "Curated JWST targets", "Bundled snapshot omits archive spectrum counts; showing 22 iconic published JWST targets.");
    }
  });

  const yearSlider = sidebar.querySelector<HTMLInputElement>("#year-range");
  yearSlider?.addEventListener("input", () => {
    s.galaxyYear = Number(yearSlider.value);
    galaxy?.setYear(s.galaxyYear);
    updateYearReadout();
    renderGalaxyHud();
  });
  yearSlider?.addEventListener("change", () => {
    if (s.view === "worlds") renderWorlds();
    syncUrl();
  });

  sidebar.querySelector<HTMLButtonElement>("#year-play")?.addEventListener("click", () => {
    s.yearPlaying ? stopYearPlay() : startYearPlay();
  });

  sidebar.querySelector<HTMLButtonElement>("#year-reset")?.addEventListener("click", () => {
    stopYearPlay(true);
    s.galaxyYear = s.filters.yearTo;
    galaxy?.setYear(s.galaxyYear);
    syncGalaxyControlsUI();
    renderGalaxyHud();
    syncUrl();
  });

  sidebar.querySelector<HTMLButtonElement>("#galaxy-reset")?.addEventListener("click", resetAllFilters);

  syncGalaxyControlsUI();
  updateGalaxyTopList();
}

function updateYearReadout(): void {
  const s = state as AppState;
  const visibleCount = s.filtered.filter((d) => d.planet.disc_year <= s.galaxyYear).length;
  const yearLive = document.getElementById("year-live");
  if (yearLive) yearLive.textContent = String(s.galaxyYear);
  const countLive = document.getElementById("year-count-live");
  if (countLive) countLive.textContent = int(visibleCount);
  const totalLive = document.getElementById("year-total-live");
  if (totalLive) totalLive.textContent = int(s.filtered.length);
  const yearRange = document.getElementById("year-range") as HTMLInputElement | null;
  if (yearRange && yearRange.value !== String(s.galaxyYear)) yearRange.value = String(s.galaxyYear);
}

function syncGalaxyControlsUI(): void {
  const s = state as AppState;
  const sidebar = document.getElementById("galaxy-sidebar");
  if (!sidebar || !sidebar.dataset.built) return;

  const searchEl = document.getElementById("galaxy-search") as HTMLInputElement | null;
  if (searchEl && document.activeElement !== searchEl && searchEl.value !== s.filters.search) {
    searchEl.value = s.filters.search;
  }
  const clsEl = document.getElementById("galaxy-class") as HTMLSelectElement | null;
  if (clsEl) clsEl.value = [...s.filters.classes][0] ?? "";
  const methodEl = document.getElementById("galaxy-method") as HTMLSelectElement | null;
  if (methodEl) methodEl.value = [...s.filters.methods][0] ?? "";
  const distEl = document.getElementById("galaxy-distance") as HTMLInputElement | null;
  if (distEl) distEl.value = String(s.filters.maxDistance);
  const distLabel = document.getElementById("distance-label");
  if (distLabel) distLabel.textContent = `${int(s.filters.maxDistance)} pc`;
  const habEl = document.getElementById("galaxy-habitable") as HTMLInputElement | null;
  if (habEl) habEl.checked = s.filters.habitableOnly;
  const specEl = document.getElementById("galaxy-spectra") as HTMLInputElement | null;
  if (specEl) specEl.checked = s.filters.spectraOnly;
  const mwEl = document.getElementById("show-galaxy") as HTMLInputElement | null;
  if (mwEl) mwEl.checked = Boolean(galaxy?.galaxyVisibleValue);
  const conesEl = document.getElementById("show-cones") as HTMLInputElement | null;
  if (conesEl) conesEl.checked = s.surveyConesVisible;
  const rulerEl = document.getElementById("show-ruler") as HTMLInputElement | null;
  if (rulerEl) rulerEl.checked = s.distanceRulerVisible;

  const centred = Boolean(galaxy?.centredOnDataValue);
  sidebar.querySelectorAll<HTMLButtonElement>("#centre-mode button").forEach((b) => {
    b.setAttribute("aria-pressed", String((b.dataset.centre === "data") === centred));
  });
  const scale = galaxy?.scaleModeValue ?? "spread";
  sidebar.querySelectorAll<HTMLButtonElement>("#scale-mode button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.scale === scale));
  });
  const scaleNote = document.getElementById("scale-note");
  if (scaleNote) {
    scaleNote.textContent = scale === "spread"
      ? "Linear nearby, asinh far out to 8 kpc. Every distance gets its own radius with zero shell clamping."
      : scale === "nearby"
        ? "Strictly linear to 200 pc. Anything further out is hidden rather than stacked on the rim."
        : "Fully logarithmic: 1.3 pc and 8 kpc in one frame, at the cost of crowding the near field.";
  }
  const col = galaxy?.colorModeValue ?? "class";
  sidebar.querySelectorAll<HTMLButtonElement>("#color-mode button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.mode === col));
  });
  const sz = galaxy?.sizeModeValue ?? "radius";
  sidebar.querySelectorAll<HTMLButtonElement>("#size-mode button").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.mode === sz));
  });
  const playBtn = document.getElementById("year-play");
  if (playBtn) playBtn.textContent = s.yearPlaying ? "❚❚ Pause" : "▶ Play history";

  updateYearReadout();
}

function updateGalaxyTopList(): void {
  const s = state as AppState;
  const host = document.getElementById("galaxy-top");
  if (!host) return;
  const top = s.filtered.slice(0, 6);
  host.innerHTML = top.map((d) => `
    <button class="btn btn--ghost" type="button" data-focus="${escapeHtml(d.id)}" style="justify-content:space-between;text-align:left;width:100%;padding:7px 9px">
      <span style="display:flex;align-items:center;gap:8px;min-width:0">
        <span class="planet-swatch" style="width:18px;height:18px;${swatchStyle(d)}"></span>
        <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:16px">${escapeHtml(d.planet.pl_name)}</span>
      </span>
      <b style="font-family:var(--font-mono);font-size:15.5px;color:${CLASS_COLORS[d.cls]}">${d.habitability.toFixed(0)}</b>
    </button>`).join("") || `<p style="font-size:15.5px;color:var(--text-faint);margin:0">No worlds match the current filters.</p>`;

  host.querySelectorAll<HTMLButtonElement>("[data-focus]").forEach((button) => {
    button.addEventListener("click", () => {
      const id = button.dataset.focus!;
      galaxy?.focusPlanet(id);
      window.setTimeout(() => openDetail(id), prefersReducedMotion() ? 40 : 480);
    });
  });
}

let yearTimer = 0;
function startYearPlay(fromYear?: number): void {
  const s = state as AppState;
  if (prefersReducedMotion()) {
    toast("info", "Reduced motion", "Auto-playback is paused because reduced motion is enabled. Drag the year slider to scrub history.");
    return;
  }
  s.yearPlaying = true;
  s.galaxyYear = fromYear ?? s.filters.yearFrom;
  galaxy?.setYear(s.galaxyYear);
  syncGalaxyControlsUI();
  renderGalaxyHud();
  window.clearInterval(yearTimer);
  yearTimer = window.setInterval(() => {
    s.galaxyYear += 1;
    if (s.galaxyYear >= s.filters.yearTo) {
      s.galaxyYear = s.filters.yearTo;
      stopYearPlay();
      return;
    }
    galaxy?.setYear(s.galaxyYear);
    updateYearReadout();
    renderGalaxyHud();
  }, 320);
}

function stopYearPlay(silent = false): void {
  const s = state as AppState;
  s.yearPlaying = false;
  window.clearInterval(yearTimer);
  if (!silent) {
    syncGalaxyControlsUI();
    syncUrl();
  }
}

function renderGalaxyHud(): void {
  const s = state as AppState;
  const visible = s.filtered.filter((d) => d.planet.disc_year <= s.galaxyYear);
  const brushCount = s.brushedIds?.size ?? 0;
  $("galaxy-hud").innerHTML = `
    <div class="hud-card">
      <div style="font-family:var(--font-mono);font-size:12.5px;letter-spacing:.06em;text-transform:uppercase;color:var(--text-faint)">Worlds on screen</div>
      <div style="font-family:var(--font-mono);font-size:31px;font-weight:700;color:#fff;line-height:1.2">${int(visible.length)}</div>
      <div style="font-size:14px;color:var(--text-faint)">of ${int(s.derived.length)} confirmed · up to ${s.galaxyYear}</div>
      <div class="brush-badge-host" data-brush-badge ${brushCount > 0 ? "" : "hidden"}></div>
    </div>
    <div class="hud-card" style="font-family:var(--font-mono);font-size:13.5px;line-height:1.65">
      <div style="color:var(--cyan)">DRAG orbit · SCROLL zoom</div>
      <div style="color:var(--text-faint)">HOVER probe · CLICK dossier</div>
      <div style="color:var(--text-faint);margin-top:4px">${{
        spread: "Asinh scale · 1 pc → 8 kpc",
        nearby: "Linear · within 200 pc",
        log: "Log scale · 1.3 pc → 8 kpc",
      }[galaxy?.scaleModeValue ?? "spread"]}</div>
      <div style="color:var(--text-faint)">Centre: ${(galaxy?.centredOnDataValue ?? false) ? "data centroid" : "Sol (origin)"}</div>
      <div style="color:var(--text-faint);opacity:.8">${s.surveyConesVisible ? "Survey cones ON" : "Survey cones OFF"} · ${(galaxy?.galaxyVisibleValue ?? false) ? "Milky Way ON" : "Milky Way OFF"}</div>
    </div>`;
  updateBrushBadges();
}

function renderGalaxyLegend(): void {
  const s = state as AppState;
  const mode = galaxy?.colorModeValue ?? "class";
  document.getElementById("galaxy-legend")?.remove();

  let rows: { color: string; label: string }[] = [];
  if (mode === "class") {
    rows = PLANET_CLASSES.map((c) => ({ color: CLASS_COLORS[c], label: c }));
  } else if (mode === "method") {
    const counts = new Map<string, number>();
    for (const d of s.filtered) counts.set(d.planet.discoverymethod, (counts.get(d.planet.discoverymethod) ?? 0) + 1);
    rows = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([m]) => ({ color: methodColor(m), label: m }));
  } else if (mode === "temperature") {
    rows = [
      { color: "#7c3aed", label: "< 100 K" }, { color: "#3b82f6", label: "250 K" },
      { color: "#22d3ee", label: "400 K" }, { color: "#facc15", label: "700 K" },
      { color: "#fb923c", label: "1,200 K" }, { color: "#ef4444", label: "> 2,500 K" },
    ];
  } else if (mode === "habitability") {
    rows = [
      { color: "#1e3a8a", label: "Uninhabitable" }, { color: "#facc15", label: "Marginal" },
      { color: "#22c55e", label: "Promising" },
    ];
  } else {
    rows = [
      { color: "hsl(223,85%,45%)", label: "1992–2005" }, { color: "hsl(180,85%,50%)", label: "2010" },
      { color: "hsl(120,85%,58%)", label: "2020" }, { color: "hsl(40,85%,63%)", label: "2026" },
    ];
  }

  const legend = document.createElement("div");
  legend.className = "galaxy-legend";
  legend.id = "galaxy-legend";
  legend.innerHTML = `<h4>${mode === "class" ? "Planet type" : mode === "method" ? "Discovery method" : mode === "temperature" ? "Equilibrium temperature" : mode === "year" ? "Discovery era" : "Habitability index"}</h4>
    ${rows.map((r) => `<div class="legend-row"><i class="dot" style="background:${r.color}"></i>${escapeHtml(r.label)}</div>`).join("")}`;
  $("galaxy-stage").appendChild(legend);
}

// --- Atlas (persistent filter bar -> incremental grid updates) --------------

function renderAtlas(): void {
  const s = state as AppState;
  const host = $("atlas-body");

  if (!host.dataset.built) {
    const methods = [...new Set(s.derived.map((d) => d.planet.discoverymethod))].sort();
    host.innerHTML = `
      <div class="panel filter-bar">
        <div class="search-box">
          ${ICONS.search}
          <input class="field" id="atlas-search" type="search" placeholder="Search by planet or host star… (/)" value="${escapeHtml(s.filters.search)}" />
        </div>
        <div class="select-wrap">
          <select class="field field--sm" id="atlas-sort" style="min-width:190px">${selectOptions(sortOptions.map((o) => ({ value: o.value, label: o.label })), s.filters.sort)}</select>
        </div>
        <div class="select-wrap">
          <select class="field field--sm" id="atlas-class" style="min-width:140px">${selectOptions([{ value: "", label: "All types" }, ...PLANET_CLASSES.map((c) => ({ value: c, label: c }))], [...s.filters.classes][0] ?? "")}</select>
        </div>
        <div class="select-wrap">
          <select class="field field--sm" id="atlas-method" style="min-width:170px">${selectOptions([{ value: "", label: "All methods" }, ...methods.map((m) => ({ value: m, label: m }))], [...s.filters.methods][0] ?? "")}</select>
        </div>
        <label class="switch"><input type="checkbox" id="atlas-habitable" ${s.filters.habitableOnly ? "checked" : ""} /><span class="switch-track"></span><span>Habitable zone</span></label>
        <label class="switch"><input type="checkbox" id="atlas-rocky" ${s.filters.rockyOnly ? "checked" : ""} /><span class="switch-track"></span><span>Rocky (≤1.8 R⊕)</span></label>
        <label class="switch"><input type="checkbox" id="atlas-spectra" ${s.filters.spectraOnly ? "checked" : ""} /><span class="switch-track"></span><span>JWST / Spectra</span></label>
        <label class="switch"><input type="checkbox" id="atlas-solar" ${s.filters.includeSolar ? "checked" : ""} /><span class="switch-track"></span><span>Add Solar System</span></label>
        <button class="btn btn--sm" type="button" id="atlas-reset">${ICONS.reset} Reset</button>
        <div id="atlas-count" style="margin-left:auto;font-family:var(--font-mono);font-size:15.5px;color:var(--text-dim)"></div>
      </div>
      <div id="atlas-solar-notice"></div>
      <div id="atlas-grid-wrap"></div>
      <div id="atlas-more-wrap"></div>
    `;
    host.dataset.built = "1";

    host.querySelector<HTMLInputElement>("#atlas-search")?.addEventListener("input", (event) => {
      scheduleSearch((event.target as HTMLInputElement).value);
    });
    host.querySelector<HTMLSelectElement>("#atlas-sort")?.addEventListener("change", (event) => {
      s.filters.sort = (event.target as HTMLSelectElement).value;
      applyFilters();
    });
    host.querySelector<HTMLSelectElement>("#atlas-class")?.addEventListener("change", (event) => {
      const value = (event.target as HTMLSelectElement).value;
      s.filters.classes = new Set(value ? [value as PlanetClass] : []);
      applyFilters();
    });
    host.querySelector<HTMLSelectElement>("#atlas-method")?.addEventListener("change", (event) => {
      const value = (event.target as HTMLSelectElement).value;
      s.filters.methods = new Set(value ? [value] : []);
      applyFilters();
    });
    host.querySelector<HTMLInputElement>("#atlas-habitable")?.addEventListener("change", (event) => {
      s.filters.habitableOnly = (event.target as HTMLInputElement).checked;
      applyFilters();
    });
    host.querySelector<HTMLInputElement>("#atlas-rocky")?.addEventListener("change", (event) => {
      s.filters.rockyOnly = (event.target as HTMLInputElement).checked;
      applyFilters();
    });
    host.querySelector<HTMLInputElement>("#atlas-spectra")?.addEventListener("change", (event) => {
      s.filters.spectraOnly = (event.target as HTMLInputElement).checked;
      applyFilters();
    });
    host.querySelector<HTMLInputElement>("#atlas-solar")?.addEventListener("change", (event) => {
      s.filters.includeSolar = (event.target as HTMLInputElement).checked;
      s.solarOverlay = s.filters.includeSolar;
      renderAtlas();
      syncUrl();
    });
    host.querySelector<HTMLButtonElement>("#atlas-reset")?.addEventListener("click", resetAllFilters);
  }

  syncAtlasControlsUI();

  const visible = s.filtered.slice(0, s.gridVisible);
  const solarData = s.filters.includeSolar ? s.solar : [];
  const curatedFallback = !s.hasArchiveSpectra;

  const countEl = document.getElementById("atlas-count");
  if (countEl) countEl.innerHTML = `<b style="color:var(--cyan)">${int(s.filtered.length)}</b> matching · showing ${int(visible.length)}`;

  const solarNotice = document.getElementById("atlas-solar-notice");
  if (solarNotice) {
    solarNotice.innerHTML = s.filters.includeSolar
      ? notice("Solar System worlds are shown for physical comparison and excluded from exoplanet catalogue statistics.")
      : "";
  }

  const gridWrap = document.getElementById("atlas-grid-wrap");
  if (gridWrap) {
    if (s.filtered.length === 0 && solarData.length === 0) {
      gridWrap.innerHTML = emptyState("No worlds match those filters", "Try widening the distance, clearing the planet-type filter, or searching for a different star.", "Clear filters", "atlas-empty-reset");
      gridWrap.querySelector<HTMLButtonElement>("#atlas-empty-reset")?.addEventListener("click", resetAllFilters);
    } else {
      const renderCard = (d: DerivedPlanet) => planetCard(d, {
        compared: compareDrawer?.has(d.id) ?? false,
        curatedJwstFallback: curatedFallback,
        systemSize: s.byHost.get(d.planet.hostname)?.length ?? 1,
      });
      gridWrap.innerHTML = `<div class="planet-grid">${solarData.map(renderCard).join("")}${visible.map(renderCard).join("")}</div>`;
      bindCardClicks(gridWrap);
    }
  }

  const moreWrap = document.getElementById("atlas-more-wrap");
  if (moreWrap) {
    if (s.filtered.length > s.gridVisible) {
      moreWrap.innerHTML = `<div class="load-more-wrap">
        <button class="btn btn--primary" type="button" id="atlas-more">Load ${int(Math.min(60, s.filtered.length - s.gridVisible))} more of ${int(s.filtered.length - s.gridVisible)}</button>
      </div>`;
      moreWrap.querySelector<HTMLButtonElement>("#atlas-more")?.addEventListener("click", () => {
        s.gridVisible += 60;
        renderAtlas();
      });
    } else {
      moreWrap.innerHTML = "";
    }
  }
}

function syncAtlasControlsUI(): void {
  const s = state as AppState;
  const searchEl = document.getElementById("atlas-search") as HTMLInputElement | null;
  if (searchEl && document.activeElement !== searchEl && searchEl.value !== s.filters.search) {
    searchEl.value = s.filters.search;
  }
  const sortEl = document.getElementById("atlas-sort") as HTMLSelectElement | null;
  if (sortEl) sortEl.value = s.filters.sort;
  const clsEl = document.getElementById("atlas-class") as HTMLSelectElement | null;
  if (clsEl) clsEl.value = [...s.filters.classes][0] ?? "";
  const methodEl = document.getElementById("atlas-method") as HTMLSelectElement | null;
  if (methodEl) methodEl.value = [...s.filters.methods][0] ?? "";
  const habEl = document.getElementById("atlas-habitable") as HTMLInputElement | null;
  if (habEl) habEl.checked = s.filters.habitableOnly;
  const rockyEl = document.getElementById("atlas-rocky") as HTMLInputElement | null;
  if (rockyEl) rockyEl.checked = s.filters.rockyOnly;
  const specEl = document.getElementById("atlas-spectra") as HTMLInputElement | null;
  if (specEl) specEl.checked = s.filters.spectraOnly;
  const solEl = document.getElementById("atlas-solar") as HTMLInputElement | null;
  if (solEl) solEl.checked = s.filters.includeSolar;
}

function bindCardClicks(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>("[data-compare]").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      handleToggleCompare(btn.dataset.compare!);
    });
  });
  container.querySelectorAll<HTMLElement>("[data-planet]").forEach((card) => {
    card.addEventListener("click", () => openDetail(card.dataset.planet!));
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openDetail(card.dataset.planet!);
      }
    });
  });
}

// --- Analytics (with Linked Brushing, Ref Bands & Solar Overlay) ------------

const charts: ChartHandle[] = [];
let timelineHandle: { render: (p: DerivedPlanet[], year: number) => void; onYearChange: (cb: (y: number) => void) => void; destroy: () => void } | null = null;
let donutHandle: { render: (p: DerivedPlanet[]) => void; destroy: () => void } | null = null;
const axisChoice = { x: "radius", y: "mass", x2: "period", y2: "eqtemp", x3: "starTemp", y3: "luminosity" };
const scatterCharts: { mr?: ChartHandle; pt?: ChartHandle; hr?: ChartHandle } = {};
const axisSignatures: Record<string, string> = {};

function renderLab(): void {
  const s = state as AppState;
  const host = $("lab-body");
  const data = s.filtered;

  const inHz = data.filter((d) => d.hzStatus === "inside").length;
  const rockyHz = data.filter((d) => d.potentiallyHabitable).length;
  const measuredRadius = data.filter((d) => !d.radiusInferred && d.radiusEarth !== null).length;
  const measuredMass = data.filter((d) => !d.massInferred && d.massEarth !== null).length;
  const medianDistance = median(data.map((d) => d.planet.sy_dist).filter((v): v is number => typeof v === "number"));
  const hzAccuracy = data.length ? (inHz / data.length) * 100 : 0;

  const axisSelect = (selected: string) =>
    selectOptions(Object.entries(AXIS_PRESETS).map(([key, preset]) => ({ value: key, label: preset.label })), selected);

  let justBuilt = false;
  if (!host.dataset.built) {
    justBuilt = true;
    host.innerHTML = `
      <div class="section-title section-title--bar">
        <div>
          <h2>Analytics</h2>
          <p>Distributions, correlations, and selection effects — drag any chart to brush and highlight worlds in the 3D Galaxy.</p>
        </div>
        <div class="lab-toggles">
          <div class="brush-badge-host" data-brush-badge hidden></div>
          <label class="switch"><input type="checkbox" id="lab-refbands" ${s.showRefBands ? "checked" : ""} /><span class="switch-track"></span><span>Ref bands (Valley / Desert)</span></label>
          <label class="switch"><input type="checkbox" id="lab-solar" ${s.solarOverlay ? "checked" : ""} /><span class="switch-track"></span><span>Solar System overlay</span></label>
        </div>
      </div>

      <div class="kpi-grid" id="lab-kpis"></div>

      <div class="chart-grid">
        <div class="panel">
          <div class="panel-head"><h2>Discovery timeline</h2><div class="spacer"></div>
            <span class="chip chip--info" id="timeline-total">—</span>
          </div>
          <div class="panel-body"><div class="chart-host" id="chart-timeline" style="height:210px"></div>
            <p style="margin:10px 0 0;font-size:15.5px;color:var(--text-faint);line-height:1.5">Stacked by detection method. Click a bar to jump the galaxy map to that year.</p>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head"><h2>Discovery methods</h2></div>
          <div class="panel-body" style="display:flex;flex-wrap:wrap;gap:18px;align-items:center;justify-content:center">
            <div class="chart-host" id="chart-donut" style="width:210px;height:210px;flex:0 0 210px;position:relative"></div>
            <ul class="method-legend" id="donut-legend" style="flex:1 1 250px;min-width:0"></ul>
          </div>
        </div>

        <div class="panel" style="grid-column:1/-1">
          <div class="panel-head"><h2>Mass–radius diagram</h2><div class="spacer"></div>
            <div class="select-wrap"><select class="field field--sm" id="mr-x">${axisSelect(axisChoice.x)}</select></div>
            <div class="select-wrap"><select class="field field--sm" id="mr-y">${axisSelect(axisChoice.y)}</select></div>
          </div>
          <div class="panel-body">
            <div class="chart-host chart-host--tall" id="chart-mr"></div>
            <p style="margin:10px 0 0;font-size:15.5px;color:var(--text-faint);line-height:1.5">
              Dashed line: Chen &amp; Kipping (2017) forecaster relation. Faint points are inferred rather than measured.
              The gap near 1.5–2.0 R⊕ is the Fulton radius valley.
            </p>
          </div>
        </div>

        <div class="panel">
          <div class="panel-head"><h2>Orbit vs temperature</h2><div class="spacer"></div>
            <div class="select-wrap"><select class="field field--sm" id="pt-x">${axisSelect(axisChoice.x2)}</select></div>
            <div class="select-wrap"><select class="field field--sm" id="pt-y">${axisSelect(axisChoice.y2)}</select></div>
          </div>
          <div class="panel-body"><div class="chart-host" id="chart-pt"></div></div>
        </div>

        <div class="panel">
          <div class="panel-head"><h2>Host stars</h2><div class="spacer"></div>
            <div class="select-wrap"><select class="field field--sm" id="hr-x">${axisSelect(axisChoice.x3)}</select></div>
            <div class="select-wrap"><select class="field field--sm" id="hr-y">${axisSelect(axisChoice.y3)}</select></div>
          </div>
          <div class="panel-body"><div class="chart-host" id="chart-hr"></div></div>
        </div>
      </div>

      <div class="floating-tooltip" id="lab-tooltip"></div>
    `;
    host.dataset.built = "1";

    const tooltip = $("lab-tooltip");
    timelineHandle = createTimeline($("chart-timeline"), tooltip);
    timelineHandle.onYearChange((year) => {
      s.galaxyYear = year;
      galaxy?.setYear(year);
      setView("galaxy");
      startYearPlay(year);
    });
    donutHandle = createMethodDonut($("chart-donut"), $("donut-legend"), tooltip);

    host.querySelector<HTMLInputElement>("#lab-refbands")?.addEventListener("change", (event) => {
      s.showRefBands = (event.target as HTMLInputElement).checked;
      for (const chart of charts) chart.setShowRefBands?.(s.showRefBands);
      syncUrl();
    });
    host.querySelector<HTMLInputElement>("#lab-solar")?.addEventListener("change", (event) => {
      s.solarOverlay = (event.target as HTMLInputElement).checked;
      s.filters.includeSolar = s.solarOverlay;
      for (const chart of charts) chart.setSolarOverlay?.(s.solarOverlay ? s.solar : undefined);
      syncUrl();
    });

    const wireAxis = (id: string, key: "mr" | "pt" | "hr", axis: "x" | "y") => {
      $(id).addEventListener("change", (event) => {
        const value = (event.target as HTMLSelectElement).value;
        if (key === "mr") { if (axis === "x") axisChoice.x = value; else axisChoice.y = value; }
        if (key === "pt") { if (axis === "x") axisChoice.x2 = value; else axisChoice.y2 = value; }
        if (key === "hr") { if (axis === "x") axisChoice.x3 = value; else axisChoice.y3 = value; }
        redrawScatters();
      });
    };
    wireAxis("mr-x", "mr", "x"); wireAxis("mr-y", "mr", "y");
    wireAxis("pt-x", "pt", "x"); wireAxis("pt-y", "pt", "y");
    wireAxis("hr-x", "hr", "x"); wireAxis("hr-y", "hr", "y");

    rebuildAllScatters(true);
  }

  const refEl = document.getElementById("lab-refbands") as HTMLInputElement | null;
  if (refEl) refEl.checked = s.showRefBands;
  const solEl = document.getElementById("lab-solar") as HTMLInputElement | null;
  if (solEl) solEl.checked = s.solarOverlay;

  const kpiHost = $("lab-kpis");
  if (kpiHost) {
    kpiHost.innerHTML = [
      { label: "Worlds in selection", value: int(data.length), accent: "var(--cyan)", note: `of ${int(s.derived.length)} in the catalogue` },
      { label: "Inside habitable zone", value: int(inHz), accent: "var(--emerald)", note: `${hzAccuracy.toFixed(1)}% of the selection` },
      { label: "Rocky + in HZ", value: int(rockyHz), accent: "var(--amber)", note: "the shortlist for follow-up" },
      { label: "Radius measured", value: `${((measuredRadius / Math.max(data.length, 1)) * 100).toFixed(0)}%`, accent: "var(--violet)", note: `${int(measuredRadius)} worlds with transit depth` },
      { label: "Mass measured", value: `${((measuredMass / Math.max(data.length, 1)) * 100).toFixed(0)}%`, accent: "var(--rose)", note: `${int(measuredMass)} worlds with dynamical mass` },
      { label: "Median distance", value: medianDistance === null ? "—" : `${medianDistance.toFixed(0)} pc`, accent: "var(--cyan)", note: medianDistance === null ? "distance unmeasured in selection" : "half the selection is closer" },
    ].map((kpi) => `<dl class="kpi" style="--kpi-accent:${kpi.accent}"><dt>${kpi.label}</dt><dd>${kpi.value}</dd><div class="kpi-note">${kpi.note}</div></dl>`).join("");
  }

  timelineHandle?.render(s.derived, s.galaxyYear);
  const totalChip = document.getElementById("timeline-total");
  if (totalChip) totalChip.textContent = `${int(data.length)} selected`;
  donutHandle?.render(data);
  if (charts.length > 0 && !justBuilt) redrawScatters();
  updateBrushBadges();
}

function rebuildAllScatters(force = false): void {
  rebuildAxes("mr", axisChoice.x, axisChoice.y, force);
  rebuildAxes("pt", axisChoice.x2, axisChoice.y2, force);
  rebuildAxes("hr", axisChoice.x3, axisChoice.y3, force);
}

function redrawScatters(): void {
  const data = (state as AppState).filtered;
  if (scatterCharts.mr && !rebuildAxes("mr", axisChoice.x, axisChoice.y)) {
    scatterCharts.mr.render(data);
  }
  if (scatterCharts.pt && !rebuildAxes("pt", axisChoice.x2, axisChoice.y2)) {
    scatterCharts.pt.render(data);
  }
  if (scatterCharts.hr && !rebuildAxes("hr", axisChoice.x3, axisChoice.y3)) {
    scatterCharts.hr.render(data);
  }
}

/** Returns true if the chart was rebuilt (and therefore already rendered). */
function rebuildAxes(key: "mr" | "pt" | "hr", xKey: string, yKey: string, force = false): boolean {
  const s = state as AppState;
  const signature = `${xKey}|${yKey}`;
  if (!force && axisSignatures[key] === signature) return false;
  axisSignatures[key] = signature;

  const hostId = key === "mr" ? "chart-mr" : key === "pt" ? "chart-pt" : "chart-hr";
  const existing = key === "mr" ? scatterCharts.mr : key === "pt" ? scatterCharts.pt : scatterCharts.hr;
  const data = s.filtered;
  const xAxis = axisSpec(xKey, data);
  const yAxis = axisSpec(yKey, data);

  existing?.destroy();
  const index = existing ? charts.indexOf(existing) : -1;
  if (index >= 0) charts.splice(index, 1);

  const chart = createScatterChart($(hostId), {
    title: hostId,
    key: xKey, label: xAxis.label, scale: xAxis.scale, get: xAxis.get,
    xAxis, yAxis,
    colorBy: DEFAULT_COLOR_BY,
    onSelect: (p) => openDetail(p.id),
    onBrushChange: (ids) => setBrushedIds(ids),
    showRefBands: s.showRefBands,
    solarOverlay: s.solarOverlay ? s.solar : undefined,
  }, $("lab-tooltip"));
  chart.render(data);
  charts.push(chart);
  if (key === "mr") scatterCharts.mr = chart;
  if (key === "pt") scatterCharts.pt = chart;
  if (key === "hr") scatterCharts.hr = chart;
  return true;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// --- Habitable worlds (filtered strictly by Time Machine discovery year) ----

function renderWorlds(): void {
  const s = state as AppState;
  const host = $("worlds-body");
  const curatedFallback = !s.hasArchiveSpectra;
  const candidates = s.derived
    .filter((d) => d.radiusEarth !== null && d.radiusEarth <= 2.5 && d.esi !== null)
    .filter((d) => d.planet.disc_year <= s.galaxyYear)
    .sort((a, b) => b.habitability - a.habitability)
    .slice(0, 40);

  const inHz = candidates.filter((d) => d.hzStatus === "inside").length;
  const best = candidates[0];

  host.innerHTML = `
    <div class="section-title">
      <div>
        <h2>The Goldilocks List</h2>
        <p>Ranked by composite habitability index — filtered to worlds discovered by <b style="color:var(--cyan)">${s.galaxyYear}</b>.</p>
      </div>
    </div>

    <div class="kpi-grid">
      <dl class="kpi" style="--kpi-accent:var(--emerald)"><dt>Top-ranked world</dt><dd style="font-size:26.5px">${best ? escapeHtml(best.planet.pl_name) : "—"}</dd><div class="kpi-note">${best ? `${best.habitability.toFixed(1)} / 100 · ${formatLightYears(best.planet.sy_dist)} away` : "No candidates yet"}</div></dl>
      <dl class="kpi" style="--kpi-accent:var(--cyan)"><dt>Ranked candidates</dt><dd>${int(candidates.length)}</dd><div class="kpi-note">rocky (≤2.5 R⊕) with a computable ESI</div></dl>
      <dl class="kpi" style="--kpi-accent:var(--amber)"><dt>Inside the HZ</dt><dd>${int(inHz)}</dd><div class="kpi-note">of the top ${int(candidates.length)}</div></dl>
      <dl class="kpi" style="--kpi-accent:var(--violet)"><dt>Best ESI</dt><dd>${candidates.reduce((m, d) => Math.max(m, d.esi ?? 0), 0).toFixed(2)}</dd><div class="kpi-note">1.00 would be Earth</div></dl>
    </div>

    <div class="notice" style="border-color:rgba(34,211,238,.3);background:rgba(34,211,238,.07);color:#a5f3fc">
      ${ICONS.info}
      <span><b>How to read this.</b> A high score means "worth pointing a telescope at", not "has life". Equilibrium temperature ignores greenhouse warming — Venus scores as temperate on Teq alone. Values flagged <i>est</i> come from physical mass–radius or luminosity relations.</span>
    </div>

    <div class="leaderboard">${candidates.map((d, i) => leaderRow(d, i + 1, {
      compared: compareDrawer?.has(d.id) ?? false,
      curatedJwstFallback: curatedFallback,
      systemSize: s.byHost.get(d.planet.hostname)?.length ?? 1,
    })).join("") || emptyState("No rocky habitable candidates by " + s.galaxyYear, "Scrub the Time Machine forward on the Galaxy Map to see discoveries unfold.", "Jump to latest year", "worlds-reset-year")}</div>
  `;

  host.querySelector<HTMLButtonElement>("#worlds-reset-year")?.addEventListener("click", () => {
    s.galaxyYear = s.filters.yearTo;
    galaxy?.setYear(s.galaxyYear);
    renderWorlds();
    syncUrl();
  });
  bindCardClicks(host);
}

// --- Data table (Archive) ---------------------------------------------------

const TABLE_COLUMNS: { key: string; label: string; sort?: string; get: (d: DerivedPlanet) => string }[] = [
  { key: "name", label: "Planet", sort: "name_asc", get: (d) => d.planet.pl_name },
  { key: "host", label: "Host star", get: (d) => d.planet.hostname },
  { key: "class", label: "Type", get: (d) => d.cls },
  { key: "radius", label: "Radius (R⊕)", sort: "radius_asc", get: (d) => formatRadius(d.radiusEarth).value + (d.radiusInferred ? " est" : "") },
  { key: "mass", label: "Mass", sort: "mass_desc", get: (d) => { const m = formatMass(d.massEarth); return `${m.value} ${m.unit}${d.massInferred ? " est" : ""}`; } },
  { key: "period", label: "Period", sort: "period_asc", get: (d) => formatPeriod(d.planet.pl_orbper) },
  { key: "axis", label: "a (AU)", get: (d) => (d.semiMajorAxis === null ? "—" : d.semiMajorAxis < 0.01 ? d.semiMajorAxis.toExponential(2) : d.semiMajorAxis.toFixed(3)) },
  { key: "temp", label: "Teq (K)", get: (d) => formatTemp(d.equilibriumTemp).value },
  { key: "hz", label: "Zone", get: (d) => (d.hzStatus === "inside" ? "inside" : d.hzStatus === "outside-inner" ? "hot" : d.hzStatus === "outside-outer" ? "cold" : "—") },
  { key: "esi", label: "ESI", sort: "esi_desc", get: (d) => (d.esi === null ? "—" : d.esi.toFixed(3)) },
  { key: "hi", label: "HI", sort: "habitability_desc", get: (d) => d.habitability.toFixed(1) },
  { key: "dist", label: "Distance", sort: "dist_asc", get: (d) => formatLightYears(d.planet.sy_dist) },
  { key: "method", label: "Method", get: (d) => d.planet.discoverymethod },
  { key: "year", label: "Year", sort: "year_desc", get: (d) => String(d.planet.disc_year) },
];

const PAGE_SIZE = 50;

function renderDataTable(): void {
  const s = state as AppState;
  const host = $("data-body");

  if (!host.dataset.built) {
    host.innerHTML = `
      <div class="panel panel--flush">
        <div class="panel-head">
          <h2>Archive</h2>
          <div class="search-box" style="max-width:260px;min-width:160px;flex:0 1 240px">
            ${ICONS.search}
            <input class="field field--sm" id="data-search" type="search" placeholder="Filter table… (/)" value="${escapeHtml(s.filters.search)}" />
          </div>
          <div class="spacer"></div>
          <span class="chip chip--info" id="data-row-chip">—</span>
          <span class="chip" id="data-page-chip">—</span>
          <button class="btn btn--sm" type="button" id="export-csv">${ICONS.layers} Export CSV</button>
        </div>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead id="data-thead"></thead>
            <tbody id="data-tbody"></tbody>
          </table>
        </div>
        <div class="pagination" id="data-pagination"></div>
      </div>
    `;
    host.dataset.built = "1";

    host.querySelector<HTMLInputElement>("#data-search")?.addEventListener("input", (event) => {
      scheduleSearch((event.target as HTMLInputElement).value);
    });
    host.querySelector<HTMLButtonElement>("#export-csv")?.addEventListener("click", () => {
      exportCsv(sortedForTable());
    });
  }

  syncDataSearchUI();

  const sorted = sortedForTable();
  const pageCount = Math.max(1, Math.ceil(sorted.length / PAGE_SIZE));
  s.tablePage = clamp(s.tablePage, 0, pageCount - 1);
  const page = sorted.slice(s.tablePage * PAGE_SIZE, s.tablePage * PAGE_SIZE + PAGE_SIZE);

  const rowChip = document.getElementById("data-row-chip");
  if (rowChip) rowChip.textContent = `${int(sorted.length)} rows`;
  const pageChip = document.getElementById("data-page-chip");
  if (pageChip) pageChip.textContent = `page ${s.tablePage + 1} / ${int(pageCount)}`;

  const thead = $("data-thead");
  thead.innerHTML = `<tr>${TABLE_COLUMNS.map((c) => `<th data-sort="${c.sort ?? ""}" ${s.tableSort === c.sort ? 'data-sorted="1"' : ""}>${c.label}${s.tableSort === c.sort ? " ▾" : ""}</th>`).join("")}</tr>`;
  thead.querySelectorAll<HTMLTableCellElement>("th[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const sort = th.dataset.sort;
      if (!sort) return;
      s.tableSort = sort;
      s.tablePage = 0;
      renderDataTable();
    });
  });

  const tbody = $("data-tbody");
  tbody.innerHTML = page.map((d) => `<tr data-planet="${escapeHtml(d.id)}">
    ${TABLE_COLUMNS.map((c, i) => `<td${i === 0 ? ' class="name"' : ""}>${escapeHtml(c.get(d))}</td>`).join("")}
  </tr>`).join("");
  tbody.querySelectorAll<HTMLElement>("[data-planet]").forEach((row) => {
    row.addEventListener("click", () => openDetail(row.dataset.planet!));
  });

  const pag = $("data-pagination");
  pag.innerHTML = `
    <button class="btn btn--sm" type="button" id="page-first" ${s.tablePage === 0 ? "disabled" : ""}>« First</button>
    <button class="btn btn--sm" type="button" id="page-prev" ${s.tablePage === 0 ? "disabled" : ""}>‹ Prev</button>
    <span>${sorted.length ? int(s.tablePage * PAGE_SIZE + 1) : 0}–${int(Math.min((s.tablePage + 1) * PAGE_SIZE, sorted.length))}</span>
    <button class="btn btn--sm" type="button" id="page-next" ${s.tablePage >= pageCount - 1 ? "disabled" : ""}>Next ›</button>
    <button class="btn btn--sm" type="button" id="page-last" ${s.tablePage >= pageCount - 1 ? "disabled" : ""}>Last »</button>
  `;
  pag.querySelector<HTMLButtonElement>("#page-first")?.addEventListener("click", () => { s.tablePage = 0; renderDataTable(); });
  pag.querySelector<HTMLButtonElement>("#page-prev")?.addEventListener("click", () => { s.tablePage -= 1; renderDataTable(); });
  pag.querySelector<HTMLButtonElement>("#page-next")?.addEventListener("click", () => { s.tablePage += 1; renderDataTable(); });
  pag.querySelector<HTMLButtonElement>("#page-last")?.addEventListener("click", () => { s.tablePage = pageCount - 1; renderDataTable(); });
}

function syncDataSearchUI(): void {
  const s = state as AppState;
  const el = document.getElementById("data-search") as HTMLInputElement | null;
  if (el && document.activeElement !== el && el.value !== s.filters.search) {
    el.value = s.filters.search;
  }
}

function sortedForTable(): DerivedPlanet[] {
  const s = state as AppState;
  return [...s.filtered].sort((a, b) => {
    const key = sortKeyFor(s.tableSort);
    const va = key(a); const vb = key(b);
    if (typeof va === "string" || typeof vb === "string") return String(va).localeCompare(String(vb));
    return (va as number) - (vb as number);
  });
}

function exportCsv(rows: DerivedPlanet[]): void {
  const header = ["pl_name", "hostname", "discoverymethod", "disc_year", "sy_dist_pc", "light_years", "radius_earth", "radius_inferred", "mass_earth", "mass_inferred", "density_g_cm3", "surface_gravity_g", "escape_km_s", "semi_major_axis_au", "semi_major_axis_inferred", "orbital_period_days", "eq_temp_k", "insolation_s_earth", "star_teff_k", "star_spectral", "hz_inner_au", "hz_outer_au", "hz_status", "potentially_habitable", "esi", "habitability_index", "class", "pl_ntranspec", "pl_nespec"];
  const lines = rows.map((d) => [
    d.planet.pl_name, d.planet.hostname, d.planet.discoverymethod, d.planet.disc_year,
    d.planet.sy_dist ?? "", d.planet.sy_dist ? (d.planet.sy_dist * 3.261564).toFixed(3) : "",
    d.radiusEarth?.toFixed(4) ?? "", d.radiusInferred, d.massEarth?.toFixed(4) ?? "", d.massInferred,
    d.density?.toFixed(4) ?? "", d.gravity?.toFixed(4) ?? "", d.escapeVelocity?.toFixed(4) ?? "",
    d.semiMajorAxis?.toFixed(6) ?? "", d.semiMajorAxisInferred, d.planet.pl_orbper?.toFixed(6) ?? "",
    d.equilibriumTemp?.toFixed(2) ?? "", d.insolation?.toFixed(4) ?? "", d.planet.st_teff ?? "", d.star.spectralClass,
    d.star.hzInner?.toFixed(4) ?? "", d.star.hzOuter?.toFixed(4) ?? "", d.hzStatus,
    d.potentiallyHabitable, d.esi?.toFixed(4) ?? "", d.habitability.toFixed(2), d.cls,
    d.planet.pl_ntranspec ?? 0, d.planet.pl_nespec ?? 0,
  ].map((v) => {
    const text = String(v);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(","));

  const csv = [header.join(","), ...lines].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `exoexplorer-${rows.length}-worlds-${new Date().toISOString().slice(0, 10)}.csv`;
  link.click();
  URL.revokeObjectURL(url);
  toast("info", "Export ready", `${rows.length.toLocaleString("en-US")} rows written to CSV, including derived values and spectroscopy counts.`);
}

// --- Detail overlay (System View + Presets + Pills + Speed + Transit) -------

function openDetail(id: string): void {
  const s = state as AppState;
  const d = s.derivedById.get(id) ?? s.solar.find((x) => x.id === id);
  if (!d) return;

  const isSolarWorld = s.solar.some((x) => x.id === d.id);
  const systemAll = isSolarWorld
    ? s.solar
    : (s.byHost.get(d.planet.hostname) ?? [d]);
  const siblings = systemAll.filter((x) => x.id !== d.id).slice(0, 10);

  s.selected = id;
  s.focusedPlanetId = id;
  const overlay = $("detail");

  updateDetailHeader(d);
  renderDetailSidebarFor(d, siblings, systemAll.length);
  renderSystemPills(systemAll, d.id);

  if (!detailOpen) {
    mountSystemView($("detail-canvas"));
    detailOpen = true;
  }
  overlay.classList.add("open");
  overlay.setAttribute("aria-hidden", "false");

  // Wire camera preset tabs -> SystemView.setCameraPreset(...)
  const tabs = $("detail-view-tabs");
  const presets: { id: CameraPreset; label: string }[] = [
    { id: "orbit", label: "Orbit view" },
    { id: "closeup", label: "Close-up" },
    { id: "wide", label: "Wide system" },
  ];
  tabs.innerHTML = presets
    .map((p) => `<button type="button" data-preset="${p.id}" aria-pressed="${p.id === "orbit"}">${p.label}</button>`)
    .join("");
  tabs.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.preset as CameraPreset;
      applyCameraPresetUI(preset);
    });
  });

  // Sync speed slider readout
  const speedSlider = document.getElementById("detail-speed") as HTMLInputElement | null;
  const speedVal = document.getElementById("detail-speed-val");
  const currentSpeed = getSystemSpeed();
  if (speedSlider) speedSlider.value = String(currentSpeed);
  if (speedVal) speedVal.textContent = `${currentSpeed.toFixed(currentSpeed % 1 === 0 ? 0 : 1)}×`;

  window.requestAnimationFrame(() => {
    renderSystem(d, siblings, true);
    setSystemCameraPreset("orbit");
    const transitHost = document.getElementById("transit-curve-host");
    if (transitHost) startTransitCurveLoop(transitHost, d);
  });

  syncUrl();
}

function updateDetailHeader(d: DerivedPlanet): void {
  $("detail-name").textContent = d.planet.pl_name;
  $("detail-sub").textContent = `${d.cls} · ${d.planet.hostname} · ${d.planet.discoverymethod} ${d.planet.disc_year > 0 ? d.planet.disc_year : ""}`.trim();
  $("detail-blurb").textContent = detailBlurb(d);
  $("detail-close-icon").innerHTML = ICONS.back;
}

function renderDetailSidebarFor(d: DerivedPlanet, siblings: DerivedPlanet[], totalInSystem: number): void {
  const s = state as AppState;
  const side = $("detail-side");
  side.innerHTML = detailSidebarHtml(d, siblings, {
    compared: compareDrawer?.has(d.id) ?? false,
    curatedJwstFallback: !s.hasArchiveSpectra,
    totalInSystem,
  });
  side.querySelector<HTMLButtonElement>("#detail-compare-btn")?.addEventListener("click", () => {
    handleToggleCompare(d.id);
  });
  renderSizeCompare(side, d);
  wireTravel(d, side);
}

function renderSystemPills(systemAll: DerivedPlanet[], activeId: string): void {
  const host = $("detail-system-pills");
  if (systemAll.length <= 1) {
    host.hidden = true;
    host.innerHTML = "";
    return;
  }
  host.hidden = false;
  host.innerHTML = systemAll.map((p) => {
    const label = p.planet.pl_name.startsWith(p.planet.hostname + " ")
      ? p.planet.pl_name.slice(p.planet.hostname.length + 1)
      : p.planet.pl_name;
    const isActive = p.id === activeId;
    return `<button class="system-pill${isActive ? " active" : ""}" type="button" data-sys-body="${escapeHtml(p.id)}" aria-pressed="${isActive}" title="${escapeHtml(p.planet.pl_name)} · ${p.cls}">
      <i class="dot" style="background:${CLASS_COLORS[p.cls]}"></i>${escapeHtml(label)}
    </button>`;
  }).join("");

  host.querySelectorAll<HTMLButtonElement>("[data-sys-body]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextId = btn.dataset.sysBody!;
      const nextPlanet = systemAll.find((x) => x.id === nextId);
      if (!nextPlanet) return;
      (state as AppState).focusedPlanetId = nextId;
      (state as AppState).selected = nextId;
      host.querySelectorAll<HTMLButtonElement>("[data-sys-body]").forEach((b) => {
        const active = b.dataset.sysBody === nextId;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      focusSystemBody(nextPlanet);
      updateDetailHeader(nextPlanet);
      renderDetailSidebarFor(nextPlanet, systemAll.filter((x) => x.id !== nextId), systemAll.length);
      const transitHost = document.getElementById("transit-curve-host");
      if (transitHost) startTransitCurveLoop(transitHost, nextPlanet);
      syncUrl();
    });
  });
}

function applyCameraPresetUI(preset: CameraPreset): void {
  setSystemCameraPreset(preset);
  $("detail-view-tabs").querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.preset === preset));
  });
}

function detailBlurb(d: DerivedPlanet): string {
  const parts: string[] = [];
  const mass = formatMass(d.massEarth);
  const temp = formatTemp(d.equilibriumTemp);
  parts.push(`${d.cls} of ${mass.value} ${mass.unit} orbiting ${d.planet.hostname}`);
  if (d.equilibriumTemp !== null) parts.push(`equilibrium temperature ${temp.value} K`);
  if (d.planet.sy_dist && d.planet.sy_dist > 0) parts.push(`${formatLightYears(d.planet.sy_dist)} away`);
  if (d.planet.disc_year > 0) parts.push(`found by ${d.planet.discoverymethod.toLowerCase()} in ${d.planet.disc_year}`);
  let sentence = parts.join(", ") + ".";
  if (d.potentiallyHabitable) sentence += " Sits inside its star's conservative habitable zone and is small enough to be rocky.";
  else if (d.hzStatus === "inside") sentence += " Orbits inside the habitable zone but is likely too large to be a rocky world.";
  else if (d.hzStatus === "outside-inner") sentence += " Orbits too close to its star for liquid surface water.";
  else if (d.hzStatus === "outside-outer") sentence += " Orbits beyond the habitable zone, where water freezes.";
  return sentence;
}

function closeDetail(): void {
  const overlay = $("detail");
  overlay.classList.remove("open");
  overlay.setAttribute("aria-hidden", "true");
  stopTransitCurveLoop();
  destroySystemView();
  detailOpen = false;
  (state as AppState).selected = null;
  (state as AppState).focusedPlanetId = null;
  syncUrl();
}

// --- Routing ----------------------------------------------------------------

function applyHash(): void {
  const s = state as AppState;
  const snap = parseUrlState();
  if (snap.planet) {
    const exists = s.derivedById?.has(snap.planet) || s.solar?.some((x) => x.id === snap.planet);
    if (exists && s.selected !== snap.planet) openDetail(snap.planet);
    return;
  }
  if (detailOpen && snap.view) closeDetail();
  if (snap.view && s.view !== snap.view) setView(snap.view);
}

// --- Global wiring ----------------------------------------------------------

function wireGlobal(): void {
  $("detail-close").addEventListener("click", closeDetail);

  $("compare-open-btn").addEventListener("click", () => {
    compareDrawer?.toggleOpen();
    $("compare-open-btn").setAttribute("aria-expanded", String(compareDrawer?.isOpen ?? false));
  });

  $("shortcuts-btn").addEventListener("click", () => shortcutsModal?.toggle());

  const speedSlider = document.getElementById("detail-speed") as HTMLInputElement | null;
  const speedVal = document.getElementById("detail-speed-val");
  speedSlider?.addEventListener("input", () => {
    const mult = Number(speedSlider.value);
    setSystemSpeed(mult);
    if (speedVal) speedVal.textContent = `${mult.toFixed(mult % 1 === 0 ? 0 : 1)}×`;
  });

  $("detail-pause").addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const next = !isSystemPaused();
    setSystemPaused(next);
    button.setAttribute("aria-pressed", String(next));
    button.textContent = next ? "Resume orbits" : "Pause orbits";
  });

  document.addEventListener("keydown", (event) => {
    const target = document.activeElement;
    const typing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;

    if (event.key === "Escape") {
      if (shortcutsModal?.isOpen) { shortcutsModal.hide(); return; }
      if (detailOpen) { closeDetail(); return; }
      if (compareDrawer?.isOpen) {
        compareDrawer.setOpen(false);
        $("compare-open-btn").setAttribute("aria-expanded", "false");
        return;
      }
    }

    if (typing) return;

    if (event.key === "?") {
      event.preventDefault();
      shortcutsModal?.toggle();
      return;
    }

    if (event.key === "/" && !detailOpen) {
      event.preventDefault();
      const s = state as AppState;
      if (s.view === "galaxy") {
        (document.getElementById("galaxy-search") as HTMLInputElement | null)?.focus();
      } else if (s.view === "atlas") {
        (document.getElementById("atlas-search") as HTMLInputElement | null)?.focus();
      } else if (s.view === "data") {
        (document.getElementById("data-search") as HTMLInputElement | null)?.focus();
      } else {
        setView("atlas");
        window.setTimeout(() => (document.getElementById("atlas-search") as HTMLInputElement | null)?.focus(), 60);
      }
      return;
    }

    if (detailOpen) {
      if (event.key === " ") {
        event.preventDefault();
        $("detail-pause").click();
      } else if (event.key.toLowerCase() === "o") {
        applyCameraPresetUI("orbit");
      } else if (event.key.toLowerCase() === "z") {
        applyCameraPresetUI("closeup");
      } else if (event.key.toLowerCase() === "w") {
        applyCameraPresetUI("wide");
      }
      return;
    }

    if (event.key.toLowerCase() === "c") {
      compareDrawer?.toggleOpen();
      $("compare-open-btn").setAttribute("aria-expanded", String(compareDrawer?.isOpen ?? false));
      return;
    }

    if (["1", "2", "3", "4", "5"].includes(event.key)) {
      const idx = Number(event.key) - 1;
      const v = VIEWS[idx];
      if (v) setView(v.id);
    }
  });

  window.addEventListener("resize", () => galaxy?.resizeIfNeeded());
}

// --- Go ---------------------------------------------------------------------

declare global {
  interface Window {
    /** Debug surface — lets tooling (and curious visitors) inspect live state. */
    __exo?: Record<string, unknown>;
  }
}
window.__exo = {
  get galaxy() { return galaxy; },
  get state() { return state; },
  get system() { return systemDebugState(); },
  get compare() { return compareDrawer?.selectedIds ?? []; },
  version: "2.0.0",
};

document.addEventListener("DOMContentLoaded", () => {
  wireGlobal();
  void boot();
});
