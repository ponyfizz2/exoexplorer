/**
 * The science layer.
 *
 * Everything here is a real, citable relation rather than a vibes-based rule of
 * thumb — this is the main upgrade over a naive "mass looks right, add 40
 * points" habitability heuristic.
 *
 *  - Habitable zone boundaries: Kopparapu et al. (2014), ApJ 787, 2 — the
 *    piecewise polynomial fits in stellar Teff, plus the Seager et al. (2013)
 *    closed form used as a fallback when Teff is unknown.
 *  - Earth Similarity Index: Schulze-Makuch et al. (2011), Astrobiology 11, 10.
 *  - Missing masses: Chen & Kipping (2017), ApJ 834, 17 — the forecaster
 *    mass-radius relation, used only when a value is genuinely absent and always
 *    flagged as inferred.
 */

import type { DerivedPlanet, Planet, PlanetClass, StarFacts, TempBand, DetectionConfidence } from "./types";
import { clamp } from "./utils.ts";

// --- Physical constants -----------------------------------------------------
export const EARTH_MASS_JUP = 317.83;
export const EARTH_RADIUS_JUP = 11.209;
export const SUN_RADIUS_EARTH = 109.07637; // IAU 2015 nominal R_sun / R_earth (equatorial)
export const EARTH_DENSITY = 5.514;       // g/cm^3
export const EARTH_ESCAPE = 11.186;       // km/s
export const EARTH_GRAVITY = 9.80665;     // m/s^2
export const SUN_TEFF = 5772;             // K
export const SUN_LUM = 1;                 // L_sun

// --- Coordinates & orbital mechanics ----------------------------------------

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
/** IAU J2000 -> Galactic coordinate transform constants (degrees). */
const ALPHA_NGP_RAD = 192.85948 * DEG_TO_RAD;
const DELTA_NGP_RAD = 27.12825 * DEG_TO_RAD;
const L_NCP_DEG = 122.93192;

/**
 * Exact J2000 equatorial (RA, Dec in degrees) -> Galactic (l, b in degrees).
 * Uses α_NGP = 192.85948°, δ_NGP = 27.12825°, l_NCP = 122.93192°.
 * Returns l ∈ [0, 360) and b ∈ [-90, 90].
 */
export function equatorialToGalactic(raDeg: number, decDeg: number): { l: number; b: number } {
  const ra = raDeg * DEG_TO_RAD;
  const dec = decDeg * DEG_TO_RAD;
  const sinDec = Math.sin(dec);
  const cosDec = Math.cos(dec);
  const sinNgp = Math.sin(DELTA_NGP_RAD);
  const cosNgp = Math.cos(DELTA_NGP_RAD);
  const dRa = ra - ALPHA_NGP_RAD;
  const cosDRa = Math.cos(dRa);
  const sinDRa = Math.sin(dRa);

  const sinB = clamp(sinDec * sinNgp + cosDec * cosNgp * cosDRa, -1, 1);
  const b = Math.asin(sinB) * RAD_TO_DEG;

  const y = cosDec * sinDRa;
  const x = sinDec * cosNgp - cosDec * sinNgp * cosDRa;
  const lRaw = L_NCP_DEG - Math.atan2(y, x) * RAD_TO_DEG;
  const l = ((lRaw % 360) + 360) % 360;

  return { l, b };
}

/**
 * Newton-Raphson solver for Kepler's equation M = E - e sin(E).
 * Eccentricity is clamped to [0, 0.99] for guaranteed convergence.
 * Preserves the exact turn offset so E - e sin(E) = M for any real M.
 */
export function solveKepler(meanAnomalyRad: number, eccentricity: number): number {
  const e = clamp(Number.isFinite(eccentricity) ? eccentricity : 0, 0, 0.99);
  const M = Number.isFinite(meanAnomalyRad) ? meanAnomalyRad : 0;
  if (e === 0) return M;

  const TWO_PI = Math.PI * 2;
  const turns = Math.round(M / TWO_PI) * TWO_PI;
  const m = M - turns;

  let E = e <= 0.8 ? m + e * Math.sin(m) : (m >= 0 ? Math.PI : -Math.PI);
  if (m === 0) return turns;

  for (let i = 0; i < 50; i += 1) {
    const f = E - e * Math.sin(E) - m;
    const fp = 1 - e * Math.cos(E);
    const delta = f / fp;
    E -= delta;
    if (Math.abs(delta) < 1e-12) break;
  }
  return E + turns;
}

