/**
 * URL STATE — shareable hash/query state persisted via debounced `history.replaceState`.
 *
 * Preserves backwards compatibility with `#/galaxy`, `#/atlas`, `#/lab`,
 * `#/worlds`, `#/data`, and `#/planet/<id>`, while optionally attaching `?k=v`
 * parameters for filters, toggles, comparison picks, active tour, and 3D camera.
 */

import type { TourId } from "./tours";

export type ViewName = "galaxy" | "atlas" | "lab" | "worlds" | "data";

export interface UrlSnapshot {
  view?: ViewName;
  planet?: string | null;
  search?: string;
  cls?: string;
  method?: string;
  maxDist?: number;
  hab?: boolean;
  rocky?: boolean;
  spectra?: boolean;
  solar?: boolean;
  refBands?: boolean;
  cones?: boolean;
  ruler?: boolean;
  mw?: boolean;
  year?: number;
  color?: string;
  size?: string;
  scale?: string;
  tour?: TourId | null;
  cmp?: string[];
  cam?: [number, number, number];
  target?: [number, number, number];
}

const VALID_VIEWS = new Set<ViewName>(["galaxy", "atlas", "lab", "worlds", "data"]);
const VALID_TOURS = new Set<TourId>(["trappist", "peg51", "jwst", "closest", "kepler"]);

function parseVec3(raw: string | null): [number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(",").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

function fmtVec3(v: [number, number, number]): string {
  return v.map((n) => n.toFixed(1)).join(",");
}

export function parseUrlState(): UrlSnapshot {
  const rawHash = location.hash.replace(/^#\/?/, "");
  if (!rawHash) return {};

  const qIdx = rawHash.indexOf("?");
  const pathPart = qIdx >= 0 ? rawHash.slice(0, qIdx) : rawHash;
  const queryPart = qIdx >= 0 ? rawHash.slice(qIdx + 1) : "";

  const snap: UrlSnapshot = {};
  const [section, value] = pathPart.split("/");
  if (section === "planet" && value) {
    snap.planet = decodeURIComponent(value);
  } else if (VALID_VIEWS.has(section as ViewName)) {
    snap.view = section as ViewName;
  }

  if (!queryPart) return snap;
  const params = new URLSearchParams(queryPart);

  const search = params.get("q");
  if (search) snap.search = search;
  const cls = params.get("cls");
  if (cls) snap.cls = cls;
  const method = params.get("m");
  if (method) snap.method = method;
  const maxDist = Number(params.get("d"));
  if (params.has("d") && Number.isFinite(maxDist) && maxDist > 0) snap.maxDist = maxDist;
  if (params.get("hab") === "1") snap.hab = true;
  if (params.get("rocky") === "1") snap.rocky = true;
  if (params.get("spec") === "1") snap.spectra = true;
  if (params.get("sol") === "1") snap.solar = true;
  if (params.get("ref") === "0") snap.refBands = false;
  if (params.get("cones") === "1") snap.cones = true;
  if (params.get("ruler") === "1") snap.ruler = true;
  if (params.get("mw") === "1") snap.mw = true;
  const year = Number(params.get("y"));
  if (params.has("y") && Number.isFinite(year)) snap.year = year;
  const color = params.get("col");
  if (color) snap.color = color;
  const size = params.get("sz");
  if (size) snap.size = size;
  const scale = params.get("sc");
  if (scale) snap.scale = scale;
  const tour = params.get("tour");
  if (tour && VALID_TOURS.has(tour as TourId)) snap.tour = tour as TourId;
  const cmp = params.get("cmp");
  if (cmp) snap.cmp = cmp.split("|").map((s) => decodeURIComponent(s)).filter(Boolean).slice(0, 4);
  snap.cam = parseVec3(params.get("cam"));
  snap.target = parseVec3(params.get("tgt"));

  return snap;
}

export function serializeUrlState(snap: UrlSnapshot, defaults: { yearTo: number; maxDistance: number }): string {
  const path = snap.planet
    ? `#/planet/${encodeURIComponent(snap.planet)}`
    : `#/${snap.view ?? "galaxy"}`;

  const params = new URLSearchParams();
  if (snap.search) params.set("q", snap.search);
  if (snap.cls) params.set("cls", snap.cls);
  if (snap.method) params.set("m", snap.method);
  if (snap.maxDist !== undefined && snap.maxDist < defaults.maxDistance) params.set("d", String(Math.round(snap.maxDist)));
  if (snap.hab) params.set("hab", "1");
  if (snap.rocky) params.set("rocky", "1");
  if (snap.spectra) params.set("spec", "1");
  if (snap.solar) params.set("sol", "1");
  if (snap.refBands === false) params.set("ref", "0");
  if (snap.cones) params.set("cones", "1");
  if (snap.ruler) params.set("ruler", "1");
  if (snap.mw) params.set("mw", "1");
  if (snap.year !== undefined && snap.year < defaults.yearTo) params.set("y", String(snap.year));
  if (snap.color && snap.color !== "class") params.set("col", snap.color);
  if (snap.size && snap.size !== "radius") params.set("sz", snap.size);
  if (snap.scale && snap.scale !== "spread") params.set("sc", snap.scale);
  if (snap.tour) params.set("tour", snap.tour);
  if (snap.cmp?.length) params.set("cmp", snap.cmp.map(encodeURIComponent).join("|"));
  if (snap.cam) params.set("cam", fmtVec3(snap.cam));
  if (snap.target) params.set("tgt", fmtVec3(snap.target));

  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

let writeTimer = 0;

export function writeUrlStateDebounced(
  snap: UrlSnapshot,
  defaults: { yearTo: number; maxDistance: number },
  delayMs = 240,
): void {
  window.clearTimeout(writeTimer);
  writeTimer = window.setTimeout(() => {
    const next = serializeUrlState(snap, defaults);
    if (location.hash !== next) {
      history.replaceState(null, "", next);
    }
  }, delayMs);
}
