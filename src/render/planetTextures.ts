/**
 * Procedural planet surfaces (CPU canvas fallback / 2D swatch generator).
 *
 * Every world is generated deterministically from physics rather than a
 * swapped-in JPEG: the palette comes from equilibrium temperature and class,
 * and terrain comes from seamless 3D spherical value noise + fBm evaluated on
 * the unit sphere `(nx, ny, nz)` so there are no longitude seams or pole
 * pinching artifacts.
 *
 * Note: SystemView now uses real-time WebGL GLSL shaders for zero-stall
 * rendering; this module remains a clean, bug-free generator for palettes,
 * star colours, and optional CPU surface maps.
 */

import { clamp, hashSeed } from "../lib/utils";
import type { PlanetClass } from "../lib/types";

export interface Palette {
  name: string;
  /** Deepest terrain / ocean. */
  low: [number, number, number];
  mid: [number, number, number];
  high: [number, number, number];
  /** Atmosphere rim and scattering tint. */
  atmosphere: string;
  /** Emissive glow for molten worlds. */
  emissive?: string;
  oceanLevel: number;
  cloudAmount: number;
  cloudTint: string;
}

const rgb = (c: [number, number, number]) => `rgb(${c[0]},${c[1]},${c[2]})`;

export function paletteFor(cls: PlanetClass, tempK: number | null, radiusEarth: number | null, seedText: string): Palette {
  const rand = hashSeed(seedText);
  const t = tempK ?? 288;
  const r = radiusEarth ?? 1;

  // Molten / lava world: rocky and roasting.
  if (t > 1000 && r < 3) {
    return {
      name: "Molten", low: [28, 10, 8], mid: [92, 26, 12], high: [230, 96, 24],
      atmosphere: "rgba(255,120,40,0.55)", emissive: "#ff5a12",
      oceanLevel: 0, cloudAmount: 0.1, cloudTint: "rgba(60,20,10,0.5)",
    };
  }
  // Ice world.
  if (t < 180) {
    return {
      name: "Glacial", low: [150, 178, 205], mid: [206, 224, 240], high: [255, 255, 255],
      atmosphere: "rgba(150,200,255,0.42)", oceanLevel: 0.42,
      cloudAmount: 0.45, cloudTint: "rgba(235,245,255,0.55)",
    };
  }
  // Ocean world — temperate rocky.
  if (t >= 230 && t <= 320 && r <= 1.8) {
    return {
      name: "Oceanic", low: [6, 30, 78], mid: [16, 92, 140], high: [74, 128, 66],
      atmosphere: "rgba(90,170,255,0.6)", oceanLevel: 0.56,
      cloudAmount: 0.5, cloudTint: "rgba(255,255,255,0.62)",
    };
  }
  // Rocky terrestrial / desert.
  if (r <= 2.2) {
    return {
      name: "Terrestrial", low: [58, 52, 44], mid: [126, 96, 62], high: [186, 158, 118],
      atmosphere: "rgba(120,180,255,0.45)", oceanLevel: 0.06,
      cloudAmount: 0.3, cloudTint: "rgba(255,255,255,0.5)",
    };
  }
  // Neptune-class: smooth, deep, faint banding.
  if (r <= 6) {
    const blue = rand() > 0.45;
    return {
      name: blue ? "Ice giant" : "Mini-Neptune",
      low: blue ? [10, 34, 92] : [30, 46, 96],
      mid: blue ? [30, 88, 168] : [64, 92, 160],
      high: blue ? [110, 178, 230] : [140, 168, 220],
      atmosphere: blue ? "rgba(90,170,255,0.55)" : "rgba(140,170,255,0.5)",
      oceanLevel: 0, cloudAmount: 0.34, cloudTint: "rgba(220,235,255,0.4)",
    };
  }
  // Gas giant: warm and banded.
  const hot = t > 700;
  return {
    name: hot ? "Hot Jupiter" : "Gas giant",
    low: hot ? [78, 30, 20] : [122, 82, 48],
    mid: hot ? [186, 84, 40] : [196, 152, 96],
    high: hot ? [244, 168, 96] : [238, 214, 172],
    atmosphere: hot ? "rgba(255,140,80,0.5)" : "rgba(255,210,160,0.4)",
    oceanLevel: 0, cloudAmount: 0.62, cloudTint: "rgba(255,245,225,0.45)",
  };
}

// --- Seamless 3D spherical value noise --------------------------------------