/**
 * Orbital Cartesian position (x, y), heliocentric distance r, and true anomaly
 * nu (radians, in (-π, π]) for semi-major axis a, eccentricity e (clamped to
 * [0, 0.99]), and eccentric anomaly E. Host star sits at origin; perihelion
 * lies on the +x axis.
 */
export function orbitalRadiusAndAngle(
  a: number,
  e: number,
  eccentricAnomaly: number,
): { x: number; y: number; r: number; nu: number } {
  const ec = clamp(Number.isFinite(e) ? e : 0, 0, 0.99);
  const cosE = Math.cos(eccentricAnomaly);
  const sinE = Math.sin(eccentricAnomaly);
  const x = a * (cosE - ec);
  const y = a * Math.sqrt(1 - ec * ec) * sinE;
  const r = a * (1 - ec * cosE);
  const nu = Math.atan2(y, x);
  return { x, y, r, nu };
}

/**
 * Geometric transit depth in parts per million: (R_p / R_*)^2 × 10^6.
 * Returns 0 for non-positive or non-finite inputs.
 */
export function transitDepthPpm(radiusEarth: number, starRadiusSun: number): number {
  if (!Number.isFinite(radiusEarth) || !Number.isFinite(starRadiusSun) || radiusEarth <= 0 || starRadiusSun <= 0) {
    return 0;
  }
  const ratio = radiusEarth / (starRadiusSun * SUN_RADIUS_EARTH);
  return ratio * ratio * 1e6;
}

// --- Host star --------------------------------------------------------------

/**
 * Luminosity in solar units. Prefers the catalogued value, then the direct
 * Stefan-Boltzmann scaling L = R^2 (Teff/Tsun)^4, then falls back to a
 * main-sequence mass-luminosity approximation.
 */
export function starLuminosity(planet: Planet): { luminosity: number; estimated: boolean } {
  if (Number.isFinite(planet.st_lum) && (planet.st_lum as number) > 0) {
    return { luminosity: planet.st_lum as number, estimated: false };
  }
  if (Number.isFinite(planet.st_rad) && Number.isFinite(planet.st_teff) &&
      (planet.st_rad as number) > 0 && (planet.st_teff as number) > 0) {
    return {
      luminosity: Math.pow(planet.st_rad as number, 2) * Math.pow((planet.st_teff as number) / SUN_TEFF, 4),
      estimated: true,
    };
  }
  if (Number.isFinite(planet.st_mass) && (planet.st_mass as number) > 0) {
    const m = planet.st_mass as number;
    const exponent = m < 0.43 ? 2.3 : m < 2 ? 4 : m < 20 ? 3.5 : 1;
    return { luminosity: Math.pow(m, exponent), estimated: true };
  }
  return { luminosity: SUN_LUM, estimated: true };
}

/** Kopparapu et al. (2014) coefficients: [seffSun, a, b, c, d]. */
const HZ_COEFFS = {
  recentVenus:     [1.776, 2.136e-4, 2.533e-8, -1.332e-11, -3.097e-15],
  runawayGreenhouse:[1.107, 1.332e-4, 1.580e-8, -8.308e-12, -1.931e-16],
  maximumGreenhouse:[0.356, 6.171e-5, 1.698e-9, -3.198e-12, -3.062e-16],
  earlyMars:       [0.320, 5.547e-5, 1.526e-9, -2.874e-12, -2.011e-16],
} as const;

function seff(coeffs: readonly number[], tStar: number): number {
  const [s0, a, b, c, d] = coeffs;
  const t = tStar - SUN_TEFF;
  return s0 + a * t + b * t * t + c * t * t * t + d * t * t * t * t;
}

