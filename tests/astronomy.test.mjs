import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  EARTH_DENSITY,
  EARTH_ESCAPE,
  EARTH_RADIUS_JUP,
  ESI_WEIGHTS,
  SUN_RADIUS_EARTH,
  derive,
  deriveStar,
  earthSimilarity,
  equatorialToGalactic,
  habitability,
  massFromRadius,
  orbitalRadiusAndAngle,
  solveKepler,
  transitDepthPpm,
} from "../src/lib/astronomy.ts";
import { formatDistance } from "../src/lib/utils.ts";
import { loadFleet } from "../src/lib/client.ts";
import handler, {
  ALLOWED_COLUMNS,
  DEFAULTS,
  DROP_COLUMNS,
  MAX_CACHE_ENTRIES,
  cache,
  encodeDictionary,
} from "../api/planets.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");

function loadSnapshotRows() {
  const raw = JSON.parse(readFileSync(resolve(ROOT, "public/snapshot.json"), "utf8"));
  const dicts = raw.dictionaries ?? {};
  return raw.planets.map((row) => {
    const out = { ...row };
    for (const key of Object.keys(dicts)) {
      if (typeof out[key] === "number" && dicts[key][out[key]] !== undefined) {
        out[key] = dicts[key][out[key]];
      }
    }
    return out;
  });
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

test("equatorialToGalactic transforms NGP, Sgr A*, and Kepler Cygnus median accurately", () => {
  const ngp = equatorialToGalactic(192.85948, 27.12825);
  assert.ok(Math.abs(ngp.b - 90) < 1e-6, `Expected NGP b=90, got ${ngp.b}`);

  const sgrA = equatorialToGalactic(266.41683, -29.00781);
  const sgrALDist = Math.min(sgrA.l, 360 - sgrA.l);
  assert.ok(sgrALDist < 0.2, `Expected Sgr A* l near 0/360, got ${sgrA.l}`);
  assert.ok(Math.abs(sgrA.b) < 0.2, `Expected Sgr A* b near 0, got ${sgrA.b}`);

  const rows = loadSnapshotRows();
  const kepler = rows.filter(
    (r) => r.disc_facility === "Kepler" && Number.isFinite(r.ra) && Number.isFinite(r.dec),
  );
  assert.ok(kepler.length > 2000, `Expected >2000 Kepler planets, got ${kepler.length}`);

  const medDec = median(kepler.map((r) => r.dec));
  assert.ok(Math.abs(medDec - 44.27) < 0.1, `Expected Kepler median dec≈44.27, got ${medDec}`);

  const gal = kepler.map((r) => equatorialToGalactic(r.ra, r.dec));
  const medL = median(gal.map((g) => g.l));
  const medB = median(gal.map((g) => g.b));
  assert.ok(Math.abs(medL - 76.28) < 0.5, `Expected Kepler median l≈76.28, got ${medL}`);
  assert.ok(Math.abs(medB - 13.0) < 0.5, `Expected Kepler median b≈13.00, got ${medB}`);
});

test("Seager HZ fallback ordering places conservative strictly inside optimistic", () => {
  for (const teff of [2400, 2566, 8000, 12000]) {
    const star = deriveStar({
      pl_name: `Test-${teff}`,
      hostname: `Star-${teff}`,
      discoverymethod: "Transit",
      disc_year: 2020,
      st_teff: teff,
      st_rad: teff < 3000 ? 0.12 : 2.0,
      st_mass: teff < 3000 ? 0.09 : 2.0,
    });
    assert.ok(star.hzInnerOptimistic !== null && star.hzInner !== null);
    assert.ok(star.hzOuter !== null && star.hzOuterOptimistic !== null);
    assert.ok(
      star.hzInnerOptimistic < star.hzInner &&
      star.hzInner < star.hzOuter &&
      star.hzOuter < star.hzOuterOptimistic,
      `Teff=${teff}: expected innerOpt < inner < outer < outerOpt, got ${JSON.stringify(star)}`,
    );
  }
});

test("TRAPPIST-1 e sits inside conservative HZ with published Schulze-Makuch ESI", () => {
  const rows = loadSnapshotRows();
  const t1e = rows.find((r) => r.pl_name === "TRAPPIST-1 e");
  assert.ok(t1e, "TRAPPIST-1 e should exist in public/snapshot.json");

  const d = derive(t1e);
  assert.ok(d.star.hzInnerOptimistic < d.star.hzInner);
  assert.ok(d.star.hzOuter < d.star.hzOuterOptimistic);
  assert.equal(d.hzStatus, "inside");
  assert.equal(d.hzDistance, 0);
  assert.equal(d.potentiallyHabitable, true);

  // Independently verify combined ESI = sqrt(ESI_interior * ESI_surface)
  const term = (x, x0, w) => Math.pow(1 - Math.abs((x - x0) / (x + x0)), w / 2);
  const esiI = term(d.radiusEarth, 1, 0.57) * term(d.density, EARTH_DENSITY, 1.07);
  const esiS = term(d.escapeVelocity, EARTH_ESCAPE, 0.70) * term(d.equilibriumTemp, 288, 5.58);
  const expectedEsi = Math.sqrt(esiI * esiS);

  assert.ok(d.esi !== null);
  assert.ok(Math.abs(d.esi - expectedEsi) < 1e-12, `Expected ESI ${expectedEsi}, got ${d.esi}`);
  assert.ok(d.esi > 0.78 && d.esi < 0.90, `Unexpected TRAPPIST-1 e ESI: ${d.esi}`);
});

test("hzStatus and potentiallyHabitable align strictly with conservative HZ", () => {
  // G2V Sun-like star: conservative inner ≈ 0.95 AU, optimistic inner ≈ 0.75 AU.
  // A planet at 0.85 AU is inside optimistic HZ, OUTSIDE conservative HZ.
  const d = derive({
    pl_name: "Optimistic-Only b",
    hostname: "Sol-Twin",
    discoverymethod: "Transit",
    disc_year: 2022,
    st_teff: 5772,
    st_rad: 1,
    st_mass: 1,
    pl_orbsmax: 0.85,
    pl_rade: 1.0,
    pl_bmasse: 1.0,
  });
  assert.ok(d.star.hzInnerOptimistic < 0.85 && 0.85 < d.star.hzInner);
  assert.equal(d.hzStatus, "outside-inner");
  assert.ok(d.hzDistance > 0 && Math.abs(d.hzDistance - (d.star.hzInner - 0.85)) < 1e-12);
  assert.equal(d.potentiallyHabitable, false);
});

test("ESI_WEIGHTS match Schulze-Makuch (2011) and Earth scores 1.0", () => {
  assert.deepEqual(ESI_WEIGHTS, { radius: 0.57, density: 1.07, escape: 0.70, temp: 5.58 });
  const earth = earthSimilarity({
    radius: 1,
    density: EARTH_DENSITY,
    escape: EARTH_ESCAPE,
    temp: 288,
  });
  assert.equal(earth.esi, 1);
  assert.deepEqual(earth.components, { radius: 1, density: 1, escape: 1, temp: 1 });
});

test("habitability() actually responds to p.temp", () => {
  const base = {
    esi: 0.85,
    hzStatus: "inside",
    hzDistance: 0,
    insol: 1.0,
    cls: "Terrestrial",
    spectralClass: "G2V",
    radius: 1.0,
  };
  const temperate = habitability({ ...base, temp: 255 });
  const scorching = habitability({ ...base, temp: 750 });
  const frigid = habitability({ ...base, temp: 90 });

  assert.ok(temperate.score > scorching.score, `Expected temperate (${temperate.score}) > scorching (${scorching.score})`);
  assert.ok(temperate.score > frigid.score, `Expected temperate (${temperate.score}) > frigid (${frigid.score})`);

  const tempOnly = habitability({ ...base, insol: null, temp: 288 });
  const tempMissing = habitability({ ...base, insol: null, temp: null });
  assert.ok(tempOnly.score > tempMissing.score, "Expected temp fallback when insol is null");
});

test("solveKepler and orbitalRadiusAndAngle satisfy Kepler equation and 2nd law", () => {
  for (const e of [0, 0.0167, 0.25, 0.6, 0.85, 0.99]) {
    for (const M of [-7.5, -Math.PI, -0.3, 0, 0.05, 1.2, 2.9, Math.PI, 4.7, 13.4]) {
      const E = solveKepler(M, e);
      const residual = Math.abs(E - e * Math.sin(E) - M);
      assert.ok(residual < 1e-11, `Residual too large for e=${e}, M=${M}: ${residual}`);
    }
  }

  // Clamping out-of-range eccentricities.
  assert.equal(solveKepler(1.23, -0.5), 1.23);
  const Eclamped = solveKepler(0.5, 1.5);
  assert.ok(Math.abs(Eclamped - 0.99 * Math.sin(Eclamped) - 0.5) < 1e-11);

  // Star at origin, perihelion on +x.
  const a = 2.0;
  const e = 0.6;
  const peri = orbitalRadiusAndAngle(a, e, 0);
  assert.ok(Math.abs(peri.x - a * (1 - e)) < 1e-12);
  assert.ok(Math.abs(peri.y) < 1e-12);
  assert.ok(Math.abs(peri.r - a * (1 - e)) < 1e-12);
  assert.equal(peri.nu, 0);

  const apo = orbitalRadiusAndAngle(a, e, Math.PI);
  assert.ok(Math.abs(apo.x + a * (1 + e)) < 1e-12);
  assert.ok(Math.abs(apo.r - a * (1 + e)) < 1e-12);

  // Kepler's 2nd law: swept area in equal ΔM intervals must match near perihelion vs aphelion.
  const dt = 1e-4;
  const sweptArea = (M0) => {
    const p1 = orbitalRadiusAndAngle(a, e, solveKepler(M0, e));
    const p2 = orbitalRadiusAndAngle(a, e, solveKepler(M0 + dt, e));
    return 0.5 * Math.abs(p1.x * p2.y - p1.y * p2.x);
  };
  const areaPeri = sweptArea(0.1);
  const areaApo = sweptArea(Math.PI - 0.1);
  const areaMid = sweptArea(1.4);
  const expectedArea = 0.5 * a * a * Math.sqrt(1 - e * e) * dt;

  assert.ok(Math.abs(areaPeri - expectedArea) / expectedArea < 1e-4);
  assert.ok(Math.abs(areaApo - expectedArea) / expectedArea < 1e-4);
  assert.ok(Math.abs(areaMid - expectedArea) / expectedArea < 1e-4);
  assert.ok(Math.abs(areaPeri - areaApo) / expectedArea < 1e-4);
});

test("transitDepthPpm and massFromRadius compute physical values", () => {
  const earthPpm = transitDepthPpm(1, 1);
  const expectedEarth = Math.pow(1 / SUN_RADIUS_EARTH, 2) * 1e6;
  assert.ok(Math.abs(earthPpm - expectedEarth) < 1e-9);
  assert.ok(Math.abs(earthPpm - 84.05) < 0.1);

  const jupPpm = transitDepthPpm(EARTH_RADIUS_JUP, 1);
  assert.ok(jupPpm > 10000 && jupPpm < 11000);
  assert.equal(transitDepthPpm(0, 1), 0);
  assert.equal(transitDepthPpm(1, -1), 0);
  assert.equal(transitDepthPpm(NaN, 1), 0);

  const m1 = massFromRadius(1.0);
  const m2 = massFromRadius(2.0);
  assert.ok(Number.isFinite(m1) && m1 > 0 && m2 > m1);
});

test("formatDistance handles sub-parsec distances without 1000x unit bug", () => {
  assert.equal(formatDistance(null), "—");
  assert.equal(formatDistance(undefined), "—");
  assert.equal(formatDistance(0), "0.00 pc");
  assert.equal(formatDistance(0.05), "50 mpc");
  assert.equal(formatDistance(0.5), "500 mpc");
  assert.equal(formatDistance(0.0005), "5.0e-4 pc");
  assert.equal(formatDistance(1.3), "1.30 pc");
  assert.equal(formatDistance(12.345), "12.35 pc");
  assert.notEqual(formatDistance(0.05), "50 pc");
});

test("client loadFleet expired-cache fallback reports actual planet count", async () => {
  const origLS = globalThis.localStorage;
  const origFetch = globalThis.fetch;
  const origWindow = globalThis.window;

  const store = new Map();
  const samplePlanets = [
    { pl_name: "Alpha b", hostname: "Alpha", discoverymethod: "Transit", disc_year: 2020 },
    { pl_name: "Beta c", hostname: "Beta", discoverymethod: "Radial Velocity", disc_year: 2021 },
  ];
  store.set("exoexplorer.fleet.v2", JSON.stringify({
    savedAt: 0, // expired
    fleet: {
      planets: samplePlanets,
      meta: { source: "expired cache", count: 2, fetchedAt: "2020-01-01T00:00:00.000Z", origin: "network" },
    },
  }));

  globalThis.localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  globalThis.window = { setTimeout, clearTimeout };
  globalThis.fetch = async () => { throw new Error("offline"); };

  try {
    const result = await loadFleet();
    assert.equal(result.fleet.planets.length, 2);
    assert.equal(result.fleet.meta.count, 2);
    assert.equal(result.fleet.meta.origin, "cache");
    assert.equal(result.warnings.length, 2);
  } finally {
    globalThis.localStorage = origLS;
    globalThis.fetch = origFetch;
    globalThis.window = origWindow;
  }
});

test("api/planets.js exposes required defaults, aligned DROP_COLUMNS, and bounded LRU cache", async () => {
  const required = [
    "pl_controv_flag", "st_lum", "pl_bmassj", "pl_dens", "pl_orbincl",
    "disc_telescope", "disc_locale", "disc_instrument", "pl_ntranspec", "pl_nespec",
  ];
  for (const col of required) {
    assert.ok(DEFAULTS.includes(col), `DEFAULTS missing ${col}`);
    assert.ok(ALLOWED_COLUMNS.includes(col), `ALLOWED_COLUMNS missing ${col}`);
    assert.ok(!DROP_COLUMNS.includes(col), `DROP_COLUMNS must not include ${col}`);
  }
  assert.equal(MAX_CACHE_ENTRIES, 16);

  const encoded = encodeDictionary([
    { pl_name: "Test b", discoverymethod: "Transit", pl_controv_flag: 1, tran_flag: 1, rv_flag: 0 },
  ]);
  assert.equal(encoded.planets[0].pl_controv_flag, 1);
  assert.equal("tran_flag" in encoded.planets[0], false);
  assert.equal("rv_flag" in encoded.planets[0], false);

  // Also check build-fallback.mjs stays aligned with DEFAULTS without running network fetch.
  const fallbackSrc = readFileSync(resolve(ROOT, "scripts/build-fallback.mjs"), "utf8");
  for (const col of required) {
    assert.ok(fallbackSrc.includes(`"${col}"`), `scripts/build-fallback.mjs missing ${col}`);
  }
  assert.ok(fallbackSrc.includes("columns: COLUMNS"), "scripts/build-fallback.mjs should expose meta.columns");

  // Exercise LRU eviction and MRU promotion with mocked fetch.
  cache.clear();
  const origFetch = globalThis.fetch;
  const mockRes = () => {
    const headers = {};
    let statusCode = 200;
    let body = null;
    return {
      headers,
      setHeader(k, v) { headers[k] = v; },
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; return { statusCode, headers, body }; },
    };
  };

  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify([{ pl_name: "Mock b", discoverymethod: "Transit", disc_year: 2024, url: String(url) }]);
    },
  });

  try {
    const colSets = ALLOWED_COLUMNS.slice(0, 17).map((c) => `pl_name,${c}`);
    // Fill cache to capacity (16 distinct keys).
    for (let i = 0; i < 16; i += 1) {
      const r = await handler({ query: { cols: colSets[i] } }, mockRes());
      assert.equal(r.statusCode, 200);
      assert.equal(r.headers["X-Exo-Cache"], "MISS");
    }
    assert.equal(cache.size, 16);

    // Promote entry 0 to MRU via cache HIT.
    const hit = await handler({ query: { cols: colSets[0] } }, mockRes());
    assert.equal(hit.headers["X-Exo-Cache"], "HIT");

    // Adding a 17th key should evict entry 1 (the true LRU), keeping entry 0.
    const extra = await handler({ query: { cols: colSets[16] } }, mockRes());
    assert.equal(extra.headers["X-Exo-Cache"], "MISS");
    assert.equal(cache.size, 16);

    const key0 = ALLOWED_COLUMNS.filter((c) => colSets[0].split(",").includes(c)).join(",");
    const key1 = ALLOWED_COLUMNS.filter((c) => colSets[1].split(",").includes(c)).join(",");
    assert.equal(cache.has(key0), true, "MRU entry 0 should survive eviction");
    assert.equal(cache.has(key1), false, "LRU entry 1 should be evicted");
  } finally {
    cache.clear();
    globalThis.fetch = origFetch;
  }
});