function makeNoise3(rand: () => number) {
  const size = 256;
  const table = new Float32Array(size);
  const perm = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    table[i] = rand();
    perm[i] = i;
  }
  for (let i = size - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = perm[i];
    perm[i] = perm[j];
    perm[j] = tmp;
  }
  const hash = (x: number, y: number, z: number) =>
    table[perm[(perm[(perm[x & 255] + (y & 255)) & 255] + (z & 255)) & 255]];
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

  function noise3(x: number, y: number, z: number): number {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const zi = Math.floor(z);
    const xf = smooth(x - xi);
    const yf = smooth(y - yi);
    const zf = smooth(z - zi);

    const n000 = hash(xi, yi, zi);
    const n100 = hash(xi + 1, yi, zi);
    const n010 = hash(xi, yi + 1, zi);
    const n110 = hash(xi + 1, yi + 1, zi);
    const n001 = hash(xi, yi, zi + 1);
    const n101 = hash(xi + 1, yi, zi + 1);
    const n011 = hash(xi, yi + 1, zi + 1);
    const n111 = hash(xi + 1, yi + 1, zi + 1);

    const x00 = lerp(n000, n100, xf);
    const x10 = lerp(n010, n110, xf);
    const x01 = lerp(n001, n101, xf);
    const x11 = lerp(n011, n111, xf);

    return lerp(lerp(x00, x10, yf), lerp(x01, x11, yf), zf);
  }

  return function fbm3(x: number, y: number, z: number, octaves = 5, gain = 0.5, lacunarity = 2.04): number {
    let amp = 1;
    let freq = 1;
    let sum = 0;
    let norm = 0;
    for (let o = 0; o < octaves; o += 1) {
      sum += amp * noise3(x * freq, y * freq, z * freq);
      norm += amp;
      amp *= gain;
      freq *= lacunarity;
    }
    return sum / norm;
  };
}

// --- Surface generation -----------------------------------------------------

export interface SurfaceMaps {
  /** Equirectangular base colour map (equirect: x = longitude, y = latitude). */
  surface: HTMLCanvasElement;
  /** Cloud / storm layer with alpha, rotated independently. */
  clouds: HTMLCanvasElement | null;
  /** Emissive map for molten worlds and rare temperate habitable city lights. */
  emissive: HTMLCanvasElement | null;
  palette: Palette;
}

export interface SurfaceOptions {
  potentiallyHabitable?: boolean;
  esi?: number | null;
}

const TEX_W = 512;
const TEX_H = 256;

function makeCanvas(w = TEX_W, h = TEX_H): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