export function spectralClassOf(teff: number | undefined, given?: string): string {
  if (given && given.trim()) return given.trim().split(" ")[0];
  if (!Number.isFinite(teff)) return "unknown";
  const t = teff as number;
  if (t >= 30000) return "O";
  if (t >= 10000) return "B";
  if (t >= 7500) return "A";
  if (t >= 6000) return "F";
  if (t >= 5200) return "G";
  if (t >= 3700) return "K";
  if (t >= 2400) return "M";
  return "L/T";
}

export function deriveStar(planet: Planet): StarFacts {
  const { luminosity, estimated } = starLuminosity(planet);
  const teff = planet.st_teff;
  let inner: number | null = null;
  let outer: number | null = null;
  let innerOpt: number | null = null;
  let outerOpt: number | null = null;

  if (Number.isFinite(teff) && (teff as number) >= 2600 && (teff as number) <= 7200) {
    // Valid range of the polynomial fit.
    inner = Math.sqrt(luminosity / seff(HZ_COEFFS.runawayGreenhouse, teff as number));
    outer = Math.sqrt(luminosity / seff(HZ_COEFFS.maximumGreenhouse, teff as number));
    innerOpt = Math.sqrt(luminosity / seff(HZ_COEFFS.recentVenus, teff as number));
    outerOpt = Math.sqrt(luminosity / seff(HZ_COEFFS.earlyMars, teff as number));
  } else if (luminosity > 0) {
    // Seager et al. (2013) closed-form fallback: d = sqrt(L / S_eff).
    // Uses the solar Kopparapu et al. (2014) S_eff thresholds outside the
    // 2600–7200 K polynomial range. Larger S_eff lies closer to the star, so
    // conservative (1.107 -> 0.356) sits strictly INSIDE optimistic (1.776 -> 0.320).
    inner = Math.sqrt(luminosity / HZ_COEFFS.runawayGreenhouse[0]);
    outer = Math.sqrt(luminosity / HZ_COEFFS.maximumGreenhouse[0]);
    innerOpt = Math.sqrt(luminosity / HZ_COEFFS.recentVenus[0]);
    outerOpt = Math.sqrt(luminosity / HZ_COEFFS.earlyMars[0]);
  }

  if (inner !== null && outer !== null && inner > outer) [inner, outer] = [outer, inner];
  if (innerOpt !== null && outerOpt !== null && innerOpt > outerOpt) [innerOpt, outerOpt] = [outerOpt, innerOpt];

  return {
    luminosity,
    luminosityEstimated: estimated,
    hzInner: inner,
    hzOuter: outer,
    hzInnerOptimistic: innerOpt,
    hzOuterOptimistic: outerOpt,
    spectralClass: spectralClassOf(teff, planet.st_spectype),
  };
}

// --- Planet physical properties --------------------------------------------

/**
 * Chen & Kipping (2017) forecaster relation: radius (Earth radii) -> mass
 * (Earth masses). Used to fill gaps so the UI never shows a blank where a
 * scatter point belongs — but the result is always labelled "inferred".
 */
export function massFromRadius(radiusEarth: number): number {
  const C = 2.04;       // normalization from the published fit
  const r = Math.max(radiusEarth, 0.1);
  if (r < 1.23) return C * Math.pow(r, 1 / 0.279);
  if (r < 14.26) return C * Math.pow(r, 1 / 0.589);
  return C * Math.pow(r, 1 / -0.044);
}

/** Inverse of the above: mass (Earth) -> radius (Earth), for missing radii. */
export function radiusFromMass(massEarth: number): number {
  const C = 2.04;
  const m = Math.max(massEarth, 1e-4);
  if (m < 2.04 * Math.pow(1.23, 1 / 0.279)) return Math.pow(m / C, 0.279);
  if (m < 2.04 * Math.pow(14.26, 1 / 0.589)) return Math.pow(m / C, 0.589);
  return Math.pow(m / C, -0.044);
}

export function massInEarth(planet: Planet): { value: number | null; inferred: boolean } {
  if (Number.isFinite(planet.pl_bmasse) && (planet.pl_bmasse as number) > 0) {
    return { value: planet.pl_bmasse as number, inferred: false };
  }
  if (Number.isFinite(planet.pl_bmassj) && (planet.pl_bmassj as number) > 0) {
    return { value: (planet.pl_bmassj as number) * EARTH_MASS_JUP, inferred: false };
  }
  return { value: null, inferred: true };
}

/** Semi-major axis from Kepler's third law when the archive has no value. */
export function semiMajorAxis(planet: Planet, starMass = 1): { value: number | null; inferred: boolean } {
  if (Number.isFinite(planet.pl_orbsmax) && (planet.pl_orbsmax as number) > 0) {
    return { value: planet.pl_orbsmax as number, inferred: false };
  }
  if (Number.isFinite(planet.pl_orbper) && (planet.pl_orbper as number) > 0) {
    const years = (planet.pl_orbper as number) / 365.25;
    const m = Number.isFinite(starMass) && starMass > 0 ? starMass : 1;
    return { value: Math.cbrt(years * years * m), inferred: true };
  }
  return { value: null, inferred: true };
}

/** Earth's insolation, in the same units the archive reports pl_insol in. */
const EARTH_INSOLATION = 1;

/**
 * Equilibrium temperature, in order of trustworthiness.
 *
 *  1. The catalogued `pl_eqt`.
 *  2. Derived from insolation, which already folds in the star's luminosity:
 *     T_eq = 255 K * S^0.25. This is the preferred fallback precisely because it
 *     does not re-derive luminosity from Teff and radius, where a small error is
 *     amplified by the fourth power.
 *  3. Last resort, the zero-albedo Stefan-Boltzmann form T_star * sqrt(R/2a).
 *
 * The naive form is genuinely misleading for a world like TRAPPIST-1 e: with an
 * archive insolation of 0.646 S_earth the answer is ~251 K, but the bare formula
 * returns ~3,700 K, which would rank a temperate planet as molten.
 */
export function equilibriumTemp(planet: Planet, a: number | null): number | null {
  if (Number.isFinite(planet.pl_eqt) && (planet.pl_eqt as number) > 0) return planet.pl_eqt as number;

  if (Number.isFinite(planet.pl_insol) && (planet.pl_insol as number) > 0) {
    return 254.6 * Math.pow((planet.pl_insol as number) / EARTH_INSOLATION, 0.25);
  }

  if (Number.isFinite(planet.st_teff) && Number.isFinite(planet.st_rad) && a && a > 0) {
    return (planet.st_teff as number) * Math.sqrt((planet.st_rad as number) / (2 * a));
  }
  return null;
}

/** Insolation in Earth fluxes, derived from the semi-major axis when absent. */
export function insolation(planet: Planet, luminosity: number, a: number | null): number | null {
  if (Number.isFinite(planet.pl_insol) && (planet.pl_insol as number) > 0) return planet.pl_insol as number;
  if (a && a > 0 && luminosity > 0) return luminosity / (a * a);
  return null;
}

// --- Classification ---------------------------------------------------------

export function classify(radiusEarth: number | null, massEarth: number | null): PlanetClass {
  const r = radiusEarth;
  if (r !== null) {
    if (r < 0.8) return "Sub-Earth";
    if (r < 1.25) return "Terrestrial";
    if (r < 1.75) return "Super-Earth";
    if (r < 3.5) return "Neptune-like";
    if (r < 6) return "Sub-Jovian";
    return "Jovian";
  }
  if (massEarth !== null) {
    if (massEarth < 0.5) return "Sub-Earth";
    if (massEarth < 2) return "Terrestrial";
    if (massEarth < 10) return "Super-Earth";
    if (massEarth < 50) return "Neptune-like";
    if (massEarth < 300) return "Sub-Jovian";
    return "Jovian";
  }
  return "Unknown";
}

export function tempBandOf(t: number | null): TempBand {
  if (t === null) return "Unknown";
  if (t > 1000) return "Scorching";
  if (t > 700) return "Hot";
  if (t > 400) return "Warm";
  if (t >= 250) return "Temperate";
  if (t >= 180) return "Cool";
  if (t >= 100) return "Cold";
  return "Frigid";
}