export function buildSurface(
  seedText: string,
  cls: PlanetClass,
  tempK: number | null,
  radiusEarth: number | null,
  options: SurfaceOptions = {},
): SurfaceMaps {
  const palette = paletteFor(cls, tempK, radiusEarth, seedText);
  const rand = hashSeed(seedText + "|surface");
  const fbm3 = makeNoise3(rand);

  const surface = makeCanvas();
  const sctx = surface.getContext("2d")!;
  const image = sctx.createImageData(TEX_W, TEX_H);
  const data = image.data;
  const heights = new Float32Array(TEX_W * TEX_H);

  const gaseous = cls === "Jovian" || cls === "Sub-Jovian" || cls === "Neptune-like";
  // Pre-compute ALL seeded per-planet parameters outside the pixel loops!
  const bands = 5 + Math.floor(rand() * 7);
  const bandTilt = (rand() - 0.5) * 0.28;
  const turbScale = 2.6 + rand() * 2.4;
  const warpAmount = gaseous ? 0.5 + rand() * 0.45 : 0.34;
  const continentScale = 2.2 + rand() * 1.8;
  const capBase = 0.54 + rand() * 0.14;
  const stormX = 0.2 + rand() * 0.6;
  const stormY = 0.32 + rand() * 0.36;
  const stormRadius = 0.045 + rand() * 0.03;
  const stormStrength = 0.35 + rand() * 0.3;
  const seedOffsetX = rand() * 19.3;
  const seedOffsetY = rand() * 19.3;
  const seedOffsetZ = rand() * 19.3;

  for (let y = 0; y < TEX_H; y += 1) {
    const v = (y + 0.5) / TEX_H;
    const lat = (v - 0.5) * Math.PI;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    const polar = Math.abs(sinLat);

    for (let x = 0; x < TEX_W; x += 1) {
      const u = (x + 0.5) / TEX_W;
      const lon = u * Math.PI * 2;
      // Seamless 3D unit sphere coordinates (no UV seam, no pole pinching).
      const nx = cosLat * Math.cos(lon);
      const ny = sinLat;
      const nz = cosLat * Math.sin(lon);
      const sx = nx + seedOffsetX;
      const sy = ny + seedOffsetY;
      const sz = nz + seedOffsetZ;

      let h: number;
      if (gaseous) {
        const swirl = fbm3(sx * turbScale, sy * turbScale * 1.8, sz * turbScale, 5) - 0.5;
        const bandCoord = ny * bands * Math.PI + nx * bandTilt * Math.PI + swirl * warpAmount * 2.2;
        h = clamp(0.5 + Math.sin(bandCoord) * 0.34 + swirl * warpAmount * 0.65, 0, 1);

        // One deterministic anticyclonic Great Storm vortex per gas giant.
        const dx = ((u - stormX + 1.5) % 1) - 0.5;
        const dy = (v - stormY) * 1.85;
        const d = Math.sqrt(dx * dx * 1.45 + dy * dy);
        if (d < stormRadius) {
          const k = 1 - d / stormRadius;
          const vortex = k * k * stormStrength;
          h = clamp(h + vortex * Math.cos(k * 7.0), 0, 1);
        }
      } else {
        const warp = fbm3(sx * 1.3, sy * 1.3, sz * 1.3, 3) * 0.35;
        let n = fbm3(sx * continentScale + warp, sy * continentScale - warp, sz * continentScale + warp, 6);
        // Smooth polar ice caps driven by latitude + deterministic 3D noise (zero per-pixel rand!).
        const capNoise = fbm3(sx * 5.0, sy * 5.0, sz * 5.0, 3) * 0.14;
        const cap = clamp((polar - 0.72 + capNoise) / 0.24, 0, 1) * capBase;
        n = clamp(n * (1 - cap * 0.85) + cap, 0, 1);
        h = n;
      }

      const pIdx = y * TEX_W + x;
      heights[pIdx] = h;
      const idx = pIdx * 4;

      let color: [number, number, number];
      if (gaseous || palette.oceanLevel === 0) {
        color = lerp3(palette.low, palette.mid, clamp(h * 1.6, 0, 1));
        color = lerp3(color, palette.high, clamp((h - 0.58) * 2.4, 0, 1));
      } else if (h < palette.oceanLevel) {
        const depth = h / palette.oceanLevel;
        color = lerp3(palette.low, palette.mid, clamp(depth * depth, 0, 1));
      } else {
        const land = (h - palette.oceanLevel) / (1 - palette.oceanLevel);
        color = lerp3(palette.mid, palette.high, clamp(land * 1.3, 0, 1));
        if (land > 0.72) color = lerp3(color, [245, 248, 255], clamp((land - 0.72) * 3.2, 0, 1));
      }

      const grain = (fbm3(sx * 18, sy * 18, sz * 18, 2) - 0.5) * 12;
      data[idx] = clamp(color[0] + grain, 0, 255);
      data[idx + 1] = clamp(color[1] + grain, 0, 255);
      data[idx + 2] = clamp(color[2] + grain, 0, 255);
      data[idx + 3] = 255;
    }
  }
  sctx.putImageData(image, 0, 0);

  // --- Clouds (seamless 3D noise) -------------------------------------------
  let clouds: HTMLCanvasElement | null = null;
  if (palette.cloudAmount > 0.05) {
    clouds = makeCanvas();
    const cctx = clouds.getContext("2d")!;
    const cimg = cctx.createImageData(TEX_W, TEX_H);
    const cRand = hashSeed(seedText + "|clouds");
    const cfbm3 = makeNoise3(cRand);
    const [cr, cg, cb] = parseTint(palette.cloudTint);
    const cScale = 2.6 + cRand() * 2.4;
    const cOx = cRand() * 17;
    const cOy = cRand() * 17;
    const cOz = cRand() * 17;
    for (let y = 0; y < TEX_H; y += 1) {
      const v = (y + 0.5) / TEX_H;
      const lat = (v - 0.5) * Math.PI;
      const cosLat = Math.cos(lat);
      const sinLat = Math.sin(lat);
      const absLat = Math.abs(sinLat);
      for (let x = 0; x < TEX_W; x += 1) {
        const u = (x + 0.5) / TEX_W;
        const lon = u * Math.PI * 2;
        const nx = cosLat * Math.cos(lon);
        const ny = sinLat;
        const nz = cosLat * Math.sin(lon);
        let c = cfbm3((nx + cOx) * cScale, (ny + cOy) * cScale * 1.4, (nz + cOz) * cScale, 5);
        c = gaseous ? c * (1 - absLat * 0.35) : c * (0.72 + absLat * 0.42);
        const alpha = clamp((c - 0.48) * 2.6, 0, 1) * palette.cloudAmount * 255;
        const idx = (y * TEX_W + x) * 4;
        cimg.data[idx] = cr;
        cimg.data[idx + 1] = cg;
        cimg.data[idx + 2] = cb;
        cimg.data[idx + 3] = alpha;
      }
    }
    cctx.putImageData(cimg, 0, 0);
  }

  // --- Emissive (lava cracks OR rare temperate rocky city lights on land) ---
  let emissive: HTMLCanvasElement | null = null;
  const t = tempK ?? 288;
  const isTemperateRocky = (cls === "Terrestrial" || cls === "Super-Earth")
    && t >= 230 && t <= 325
    && palette.oceanLevel > 0.1
    && (options.potentiallyHabitable === true || (options.esi !== undefined && options.esi !== null && options.esi >= 0.78));

  if (palette.emissive || isTemperateRocky) {
    emissive = makeCanvas();
    const ectx = emissive.getContext("2d")!;
    const eimg = ectx.createImageData(TEX_W, TEX_H);

    if (palette.emissive) {
      const eRand = hashSeed(seedText + "|lava");
      const efbm3 = makeNoise3(eRand);
      const eOx = eRand() * 13;
      const eOy = eRand() * 13;
      const eOz = eRand() * 13;
      for (let y = 0; y < TEX_H; y += 1) {
        const v = (y + 0.5) / TEX_H;
        const lat = (v - 0.5) * Math.PI;
        const cosLat = Math.cos(lat);
        const sinLat = Math.sin(lat);
        for (let x = 0; x < TEX_W; x += 1) {
          const u = (x + 0.5) / TEX_W;
          const lon = u * Math.PI * 2;
          const nx = cosLat * Math.cos(lon) + eOx;
          const ny = sinLat + eOy;
          const nz = cosLat * Math.sin(lon) + eOz;
          const crack = 1 - Math.abs(efbm3(nx * 5.2, ny * 5.2, nz * 5.2, 4) - 0.5) * 4.2;
          const idx = (y * TEX_W + x) * 4;
          eimg.data[idx] = 255;
          eimg.data[idx + 1] = 120;
          eimg.data[idx + 2] = 20;
          eimg.data[idx + 3] = clamp(crack, 0, 1) * 255;
        }
      }
      ectx.putImageData(eimg, 0, 0);
    } else if (isTemperateRocky) {
      const lRand = hashSeed(seedText + "|lights");
      const lfbm3 = makeNoise3(lRand);
      const lOx = lRand() * 11;
      const lOy = lRand() * 11;
      const lOz = lRand() * 11;
      for (let y = 0; y < TEX_H; y += 1) {
        const v = (y + 0.5) / TEX_H;
        const lat = (v - 0.5) * Math.PI;
        const absLat = Math.abs(Math.sin(lat));
        if (absLat > 0.72) continue;
        const cosLat = Math.cos(lat);
        const sinLat = Math.sin(lat);
        for (let x = 0; x < TEX_W; x += 1) {
          const pIdx = y * TEX_W + x;
          const h = heights[pIdx];
          // Strictly mask city lights onto land (preferring coastal/lowland bands).
          if (h < palette.oceanLevel || h > palette.oceanLevel + 0.30) continue;
          const u = (x + 0.5) / TEX_W;
          const lon = u * Math.PI * 2;
          const nx = cosLat * Math.cos(lon) + lOx;
          const ny = sinLat + lOy;
          const nz = cosLat * Math.sin(lon) + lOz;
          const cluster = lfbm3(nx * 14, ny * 14, nz * 14, 3);
          const speckle = lfbm3(nx * 46, ny * 46, nz * 46, 2);
          const intensity = clamp((cluster - 0.62) * 3.8, 0, 1) * clamp((speckle - 0.58) * 3.5, 0, 1);
          if (intensity <= 0.02) continue;
          const idx = pIdx * 4;
          eimg.data[idx] = 255;
          eimg.data[idx + 1] = 205;
          eimg.data[idx + 2] = 128;
          eimg.data[idx + 3] = Math.round(intensity * 255);
        }
      }
      ectx.putImageData(eimg, 0, 0);
    }
  }

  return { surface, clouds, emissive, palette };
}

// --- Helpers ----------------------------------------------------------------

function lerp3(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function parseTint(css: string): [number, number, number] {
  const m = css.match(/rgba?\(([^)]+)\)/);
  if (!m) return [255, 255, 255];
  const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
  return [parts[0] ?? 255, parts[1] ?? 255, parts[2] ?? 255];
}

/** Star colour from effective temperature, clamped to a believable range. */
export function starColorFor(teff: number | null | undefined): string {
  if (!Number.isFinite(teff)) return "#ffd9a0";
  const t = teff as number;
  if (t < 2400) return "#ff7a4d";
  if (t < 3700) return "#ff9d5c";
  if (t < 5200) return "#ffd27a";
  if (t < 6000) return "#fff2c4";
  if (t < 7500) return "#ffffff";
  if (t < 10000) return "#dfe9ff";
  if (t < 30000) return "#c3d4ff";
  return "#a8c0ff";
}

/** CSS colour for the star's glow, matching the 3D scene. */
export function starGlowFor(teff: number | null | undefined): string {
  const base = starColorFor(teff);
  const [r, g, b] = hexToRgb(base);
  return `rgba(${r},${g},${b},0.55)`;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

export { rgb };