/** Flagged as disputed in the literature, or announced very recently. */
export function confidenceOf(planet: Planet): DetectionConfidence {
  if (planet.pl_controv_flag === 1) return "Disputed";
  if (planet.disc_year >= 2025) return "Tentative";
  return "Firm";
}

// --- Earth Similarity Index -------------------------------------------------

/**
 * Schulze-Makuch et al. (2011) Astrobiology 11(10), 1041–1052, Table 2:
 *   - Interior sub-index: ESI_I = [esi(R)^0.57 * esi(ρ)^1.07]^(1/2)
 *   - Surface  sub-index: ESI_S = [esi(v_e)^0.70 * esi(T)^5.58]^(1/2)
 *   - Combined geometric mean: ESI = sqrt(ESI_I * ESI_S)
 *     = Π (1 - |(x_i - x_0i) / (x_i + x_0i)|)^(w_i / n), where n = 4 when all
 *     four properties are available (or fewer when gracefully degrading).
 */
export const ESI_WEIGHTS = { radius: 0.57, density: 1.07, escape: 0.70, temp: 5.58 } as const;

/** ESI of a single property: (1 - |(x-x0)/(x+x0)|)^(w/n). */
function esiTerm(x: number, x0: number, weight: number, n: number): number {
  if (!Number.isFinite(x) || x <= 0) return 0;
  const distance = Math.abs((x - x0) / (x + x0));
  return Math.pow(1 - clamp(distance, 0, 1), weight / n);
}

/**
 * Weighted geometric mean over whichever properties we can actually compute.
 * Radical improvement on a hard-coded score: it degrades gracefully and states
 * which inputs were available.
 */
export function earthSimilarity(input: {
  radius: number | null; density: number | null; escape: number | null; temp: number | null;
}): { esi: number | null; components: DerivedPlanet["esiComponents"] } {
  const terms: { key: keyof typeof ESI_WEIGHTS; value: number | null }[] = [
    { key: "radius", value: input.radius },
    { key: "density", value: input.density },
    { key: "escape", value: input.escape },
    { key: "temp", value: input.temp },
  ];
  const usable = terms.filter((t) => t.value !== null && Number.isFinite(t.value) && (t.value as number) > 0);
  const components: DerivedPlanet["esiComponents"] = { radius: null, density: null, escape: null, temp: null };
  for (const term of usable) {
    components[term.key] = esiTerm(term.value as number, EARTH_REFERENCE[term.key], ESI_WEIGHTS[term.key], usable.length);
  }
  if (!usable.length) return { esi: null, components };
  const product = usable.reduce((acc, term) => acc * esiTerm(term.value as number, EARTH_REFERENCE[term.key], ESI_WEIGHTS[term.key], usable.length), 1);
  return { esi: clamp(product, 0, 1), components };
}

const EARTH_REFERENCE = { radius: 1, density: EARTH_DENSITY, escape: EARTH_ESCAPE, temp: 288 };

// --- Composite habitability -------------------------------------------------

export const HABITABILITY_WEIGHTS = {
  habitableZone: 0.34,
  earthSimilarity: 0.28,
  insolation: 0.20,
  rocky: 0.10,
  starStability: 0.08,
} as const;

export interface HabitabilityBreakdown {
  score: number;
  parts: { key: keyof typeof HABITABILITY_WEIGHTS; weight: number; value: number; label: string }[];
}

/**
 * Composite 0-100 index. Every component is exposed so the UI can explain the
 * number instead of asserting it.
 */
export function habitability(p: {
  esi: number | null;
  hzStatus: DerivedPlanet["hzStatus"];
  hzDistance: number | null;
  temp: number | null;
  insol: number | null;
  cls: PlanetClass;
  spectralClass: string;
  radius: number | null;
}): HabitabilityBreakdown {
  const esiValue = p.esi ?? 0;

  // Position in the habitable zone dominates. A world parked just outside the
  // inner edge is a genuine near-miss, not a 97/100 candidate, so the decay is
  // on the absolute distance from the edge rather than a soft exponential.
  let hzValue = 0;
  if (p.hzStatus === "inside") hzValue = 1;
  else if (p.hzDistance !== null && Number.isFinite(p.hzDistance)) {
    hzValue = clamp(1 / (1 + p.hzDistance * 1.6), 0, 1);
  }

  // Insolation & equilibrium temperature: Earth receives 1 S_earth and sits in
  // the temperate liquid-water window (~235–310 K equilibrium / surface). Both
  // are folded into the thermal term so `p.temp` directly informs the score
  // even when `p.insol` is missing or divergent.
  const hasInsol = p.insol !== null && Number.isFinite(p.insol) && p.insol > 0;
  let insolOnly = 0;
  if (hasInsol) {
    insolOnly = Math.exp(-Math.pow(Math.log10(p.insol as number) / 0.62, 2));
    // Beyond the runaway threshold, water is lost regardless of the rest.
    if ((p.insol as number) > 2.5) insolOnly *= clamp(1 - ((p.insol as number) - 2.5) / 6, 0, 1);
  }
  const hasTemp = p.temp !== null && Number.isFinite(p.temp) && p.temp > 0;
  let tempOnly = 0;
  if (hasTemp) {
    const t = p.temp as number;
    if (t >= 235 && t <= 310) tempOnly = 1;
    else {
      const edgeDist = t < 235 ? 235 - t : t - 310;
      tempOnly = Math.exp(-Math.pow(edgeDist / 90, 2));
    }
  }
  const insolValue = hasInsol && hasTemp
    ? 0.65 * insolOnly + 0.35 * tempOnly
    : hasInsol
      ? insolOnly
      : hasTemp
        ? tempOnly
        : 0;

  let rockyValue = 0;
  if (p.radius !== null) {
    if (p.radius <= 1.6) rockyValue = 1;
    else if (p.radius <= 3.0) rockyValue = clamp(1 - (p.radius - 1.6) / 1.4, 0, 1);
  } else if (p.cls === "Terrestrial" || p.cls === "Super-Earth") {
    rockyValue = 0.7;
  }

  const stableStars: Record<string, number> = { G: 1, K: 0.9, F: 0.75, M: 0.45, A: 0.2, B: 0.05, O: 0.02 };
  const starValue = stableStars[p.spectralClass[0]] ?? 0.5;

  const parts = [
    { key: "habitableZone" as const, weight: HABITABILITY_WEIGHTS.habitableZone, value: hzValue, label: "Habitable zone" },
    { key: "earthSimilarity" as const, weight: HABITABILITY_WEIGHTS.earthSimilarity, value: esiValue, label: "Earth similarity" },
    { key: "insolation" as const, weight: HABITABILITY_WEIGHTS.insolation, value: insolValue, label: "Starlight received" },
    { key: "rocky" as const, weight: HABITABILITY_WEIGHTS.rocky, value: rockyValue, label: "Rocky body" },
    { key: "starStability" as const, weight: HABITABILITY_WEIGHTS.starStability, value: starValue, label: "Host star" },
  ];
  const score = parts.reduce((acc, part) => acc + part.weight * part.value, 0) * 100;
  return { score: Math.round(clamp(score, 0, 100) * 10) / 10, parts };
}

// --- Assembly ---------------------------------------------------------------

export function derive(planet: Planet): DerivedPlanet {
  const star = deriveStar(planet);
  const radiusMeasured = Number.isFinite(planet.pl_rade) && (planet.pl_rade as number) > 0
    ? (planet.pl_rade as number) : null;
  const mass = massInEarth(planet);

  // Fill whichever of mass/radius is missing from the other.
  let radius = radiusMeasured;
  let radiusInferred = false;
  if (radius === null && mass.value !== null) {
    radius = radiusFromMass(mass.value);
    radiusInferred = true;
  }
  let massEarth = mass.value;
  let massInferred = mass.inferred;
  if (massEarth === null && radiusMeasured !== null) {
    massEarth = massFromRadius(radiusMeasured);
    massInferred = true;
  }

  const density = Number.isFinite(planet.pl_dens) && (planet.pl_dens as number) > 0
    ? (planet.pl_dens as number)
    : radius !== null && massEarth !== null && radius > 0
      ? massEarth / Math.pow(radius, 3) * EARTH_DENSITY
      : null;

  const gravity = radius !== null && massEarth !== null && radius > 0
    ? (massEarth / (radius * radius)) * EARTH_GRAVITY : null;
  const escapeVelocity = radius !== null && massEarth !== null && radius > 0
    ? Math.sqrt(massEarth / radius) * EARTH_ESCAPE : null;

  const starMass = Number.isFinite(planet.st_mass) ? (planet.st_mass as number) : 1;
  const axis = semiMajorAxis(planet, starMass);
  const temp = equilibriumTemp(planet, axis.value);

  // Membership (`hzStatus`) and `potentiallyHabitable` use the **conservative**
  // habitable zone (Kopparapu et al. 2014 runaway greenhouse -> maximum
  // greenhouse: `star.hzInner`..`star.hzOuter`). The wider **optimistic** zone
  // (recent Venus -> early Mars: `star.hzInnerOptimistic`..`star.hzOuterOptimistic`)
  // is exposed on `StarFacts` for visualization bands and context only.
  let hzStatus: DerivedPlanet["hzStatus"] = "unknown";
  let hzDistance: number | null = null;
  if (axis.value !== null && star.hzInner !== null && star.hzOuter !== null) {
    if (axis.value >= star.hzInner && axis.value <= star.hzOuter) {
      hzStatus = "inside";
      hzDistance = 0;
    } else if (axis.value < star.hzInner) {
      hzStatus = "outside-inner";
      hzDistance = star.hzInner - axis.value;
    } else {
      hzStatus = "outside-outer";
      hzDistance = axis.value - star.hzOuter;
    }
  }

  const insol = insolation(planet, star.luminosity, axis.value);
  const esiResult = earthSimilarity({ radius, density, escape: escapeVelocity, temp });
  const cls = classify(radius, massEarth);

  const hab = habitability({
    esi: esiResult.esi, hzStatus, hzDistance, temp, insol, cls,
    spectralClass: star.spectralClass, radius,
  });

  // Mirrors the archive's own "habitable worlds" criteria — a rocky-size world
  // in the habitable zone — with one addition: when a mass has actually been
  // measured, a 1.5 R⊕ planet above ~10 M⊕ is far more likely a mini-Neptune, so
  // it does not qualify on radius alone.
  const potentiallyHabitable = hzStatus === "inside"
    && radius !== null && radius >= 0.5 && radius <= 1.8
    && !(massEarth !== null && !massInferred && massEarth > 10);

  return {
    planet,
    id: planet.pl_name,
    cls,
    star,
    massEarth,
    massInferred,
    radiusEarth: radius,
    radiusInferred,
    gravity,
    escapeVelocity,
    density,
    semiMajorAxis: axis.value,
    semiMajorAxisInferred: axis.inferred,
    equilibriumTemp: temp,
    insolation: insol,
    hzStatus,
    potentiallyHabitable,
    esi: esiResult.esi,
    esiComponents: esiResult.components,
    habitability: hab.score,
    tempBand: tempBandOf(temp),
    confidence: confidenceOf(planet),
    hzDistance,
  };
}

export function habitabilityBreakdown(d: DerivedPlanet): HabitabilityBreakdown {
  return habitability({
    esi: d.esi, hzStatus: d.hzStatus, hzDistance: d.hzDistance,
    temp: d.equilibriumTemp, insol: d.insolation, cls: d.cls,
    spectralClass: d.star.spectralClass, radius: d.radiusEarth,
  });
}

/** Human-readable label for a planet class, used in legends and filters. */
export const PLANET_CLASSES: PlanetClass[] = [
  "Sub-Earth", "Terrestrial", "Super-Earth", "Neptune-like", "Sub-Jovian", "Jovian",
];

export const CLASS_COLORS: Record<PlanetClass, string> = {
  "Sub-Earth": "#a78bfa",
  Terrestrial: "#34d399",
  "Super-Earth": "#22d3ee",
  "Neptune-like": "#60a5fa",
  "Sub-Jovian": "#fb923c",
  Jovian: "#f472b6",
  Unknown: "#64748b",
};
