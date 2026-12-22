/**
 * SYSTEM VIEW — cinema-grade planetary system rendered with real-time WebGL
 * GLSL shaders and true Keplerian orbital mechanics.
 *
 * Physics & visuals:
 *   - Host star sits at the true ellipse focus (0, 0, 0) with focal offset c = a*e
 *     and semi-minor axis b = a*sqrt(1 - e^2).
 *   - Planet positions solve Kepler's Equation M = E - e sin(E) via `solveKepler`
 *     + `orbitalRadiusAndAngle` so worlds accelerate at perihelion and slow at
 *     aphelion (Kepler's 2nd law).
 *   - Every planet surface, cloud shell, atmosphere, ring system, and host star
 *     photosphere is computed in real-time GLSL using seamless 3D simplex/fBm
 *     noise (zero pole pinching, zero UV seams, zero CPU canvas generation stalls).
 *   - Strict night-side terminator lighting: lava fissures glow only on molten
 *     worlds (>1000 K); subtle city-light speckles appear only on rare temperate
 *     rocky worlds (potentiallyHabitable or ESI >= 0.78) strictly on the night
 *     hemisphere and masked onto land.
 *   - Analytical ray-plane ring shadows on gas giants and ray-sphere planet
 *     shadows cast across rings.
 *   - Zero `Math.random()`: every seed comes deterministically from `hashSeed`.
 */

import * as THREE from "three";
import type { DerivedPlanet } from "../lib/types";
import { orbitalRadiusAndAngle, solveKepler } from "../lib/astronomy";
import { paletteFor, starColorFor } from "./planetTextures";
import { type ComposerHandle } from "./composer";
import { clamp, hashSeed } from "../lib/utils";

/** Scene units per AU at the 1 AU reference point. */
const AU_UNIT = 180;

/**
 * Compressed but strictly monotonic mapping from AU to scene units, so that a
 * 0.004 AU ultra-short-period planet and a 1,000 AU imaging target can share a
 * frame without either disappearing.
 */
export function auToScene(au: number): number {
  const a = Math.max(au, 1e-4);
  return AU_UNIT * (1 + Math.log10(a * 1000) * 0.42);
}

/** Star radius in scene units: sqrt-compressed so small stars stay visible. */
export function starRadiusToScene(solarRadii: number): number {
  return 6 + Math.sqrt(Math.max(solarRadii, 0.02)) * 12;
}

export type CameraPreset = "orbit" | "closeup" | "wide";

// --- Shared GLSL 3D Simplex Noise Library (MIT — Ashima Arts) ---------------

const GLSL_NOISE = /* glsl */ `
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }

float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(
    i.z + vec4(0.0, i1.z, i2.z, 1.0))
    + i.y + vec4(0.0, i1.y, i2.y, 1.0))
    + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x; p1 *= norm.y; p2 *= norm.z; p3 *= norm.w;
  vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}

float fbm(vec3 p) {
  float sum = 0.0;
  float amp = 0.5;
  float freq = 1.0;
  for (int i = 0; i < 5; i++) {
    sum += amp * snoise(p * freq);
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

float ridged(vec3 p) {
  float sum = 0.0;
  float amp = 0.5;
  float freq = 1.0;
  for (int i = 0; i < 4; i++) {
    float n = 1.0 - abs(snoise(p * freq));
    sum += amp * n * n;
    freq *= 2.1;
    amp *= 0.5;
  }
  return sum;
}

float ringDensity(float t) {
  float b1 = 0.5 + 0.5 * sin(t * 58.0);
  float b2 = 0.5 + 0.5 * sin(t * 17.0 + 1.3);
  float b3 = 0.5 + 0.5 * sin(t * 124.0 + 0.7);
  float bands = 0.30 + 0.42 * b1 * b2 + 0.28 * b3;
  // Cassini division & subtle Encke gap.
  float cassini = 1.0 - 0.94 * smoothstep(0.58, 0.60, t) * (1.0 - smoothstep(0.65, 0.67, t));
  float encke = 1.0 - 0.78 * smoothstep(0.87, 0.88, t) * (1.0 - smoothstep(0.895, 0.905, t));
  float fade = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.90, 1.0, t));
  return clamp(bands * cassini * encke * fade, 0.0, 1.0);
}
`;

// --- Star Shaders -----------------------------------------------------------

const STAR_VERT = /* glsl */ `
varying vec3 vObjPos;
varying vec3 vWorldNormal;
varying vec3 vWorldPos;
void main() {
  vObjPos = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const STAR_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uTime;
uniform float uSeed;
varying vec3 vObjPos;
varying vec3 vWorldNormal;
varying vec3 vWorldPos;
${GLSL_NOISE}
void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  float ndv = clamp(dot(N, V), 0.0, 1.0);

  vec3 p = vObjPos * 3.8 + vec3(uSeed * 11.7);
  vec3 warp = vec3(
    fbm(p + vec3(uTime * 0.05, 0.0, -uTime * 0.04)),
    fbm(p + vec3(-uTime * 0.03, uTime * 0.05, 4.1)),
    fbm(p + vec3(2.3, -uTime * 0.04, uTime * 0.03))
  );
  float gran = fbm(p * 1.4 + warp * 0.85);
  float fine = snoise(vObjPos * 18.0 + warp * 1.6 + vec3(uTime * 0.1));
  float spots = 1.0 - smoothstep(-0.58, -0.34, fbm(vObjPos * 2.1 + vec3(uSeed * 3.3, uTime * 0.015, 0.0)));

  // Photospheric limb darkening (hot bright core, cooler amber limb).
  float limb = pow(ndv, 0.42);
  vec3 coolEdge = uColor * vec3(1.0, 0.56, 0.30);
  vec3 hotCore = mix(uColor, vec3(1.0, 0.99, 0.95), 0.52);

  float intensity = 0.88 + gran * 0.32 + fine * 0.08 - spots * 0.48;
  vec3 col = mix(coolEdge, hotCore, limb) * max(intensity, 0.25);
  col += uColor * pow(1.0 - ndv, 3.0) * 0.25;
  gl_FragColor = vec4(col, 1.0);
}
`;

const CORONA_VERT = /* glsl */ `
varying vec3 vNormal;
varying vec3 vWorldPos;
varying vec3 vObjPos;
void main() {
  vObjPos = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const CORONA_FRAG = /* glsl */ `
uniform vec3 uColor;
uniform float uTime;
uniform float uIntensity;
varying vec3 vNormal;
varying vec3 vWorldPos;
varying vec3 vObjPos;
${GLSL_NOISE}
void main() {
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 N = normalize(vNormal);
  float edge = clamp(abs(dot(N, V)), 0.0, 1.0);
  // BackSide shell: fade seamlessly to 0 at the outer sphere edge (edge=0),
  // glowing brightest hugging the star's photosphere behind the opaque disc.
  float glow = pow(edge, 3.2) * uIntensity;
  float streamer = 0.78 + 0.32 * fbm(vObjPos * 3.6 + vec3(uTime * 0.06, -uTime * 0.04, 1.2));
  gl_FragColor = vec4(uColor * (1.0 + glow * 0.6), clamp(glow * streamer, 0.0, 0.85));
}
`;

// --- Planet Surface Shaders -------------------------------------------------

const PLANET_VERT = /* glsl */ `
varying vec3 vObjPos;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
void main() {
  vObjPos = normalize(position);
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const PLANET_FRAG = /* glsl */ `
uniform vec3 uStarPos;
uniform vec3 uColorLow;
uniform vec3 uColorMid;
uniform vec3 uColorHigh;
uniform vec3 uAtmoColor;
uniform float uSeed;
uniform float uTime;
uniform float uPlanetType;     // 0=rocky/ocean, 1=gas giant, 2=ice giant, 3=molten, 4=glacial
uniform float uOceanLevel;
uniform float uCloudAmount;
uniform float uLavaStrength;
uniform float uHasCityLights;
uniform float uBands;
uniform float uBandTilt;
uniform float uContinentScale;
uniform float uStormLat;
uniform float uStormLon;
uniform float uStormStrength;
uniform float uRingEnabled;
uniform float uRingInner;
uniform float uRingOuter;
uniform vec3 uRingNormal;
uniform vec3 uPlanetPos;
uniform float uCloudDrift;

varying vec3 vObjPos;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;

${GLSL_NOISE}

void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 L = normalize(uStarPos - vWorldPos);
  vec3 V = normalize(cameraPosition - vWorldPos);
  float ndl = dot(N, L);
  float ndv = clamp(dot(N, V), 0.0, 1.0);

  vec3 sp = vObjPos + vec3(uSeed * 7.31, uSeed * 3.17, uSeed * 5.09);
  vec3 albedo = uColorMid;
  float oceanMask = 0.0;
  float landMask = 0.0;
  float h = 0.5;
  float rough = 0.85;
  vec3 lavaGlow = vec3(0.0);

  if (uPlanetType > 0.5 && uPlanetType < 2.5) {
    // Gas giant (1) or Ice giant (2): zonal bands warped by 3D turbulence + storm vortex.
    float tShift = uTime * 0.025;
    float lat = vObjPos.y;
    float lon = atan(vObjPos.z, vObjPos.x);
    vec3 turbP = vec3(sp.x * 2.2 + tShift, sp.y * 4.5, sp.z * 2.2 - tShift);
    float swirl = fbm(turbP);
    float warp = fbm(turbP * 2.1 + vec3(swirl * 1.4, -swirl * 0.8, 0.5));
    float bandCoord = lat * uBands + vObjPos.x * uBandTilt + swirl * (uPlanetType < 1.5 ? 1.55 : 0.72) + warp * 0.4;
    float band = 0.5 + 0.5 * sin(bandCoord * 3.14159);
    h = clamp(band * 0.72 + (warp * 0.5 + 0.5) * 0.28, 0.0, 1.0);

    // Great anticyclonic storm on gas giants.
    if (uPlanetType < 1.5 && uStormStrength > 0.05) {
      float dLon = atan(sin(lon - uStormLon), cos(lon - uStormLon));
      float dLat = (lat - uStormLat) * 2.15;
      float sd = sqrt(dLon * dLon * 0.55 + dLat * dLat);
      if (sd < 0.24) {
        float k = 1.0 - sd / 0.24;
        float eye = sin(k * 9.0 + warp * 3.0) * 0.5 + 0.5;
        h = mix(h, clamp(0.18 + eye * 0.78, 0.0, 1.0), k * k * uStormStrength);
      }
    }

    albedo = mix(uColorLow, uColorMid, smoothstep(0.08, 0.56, h));
    albedo = mix(albedo, uColorHigh, smoothstep(0.55, 0.94, h));
    rough = 0.95;
  } else if (uPlanetType > 2.5 && uPlanetType < 3.5) {
    // Molten / lava world: dark basaltic plates + incandescent tectonic fissures.
    vec3 p = sp * uContinentScale;
    float crust = fbm(p);
    float ridge = ridged(p * 1.85 + vec3(crust * 0.4));
    h = clamp(crust * 0.55 + 0.5, 0.0, 1.0);
    float crack = smoothstep(0.60, 0.88, ridge);
    float pulse = 0.88 + 0.12 * sin(uTime * 1.6 + crust * 9.0);
    albedo = mix(vec3(0.06, 0.03, 0.025), vec3(0.24, 0.10, 0.07), smoothstep(0.2, 0.8, h));
    lavaGlow = mix(vec3(0.95, 0.18, 0.02), vec3(1.0, 0.76, 0.22), smoothstep(0.68, 0.96, ridge)) * crack * pulse * uLavaStrength;
    rough = 0.92;
  } else if (uPlanetType > 3.5) {
    // Glacial / ice world: fractured pale sheets & subsurface cyan ridges.
    vec3 p = sp * (uContinentScale * 1.2);
    float base = fbm(p) * 0.5 + 0.5;
    float cracks = ridged(p * 2.5);
    h = clamp(base, 0.0, 1.0);
    albedo = mix(uColorLow, uColorMid, smoothstep(0.2, 0.7, h));
    albedo = mix(albedo, uColorHigh, smoothstep(0.65, 0.92, cracks));
    oceanMask = smoothstep(0.45, 0.75, cracks) * 0.45;
    rough = 0.38;
  } else {
    // Terrestrial / Ocean / Super-Earth: seamless 3D continents + bathymetry + polar caps.
    vec3 p = sp * uContinentScale;
    vec3 warp = vec3(fbm(p * 0.75), fbm(p * 0.75 + 4.2), fbm(p * 0.75 - 2.7)) * 0.42;
    float elev = fbm(p + warp) * 0.5 + 0.5;
    float detail = fbm(p * 3.8) * 0.08;
    h = clamp(elev + detail, 0.0, 1.0);

    float absLat = abs(vObjPos.y);
    float iceNoise = fbm(sp * 5.2) * 0.12;
    float polarCap = smoothstep(0.68 - iceNoise, 0.86 - iceNoise * 0.4, absLat);

    if (uOceanLevel > 0.08 && h < uOceanLevel) {
      oceanMask = 1.0;
      float depth = clamp(h / max(uOceanLevel, 0.01), 0.0, 1.0);
      albedo = mix(uColorLow, uColorMid, depth * depth);
      rough = 0.22;
    } else {
      landMask = 1.0;
      float land = clamp((h - uOceanLevel) / max(1.0 - uOceanLevel, 0.01), 0.0, 1.0);
      vec3 shore = mix(uColorMid, uColorHigh, smoothstep(0.0, 0.55, land));
      // Subtle latitude biome shift (drier ochre at mid-latitudes on habitable worlds).
      vec3 arid = shore * vec3(1.18, 1.02, 0.74);
      shore = mix(shore, arid, smoothstep(0.18, 0.42, absLat) * (1.0 - smoothstep(0.48, 0.72, absLat)) * 0.35);
      // High mountain snow line.
      albedo = mix(shore, vec3(0.92, 0.94, 0.97), smoothstep(0.72, 0.94, land));
      rough = 0.82;
    }
    albedo = mix(albedo, vec3(0.90, 0.95, 1.0), polarCap * 0.92);
    if (polarCap > 0.5) {
      landMask *= (1.0 - polarCap);
      oceanMask *= (1.0 - polarCap);
    }
  }

  // Subtle cloud shadow modulation directly on the surface for cloudy worlds.
  float cloudShadow = 1.0;
  if (uCloudAmount > 0.1 && uPlanetType < 0.5) {
    vec3 cp = (vObjPos + vec3(uSeed * 3.1 + uCloudDrift, 0.0, uSeed * 5.7)) * 3.1;
    float cVal = fbm(cp + L * 0.04) * 0.5 + 0.5;
    float cCov = smoothstep(0.50, 0.78, cVal) * uCloudAmount;
    cloudShadow = 1.0 - cCov * 0.36;
  }

  // Analytical ray-plane ring shadow on gas giants.
  float ringShadow = 1.0;
  if (uRingEnabled > 0.5) {
    vec3 rN = normalize(uRingNormal);
    float denom = dot(L, rN);
    if (abs(denom) > 0.001) {
      float tHit = dot(uPlanetPos - vWorldPos, rN) / denom;
      if (tHit > 0.0) {
        vec3 hit = (vWorldPos + L * tHit) - uPlanetPos;
        float r = length(hit);
        if (r >= uRingInner && r <= uRingOuter) {
          float rt = (r - uRingInner) / max(uRingOuter - uRingInner, 0.001);
          ringShadow = 1.0 - ringDensity(rt) * 0.84;
        }
      }
    }
  }

  // Strict physically-inspired terminator lighting (zero flat emissive wash!).
  float day = smoothstep(-0.07, 0.22, ndl);
  float diff = max(ndl, 0.0) * day * ringShadow * cloudShadow;
  // Tiny ambient space fill so the dark limb remains subtly legible against black space.
  vec3 lit = albedo * (diff * 1.18 + 0.018);

  // Specular sun-glint on liquid oceans and ice sheets.
  if (oceanMask > 0.01 && diff > 0.01) {
    vec3 H = normalize(L + V);
    float specPower = mix(24.0, 64.0, 1.0 - rough);
    float spec = pow(max(dot(N, H), 0.0), specPower) * oceanMask * diff * 0.65;
    lit += vec3(1.0, 0.96, 0.88) * spec;
  }

  // Rayleigh/Mie twilight terminator band & limb scatter.
  float termArg = ndl * 5.8;
  float terminator = exp(-(termArg * termArg));
  float fresnel = pow(1.0 - ndv, 3.4);
  vec3 sunsetTint = mix(uAtmoColor, vec3(1.0, 0.45, 0.22), 0.45);
  lit += sunsetTint * terminator * fresnel * 0.55;
  lit += uAtmoColor * fresnel * (0.04 + 0.48 * smoothstep(-0.2, 0.35, ndl));

  // Night-side lava fissures: blaze fiercely in darkness, softly visible on day crust.
  if (uLavaStrength > 0.01) {
    float nightBoost = mix(1.25, 0.42, day);
    lit += lavaGlow * nightBoost;
  }

  // Night-side city lights: STRICTLY gated to rare temperate rocky worlds, land only, night only!
  if (uHasCityLights > 0.5) {
    float nightMask = 1.0 - smoothstep(-0.18, 0.04, ndl);
    float latOk = 1.0 - smoothstep(0.55, 0.74, abs(vObjPos.y));
    float coastalBand = smoothstep(uOceanLevel, uOceanLevel + 0.03, h) * (1.0 - smoothstep(uOceanLevel + 0.16, uOceanLevel + 0.32, h));
    float cluster = fbm(sp * 11.5) * 0.5 + 0.5;
    float spark = snoise(sp * 58.0) * 0.5 + 0.5;
    float cities = smoothstep(0.56, 0.78, cluster) * smoothstep(0.68, 0.90, spark);
    lit += vec3(1.0, 0.78, 0.44) * cities * landMask * coastalBand * latOk * nightMask * 0.95;
  }

  gl_FragColor = vec4(lit, 1.0);
}
`;

// --- Cloud Shell Shader -----------------------------------------------------

const CLOUD_FRAG = /* glsl */ `
uniform vec3 uStarPos;
uniform vec3 uTint;
uniform float uSeed;
uniform float uCloudAmount;
uniform float uDrift;
varying vec3 vObjPos;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
${GLSL_NOISE}
void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 L = normalize(uStarPos - vWorldPos);
  float ndl = dot(N, L);

  vec3 p = (vObjPos + vec3(uSeed * 3.1 + uDrift, 0.0, uSeed * 5.7)) * 3.1;
  vec3 warp = vec3(fbm(p * 0.9), fbm(p * 0.9 + 2.4), fbm(p * 0.9 - 1.9)) * 0.38;
  float n = fbm(p + warp) * 0.5 + 0.5;
  float alpha = smoothstep(0.49, 0.79, n) * uCloudAmount;
  if (alpha < 0.02) discard;

  float day = smoothstep(-0.08, 0.25, ndl);
  float twiArg = ndl * 6.0;
  float twilight = exp(-(twiArg * twiArg));
  vec3 col = uTint * (day * 1.12 + 0.025) + vec3(1.0, 0.46, 0.22) * twilight * 0.24;
  gl_FragColor = vec4(col, alpha * 0.78);
}
`;

// --- Atmosphere Limb Shell Shader -------------------------------------------

const ATMO_FRAG = /* glsl */ `
uniform vec3 uStarPos;
uniform vec3 uColor;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
void main() {
  vec3 N = normalize(vWorldNormal);
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uStarPos - vWorldPos);
  float ndl = dot(N, L);
  // BackSide shell: dot(-N, V) is 0 at the outer boundary and rises inward toward
  // the planet limb, so pow() feathers smoothly to 0 alpha with no hard outer ring.
  float rim = clamp(dot(-N, V), 0.0, 1.0);
  float glow = pow(rim, 3.2);
  float sunMask = 0.14 + 0.86 * smoothstep(-0.28, 0.36, ndl);
  gl_FragColor = vec4(uColor * (1.0 + glow * 0.45), glow * sunMask * 0.85);
}
`;

// --- Planetary Ring Shader (with planet shadow!) ----------------------------

const RING_VERT = /* glsl */ `
varying vec3 vLocalPos;
varying vec3 vWorldPos;
void main() {
  vLocalPos = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const RING_FRAG = /* glsl */ `
uniform vec3 uStarPos;
uniform vec3 uPlanetPos;
uniform float uPlanetRadius;
uniform float uInner;
uniform float uOuter;
uniform vec3 uColorA;
uniform vec3 uColorB;
varying vec3 vLocalPos;
varying vec3 vWorldPos;
${GLSL_NOISE}
void main() {
  float r = length(vLocalPos.xy);
  float t = (r - uInner) / max(uOuter - uInner, 0.001);
  if (t < 0.0 || t > 1.0) discard;

  float density = ringDensity(t);
  if (density < 0.02) discard;

  // Ray-sphere intersection from ring point toward star against the host planet.
  vec3 L = normalize(uStarPos - vWorldPos);
  vec3 oc = vWorldPos - uPlanetPos;
  float b = dot(oc, L);
  float c = dot(oc, oc) - uPlanetRadius * uPlanetRadius;
  float disc = b * b - c;
  float shadow = 1.0;
  if (b < 0.0 && disc > 0.0) {
    float penumbra = smoothstep(0.0, uPlanetRadius * 0.16, sqrt(disc));
    shadow = mix(1.0, 0.06, penumbra);
  }

  vec3 col = mix(uColorA, uColorB, 0.5 + 0.5 * sin(t * 26.0 + 0.4));
  gl_FragColor = vec4(col * shadow, density * 0.78);
}
`;

interface OrbitEntry {
  derived: DerivedPlanet;
  mesh: THREE.Group;
  pivot: THREE.Group;
  orbitLine: THREE.Line;
  orbitMat: THREE.LineBasicMaterial;
  radiusScene: number;
  planetRadius: number;
  eccentricity: number;
  inclinationRad: number;
  meanAnomaly0: number;
  meanMotion: number;
  spinSpeed: number;
  cloudMat: THREE.ShaderMaterial | null;
  surfaceMat: THREE.ShaderMaterial;
  ringMesh: THREE.Mesh | null;
  ringMat: THREE.ShaderMaterial | null;
}

interface CameraAnim {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startTime: number;
  duration: number;
}

export class SystemView {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls?: import("three/examples/jsm/controls/OrbitControls.js").OrbitControls;
  private post: ComposerHandle | null = null;
  private raf = 0;
  private disposed = false;
  private paused = false;
  private resizeObserver: ResizeObserver;
  private root = new THREE.Group();
  private orbits: OrbitEntry[] = [];
  private hzMeshes: { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; baseOpacity: number }[] = [];
  private starUniforms: { uTime: { value: number } }[] = [];
  private disposables: { geometry: THREE.BufferGeometry; material: THREE.Material }[] = [];

  private timeScale = 1;
  private speedMultiplier = 1;
  private speedOverridden = false;
  private elapsedTime = 0;
  private lastFrameTime = 0;
  private reduced: boolean;

  private focusedId: string | null = null;
  private preset: CameraPreset = "orbit";
  private cameraAnim: CameraAnim | null = null;
  private followOffset: THREE.Vector3 | null = null;
  private userDragging = false;
  private starPos = new THREE.Vector3(0, 0, 0);
  private tmpVec = new THREE.Vector3();
  private tmpVec2 = new THREE.Vector3();
  private tmpNormal = new THREE.Vector3();
  private tmpQuat = new THREE.Quaternion();

  constructor(container: HTMLElement) {
    this.container = container;
    this.reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(container.clientWidth || 1, container.clientHeight || 1);
    this.renderer.toneMapping = THREE.NoToneMapping;
    container.appendChild(this.renderer.domElement);

    this.scene.add(this.root);

    this.camera = new THREE.PerspectiveCamera(48, (container.clientWidth || 1) / (container.clientHeight || 1), 0.1, 250000);
    this.camera.position.set(0, 160, 420);

    void import("three/examples/jsm/controls/OrbitControls.js").then(({ OrbitControls }) => {
      if (this.disposed) return;
      this.controls = new OrbitControls(this.camera, this.renderer.domElement);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.06;
      this.controls.minDistance = 4;
      this.controls.maxDistance = 80000;
      this.controls.autoRotate = false;
      this.controls.addEventListener("start", () => {
        this.userDragging = true;
        this.cameraAnim = null;
      });
      this.controls.addEventListener("end", () => {
        this.userDragging = false;
        if (this.preset === "closeup") {
          const entry = this.getFocusedEntry();
          if (entry) {
            entry.mesh.getWorldPosition(this.tmpVec);
            this.followOffset = this.camera.position.clone().sub(this.tmpVec);
          }
        }
      });
      if (this.orbits.length) {
        this.applyCameraPreset(this.preset, true);
      }
    });

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);
    window.addEventListener("resize", this.handleResize);

    this.animate = this.animate.bind(this);
    this.raf = requestAnimationFrame(this.animate);
  }

  /** Read-only introspection hook, used by the browser test suite. */
  debugState(): unknown {
    const focused = this.getFocusedEntry();
    return {
      camera: this.camera.position.toArray().map((v) => +v.toFixed(2)),
      near: this.camera.near,
      far: this.camera.far,
      fov: this.camera.fov,
      preset: this.preset,
      focusedId: this.focusedId,
      focusPhase: +this.getFocusPhase().toFixed(4),
      speedMultiplier: this.speedMultiplier,
      orbitCount: this.orbits.length,
      orbits: this.orbits.map((o) => ({
        id: o.derived.id,
        radiusScene: Math.round(o.radiusScene),
        eccentricity: +o.eccentricity.toFixed(3),
        pos: o.mesh.position.toArray().map((v) => Math.round(v)),
        visible: o.mesh.visible,
        hasRing: !!o.ringMesh,
        childCount: o.mesh.children.length,
      })),
      focused: focused ? focused.derived.id : null,
      rootChildren: this.root.children.map((c) => c.name || c.type),
    };
  }

  /** Renders `focus` as the centrepiece; `siblings` are the other planets of the same host. */
  setSystem(focus: DerivedPlanet, siblings: DerivedPlanet[] = []): void {
    this.clearScene();
    this.focusedId = focus.id;
    this.preset = "orbit";
    this.elapsedTime = 0;

    const star = focus.star;
    const starRadii = focus.planet.st_rad && focus.planet.st_rad > 0 ? focus.planet.st_rad : 1;
    const starRadius = starRadiusToScene(starRadii);
    const starColorHex = starColorFor(focus.planet.st_teff);
    const starColor = new THREE.Color(starColorHex);
    const starRand = hashSeed(focus.planet.hostname || focus.id);
    const starSeed = starRand() * 100;

    // --- Animated Host Star Photosphere + Corona ----------------------------
    const starGroup = new THREE.Group();
    starGroup.name = "star";

    const starMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: starColor.clone() },
        uTime: { value: 0 },
        uSeed: { value: starSeed },
      },
      vertexShader: STAR_VERT,
      fragmentShader: STAR_FRAG,
    });
    const starGeo = new THREE.SphereGeometry(starRadius, 64, 64);
    const starMesh = new THREE.Mesh(starGeo, starMat);
    starGroup.add(starMesh);
    this.starUniforms.push({ uTime: starMat.uniforms.uTime });
    this.disposables.push({ geometry: starGeo, material: starMat });

    for (const [scale, intensity] of [[1.18, 0.58], [1.46, 0.24]] as const) {
      const cGeo = new THREE.SphereGeometry(starRadius * scale, 48, 48);
      const cMat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: starColor.clone() },
          uTime: { value: 0 },
          uIntensity: { value: intensity },
        },
        vertexShader: CORONA_VERT,
        fragmentShader: CORONA_FRAG,
        transparent: true,
        blending: THREE.AdditiveBlending,
        side: THREE.BackSide,
        depthWrite: false,
      });
      starGroup.add(new THREE.Mesh(cGeo, cMat));
      this.starUniforms.push({ uTime: cMat.uniforms.uTime });
      this.disposables.push({ geometry: cGeo, material: cMat });
    }
    this.root.add(starGroup);

    // --- Habitable zone (Kopparapu conservative + optimistic) ---------------
    if (star.hzInner !== null && star.hzOuter !== null) {
      const inner = auToScene(star.hzInner);
      const outer = auToScene(star.hzOuter);
      const hzGeo = new THREE.RingGeometry(inner, outer, 160, 1);
      const hzMat = new THREE.MeshBasicMaterial({
        color: 0x22c55e,
        transparent: true,
        opacity: 0.11,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const hz = new THREE.Mesh(hzGeo, hzMat);
      hz.rotation.x = -Math.PI / 2;
      hz.name = "habitable-zone";
      this.root.add(hz);
      this.hzMeshes.push({ mesh: hz, mat: hzMat, baseOpacity: 0.11 });
      this.disposables.push({ geometry: hzGeo, material: hzMat });

      if (star.hzInnerOptimistic !== null && star.hzOuterOptimistic !== null) {
        const optGeo = new THREE.RingGeometry(auToScene(star.hzInnerOptimistic), auToScene(star.hzOuterOptimistic), 160, 1);
        const optMat = new THREE.MeshBasicMaterial({
          color: 0x86efac,
          transparent: true,
          opacity: 0.045,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const opt = new THREE.Mesh(optGeo, optMat);
        opt.rotation.x = -Math.PI / 2;
        this.root.add(opt);
        this.hzMeshes.push({ mesh: opt, mat: optMat, baseOpacity: 0.045 });
        this.disposables.push({ geometry: optGeo, material: optMat });
      }
    }

    // --- Planets & True Keplerian Orbits ------------------------------------
    const roster = [focus, ...siblings.filter((s) => s.id !== focus.id)];
    const periods = roster.map((r) => r.planet.pl_orbper ?? 365).filter((p) => Number.isFinite(p) && p > 0);
    const fastest = periods.length ? Math.min(...periods) : 365;
    const inclVals = roster.map((r) => r.planet.pl_orbincl).filter((v): v is number => Number.isFinite(v));
    const refIncl = inclVals.length ? inclVals.reduce((a, b) => a + b, 0) / inclVals.length : 90;

    for (const entry of roster) {
      const rand = hashSeed(entry.id);
      const axisAu = entry.semiMajorAxis ?? 1;
      const radiusScene = auToScene(axisAu);
      const eccentricity = clamp(entry.planet.pl_orbeccen ?? 0, 0, 0.90);
      // Mutual inclination relative to the system's mean orbital plane keeps
      // coplanar resonant chains (like TRAPPIST-1) accurately coplanar.
      const relInclDeg = Number.isFinite(entry.planet.pl_orbincl)
        ? clamp((entry.planet.pl_orbincl as number) - refIncl, -24, 24)
        : 0;
      const inclination = THREE.MathUtils.degToRad(relInclDeg);

      const pivot = new THREE.Group();
      pivot.rotation.x = inclination;

      // Orbit ellipse with host star at the TRUE focus (0, 0, 0) via orbitalRadiusAndAngle!
      const orbitPts: THREE.Vector3[] = [];
      const segments = 220;
      for (let i = 0; i <= segments; i += 1) {
        const E = (i / segments) * Math.PI * 2;
        const pos = orbitalRadiusAndAngle(radiusScene, eccentricity, E);
        orbitPts.push(new THREE.Vector3(pos.x, 0, -pos.y));
      }
      const orbitGeo = new THREE.BufferGeometry().setFromPoints(orbitPts);
      const isFocus = entry.id === focus.id;
      const orbitMat = new THREE.LineBasicMaterial({
        color: isFocus ? 0x00f3ff : 0x3b4a63,
        transparent: true,
        opacity: isFocus ? 0.8 : 0.36,
      });
      const orbitLine = new THREE.Line(orbitGeo, orbitMat);
      pivot.add(orbitLine);
      this.disposables.push({ geometry: orbitGeo, material: orbitMat });

      const built = this.buildPlanetBody(entry, rand);
      pivot.add(built.group);
      this.root.add(pivot);

      const period = entry.planet.pl_orbper && entry.planet.pl_orbper > 0 ? entry.planet.pl_orbper : 365;
      // Scale angular speed so innermost planet completes ~1 orbit every ~18s at 1×.
      const meanMotion = (Math.PI * 2 * 0.055) / Math.max(period / fastest, 0.05);
      // Place focused planet initially at a dramatic side-front crescent angle (~32° off camera).
      const meanAnomaly0 = isFocus ? Math.PI * 0.32 : rand() * Math.PI * 2;
      const spinSpeed = entry.planet.pl_orbper && entry.planet.pl_orbper < 3
        ? meanMotion
        : 0.08 + rand() * 0.16;

      const orbitEntry: OrbitEntry = {
        derived: entry,
        mesh: built.group,
        pivot,
        orbitLine,
        orbitMat,
        radiusScene,
        planetRadius: built.radius,
        eccentricity,
        inclinationRad: inclination,
        meanAnomaly0,
        meanMotion,
        spinSpeed,
        cloudMat: built.cloudMat,
        surfaceMat: built.surfaceMat,
        ringMesh: built.ringMesh,
        ringMat: built.ringMat,
      };
      this.orbits.push(orbitEntry);
    }

    // Evaluate initial Keplerian positions immediately so camera framing is exact.
    this.updateOrbitPositions(0);
    this.applyCameraPreset("orbit", true);
  }

  private buildPlanetBody(entry: DerivedPlanet, rand: () => number): {
    group: THREE.Group;
    radius: number;
    surfaceMat: THREE.ShaderMaterial;
    cloudMat: THREE.ShaderMaterial | null;
    ringMesh: THREE.Mesh | null;
    ringMat: THREE.ShaderMaterial | null;
  } {
    const group = new THREE.Group();
    group.name = `planet-${entry.id}`;
    const palette = paletteFor(entry.cls, entry.equilibriumTemp, entry.radiusEarth, entry.id);

    const earthRadii = entry.radiusEarth ?? 1;
    const radius = Math.max(6, 13 * Math.sqrt(Math.max(earthRadii, 0.05)));
    const temp = entry.equilibriumTemp ?? 288;

    const isGas = entry.cls === "Jovian" || entry.cls === "Sub-Jovian";
    const isIceGiant = entry.cls === "Neptune-like";
    const isMolten = temp > 1000 && earthRadii < 3.5;
    const isGlacial = temp < 180 && !isGas && !isIceGiant;
    const planetType = isGas ? 1.0 : isIceGiant ? 2.0 : isMolten ? 3.0 : isGlacial ? 4.0 : 0.0;

    // Strict gating: city lights ONLY on rare temperate rocky worlds!
    const isHabitableWorld = !isGas && !isIceGiant && !isMolten
      && (entry.cls === "Terrestrial" || entry.cls === "Super-Earth")
      && temp >= 220 && temp <= 330
      && palette.oceanLevel > 0.12
      && (entry.potentiallyHabitable || (entry.esi !== null && entry.esi >= 0.78));

    const toVec3 = (c: [number, number, number]) => new THREE.Vector3(c[0] / 255, c[1] / 255, c[2] / 255);
    const parseAtmo = (css: string): THREE.Vector3 => {
      const m = css.match(/rgba?\(([^)]+)\)/);
      if (!m) return new THREE.Vector3(0.45, 0.72, 1.0);
      const parts = m[1].split(",").map((s) => parseFloat(s.trim()));
      return new THREE.Vector3((parts[0] ?? 110) / 255, (parts[1] ?? 180) / 255, (parts[2] ?? 255) / 255);
    };
    const atmoColor = parseAtmo(palette.atmosphere);

    const hasRings = isGas && earthRadii > 5.5;
    const ringInner = radius * 1.48;
    const ringOuter = radius * 2.42;

    const seed = rand() * 100;
    const bands = 5.0 + Math.floor(rand() * 6);
    const bandTilt = (rand() - 0.5) * 0.45;
    const continentScale = 1.9 + rand() * 1.6;
    const stormLat = (rand() - 0.5) * 0.72;
    const stormLon = (rand() - 0.5) * Math.PI * 2;
    const stormStrength = isGas ? 0.45 + rand() * 0.4 : 0;

    // Slight deterministic axial tilt for ringed worlds & rocky globes.
    const axialTilt = hasRings ? 0.34 : (rand() - 0.5) * 0.38;
    const bodyTilt = new THREE.Group();
    bodyTilt.rotation.z = axialTilt;
    group.add(bodyTilt);

    const surfaceMat = new THREE.ShaderMaterial({
      uniforms: {
        uStarPos: { value: this.starPos },
        uColorLow: { value: toVec3(palette.low) },
        uColorMid: { value: toVec3(palette.mid) },
        uColorHigh: { value: toVec3(palette.high) },
        uAtmoColor: { value: atmoColor },
        uSeed: { value: seed },
        uTime: { value: 0 },
        uPlanetType: { value: planetType },
        uOceanLevel: { value: palette.oceanLevel },
        uCloudAmount: { value: palette.cloudAmount },
        uLavaStrength: { value: isMolten ? 1.5 : 0.0 },
        uHasCityLights: { value: isHabitableWorld ? 1.0 : 0.0 },
        uBands: { value: bands },
        uBandTilt: { value: bandTilt },
        uContinentScale: { value: continentScale },
        uStormLat: { value: stormLat },
        uStormLon: { value: stormLon },
        uStormStrength: { value: stormStrength },
        uRingEnabled: { value: hasRings ? 1.0 : 0.0 },
        uRingInner: { value: ringInner },
        uRingOuter: { value: ringOuter },
        uRingNormal: { value: new THREE.Vector3(0, 1, 0) },
        uPlanetPos: { value: new THREE.Vector3() },
        uCloudDrift: { value: 0 },
      },
      vertexShader: PLANET_VERT,
      fragmentShader: PLANET_FRAG,
    });

    const sphereGeo = new THREE.SphereGeometry(radius, 64, 64);
    const sphere = new THREE.Mesh(sphereGeo, surfaceMat);
    bodyTilt.add(sphere);
    this.disposables.push({ geometry: sphereGeo, material: surfaceMat });

    // Animated translucent cloud shell for cloudy rocky / temperate / glacial worlds.
    let cloudMat: THREE.ShaderMaterial | null = null;
    if (!isGas && !isMolten && palette.cloudAmount > 0.14) {
      cloudMat = new THREE.ShaderMaterial({
        uniforms: {
          uStarPos: { value: this.starPos },
          uTint: { value: new THREE.Vector3(0.95, 0.97, 1.0) },
          uSeed: { value: seed },
          uCloudAmount: { value: palette.cloudAmount },
          uDrift: { value: 0 },
        },
        vertexShader: PLANET_VERT,
        fragmentShader: CLOUD_FRAG,
        transparent: true,
        depthWrite: false,
      });
      const cGeo = new THREE.SphereGeometry(radius * 1.018, 48, 48);
      const cloudMesh = new THREE.Mesh(cGeo, cloudMat);
      cloudMesh.name = "clouds";
      bodyTilt.add(cloudMesh);
      this.disposables.push({ geometry: cGeo, material: cloudMat });
    }

    // Physically-inspired Rayleigh/Mie Fresnel atmosphere limb shell.
    const atmoGeo = new THREE.SphereGeometry(radius * 1.13, 48, 48);
    const atmoMat = new THREE.ShaderMaterial({
      uniforms: {
        uStarPos: { value: this.starPos },
        uColor: { value: atmoColor.clone() },
      },
      vertexShader: PLANET_VERT,
      fragmentShader: ATMO_FRAG,
      transparent: true,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    bodyTilt.add(new THREE.Mesh(atmoGeo, atmoMat));
    this.disposables.push({ geometry: atmoGeo, material: atmoMat });

    // Procedural rings with planet shadow cast across them.
    let ringMesh: THREE.Mesh | null = null;
    let ringMat: THREE.ShaderMaterial | null = null;
    if (hasRings) {
      const rGeo = new THREE.RingGeometry(ringInner, ringOuter, 128, 1);
      ringMat = new THREE.ShaderMaterial({
        uniforms: {
          uStarPos: { value: this.starPos },
          uPlanetPos: { value: new THREE.Vector3() },
          uPlanetRadius: { value: radius },
          uInner: { value: ringInner },
          uOuter: { value: ringOuter },
          uColorA: { value: toVec3(palette.high) },
          uColorB: { value: toVec3(palette.mid) },
        },
        vertexShader: RING_VERT,
        fragmentShader: RING_FRAG,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      ringMesh = new THREE.Mesh(rGeo, ringMat);
      ringMesh.rotation.x = Math.PI / 2;
      ringMesh.name = "rings";
      bodyTilt.add(ringMesh);
      this.disposables.push({ geometry: rGeo, material: ringMat });
    }

    return { group, radius, surfaceMat, cloudMat, ringMesh, ringMat };
  }

  private getFocusedEntry(): OrbitEntry | null {
    if (!this.orbits.length) return null;
    if (this.focusedId) {
      const match = this.orbits.find((o) => o.derived.id === this.focusedId);
      if (match) return match;
    }
    return this.orbits[0];
  }

  private highlightActiveOrbit(): void {
    const active = this.getFocusedEntry();
    const closeup = this.preset === "closeup";
    for (const o of this.orbits) {
      const isFocused = o === active;
      o.orbitMat.color.setHex(isFocused ? 0x00f3ff : 0x3b4a63);
      if (!closeup) {
        o.orbitMat.opacity = isFocused ? 0.82 : 0.34;
        o.orbitLine.visible = true;
      }
    }
  }

  private computePresetGoal(preset: CameraPreset): { pos: THREE.Vector3; target: THREE.Vector3 } {
    const aspect = (this.container.clientWidth || 1) / (this.container.clientHeight || 1);
    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const limiting = Math.min(vFov, hFov);

    const focused = this.getFocusedEntry();
    if (!focused) {
      return { pos: new THREE.Vector3(0, 160, 420), target: new THREE.Vector3(0, 0, 0) };
    }

    if (preset === "closeup") {
      focused.mesh.getWorldPosition(this.tmpVec);
      // Position camera on the terminator side so day/night crescent + limb glow shine!
      const toStar = this.starPos.clone().sub(this.tmpVec).normalize();
      if (toStar.lengthSq() < 1e-5) toStar.set(1, 0, 0);
      const side = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), toStar).normalize();
      const offsetDir = toStar.multiplyScalar(0.55).addScaledVector(side, 0.85).add(new THREE.Vector3(0, 0.24, 0)).normalize();
      const dist = focused.planetRadius * (focused.ringMesh ? 5.6 : 3.9);
      const pos = this.tmpVec.clone().addScaledVector(offsetDir, dist);
      this.followOffset = offsetDir.clone().multiplyScalar(dist);
      return { pos, target: this.tmpVec.clone() };
    }

    this.followOffset = null;
    const radiusRef = preset === "wide"
      ? Math.max(...this.orbits.map((o) => o.radiusScene * (1 + o.eccentricity)), focused.radiusScene)
      : focused.radiusScene * (1 + focused.eccentricity * 0.5);

    const framing = clamp((radiusRef * 1.15) / Math.tan(limiting / 2), 40, 60000);
    const elev = preset === "wide" ? 0.62 : 0.42;
    const dir = new THREE.Vector3(Math.sin(0.55), elev, Math.cos(0.55)).normalize();
    return { pos: dir.multiplyScalar(framing), target: new THREE.Vector3(0, 0, 0) };
  }

  private applyCameraPreset(preset: CameraPreset, instant = false): void {
    this.preset = preset;
    const goal = this.computePresetGoal(preset);
    const maxR = Math.max(goal.pos.length(), ...this.orbits.map((o) => o.radiusScene * 2), 400);
    this.camera.near = preset === "closeup" ? 0.2 : Math.max(0.2, maxR / 2200);
    this.camera.far = Math.max(maxR * 12, 2000);
    this.camera.updateProjectionMatrix();

    if (instant || this.reduced || !this.controls) {
      this.cameraAnim = null;
      this.camera.position.copy(goal.pos);
      if (this.controls) {
        this.controls.target.copy(goal.target);
        this.controls.update();
      }
      this.updateGuideOpacity(1);
      return;
    }

    this.cameraAnim = {
      startPos: this.camera.position.clone(),
      endPos: goal.pos,
      startTarget: this.controls.target.clone(),
      endTarget: goal.target,
      startTime: performance.now(),
      duration: 850,
    };
  }

  // --- Public Showcase API --------------------------------------------------

  /** Smoothly switch between "orbit", "closeup", and "wide" camera presets. */
  setCameraPreset(preset: CameraPreset): void {
    this.applyCameraPreset(preset, false);
  }

  /** Focus a specific planet in the system by id (or null for primary focus). */
  focusBody(planetId: string | null): void {
    if (planetId === null) {
      this.focusedId = this.orbits[0]?.derived.id ?? null;
    } else if (this.orbits.some((o) => o.derived.id === planetId)) {
      this.focusedId = planetId;
    }
    this.highlightActiveOrbit();
    this.applyCameraPreset(this.preset, false);
  }

  /** Set orbital animation speed multiplier (0 = frozen, 1 = normal, up to 10×+). */
  setSpeedMultiplier(mult: number): void {
    this.speedMultiplier = Math.max(0, Number.isFinite(mult) ? mult : 1);
    this.speedOverridden = true;
  }

  /** Backward-compatible alias for `setSpeedMultiplier`. */
  setTimeScale(scale: number): void {
    this.setSpeedMultiplier(scale);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  /**
   * Returns the focused planet's normalized orbital phase in [0, 1) where
   * `0` = mid-transit directly in front of the host star along the viewer axis.
   */
  getFocusPhase(): number {
    const focused = this.getFocusedEntry();
    if (!focused) return 0;
    focused.mesh.getWorldPosition(this.tmpVec);
    // Project camera-from-star vector onto the XZ orbital plane.
    this.tmpVec2.copy(this.camera.position).sub(this.starPos);
    this.tmpVec2.y = 0;
    if (this.tmpVec2.lengthSq() < 1e-6) this.tmpVec2.set(0, 0, 1);
    this.tmpVec2.normalize();
    // Right-hand tangent in orbital plane: T = up × V.
    const tx = this.tmpVec2.z;
    const tz = -this.tmpVec2.x;
    const px = this.tmpVec.x - this.starPos.x;
    const pz = this.tmpVec.z - this.starPos.z;
    const forwardDot = px * this.tmpVec2.x + pz * this.tmpVec2.z;
    const tangentDot = px * tx + pz * tz;
    const theta = Math.atan2(tangentDot, forwardDot);
    return ((theta / (Math.PI * 2)) + 1) % 1;
  }

  // --- Simulation Update ----------------------------------------------------

  private updateOrbitPositions(dtSec: number): void {
    for (const o of this.orbits) {
      // Solve Kepler's Equation M = E - e sin(E) so planet accelerates at perihelion!
      const M = o.meanAnomaly0 + this.elapsedTime * o.meanMotion;
      const E = solveKepler(M, o.eccentricity);
      const pos = orbitalRadiusAndAngle(o.radiusScene, o.eccentricity, E);
      o.mesh.position.set(pos.x, 0, -pos.y);

      if (dtSec > 0) {
        o.mesh.rotation.y += o.spinSpeed * dtSec;
      }

      o.mesh.getWorldPosition(this.tmpVec);
      o.surfaceMat.uniforms.uTime.value = this.elapsedTime;
      o.surfaceMat.uniforms.uPlanetPos.value.copy(this.tmpVec);
      o.surfaceMat.uniforms.uCloudDrift.value = this.elapsedTime * 0.04;

      if (o.cloudMat) {
        o.cloudMat.uniforms.uDrift.value = this.elapsedTime * 0.04;
      }

      if (o.ringMesh && o.ringMat) {
        o.ringMat.uniforms.uPlanetPos.value.copy(this.tmpVec);
        // Pass exact world-space ring normal into planet surface shader for ring shadow.
        o.ringMesh.getWorldQuaternion(this.tmpQuat);
        this.tmpNormal.set(0, 0, 1).applyQuaternion(this.tmpQuat).normalize();
        o.surfaceMat.uniforms.uRingNormal.value.copy(this.tmpNormal);
      }
    }
  }

  private clearScene(): void {
    this.cameraAnim = null;
    this.followOffset = null;
    for (const d of this.disposables) {
      d.geometry.dispose();
      d.material.dispose();
    }
    this.disposables = [];
    this.starUniforms = [];
    this.hzMeshes = [];
    this.orbits = [];
    while (this.root.children.length) {
      this.root.remove(this.root.children[this.root.children.length - 1]);
    }
  }

  /** Smoothly fade HZ discs & orbit ellipses in close-up so nothing slices the planet. */
  private updateGuideOpacity(lerpFactor: number): void {
    const closeup = this.preset === "closeup";
    const active = this.getFocusedEntry();
    for (const hz of this.hzMeshes) {
      const target = closeup ? 0 : hz.baseOpacity;
      hz.mat.opacity += (target - hz.mat.opacity) * lerpFactor;
      if (Math.abs(target - hz.mat.opacity) < 0.002) hz.mat.opacity = target;
      hz.mesh.visible = hz.mat.opacity > 0.002;
    }
    for (const o of this.orbits) {
      const isFocused = o === active;
      const target = closeup ? 0 : (isFocused ? 0.82 : 0.34);
      o.orbitMat.opacity += (target - o.orbitMat.opacity) * lerpFactor;
      if (Math.abs(target - o.orbitMat.opacity) < 0.004) o.orbitMat.opacity = target;
      o.orbitLine.visible = o.orbitMat.opacity > 0.004;
    }
  }

  private handleResize = (): void => {
    if (this.disposed || !this.container.clientWidth || !this.container.clientHeight) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.post?.setSize(w, h);
  };

  private animate(now: number): void {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.animate);

    const dtMs = this.lastFrameTime ? Math.min(now - this.lastFrameTime, 80) : 16;
    this.lastFrameTime = now;
    const effectiveSpeed = this.paused
      ? 0
      : (this.reduced && !this.speedOverridden ? 0 : this.speedMultiplier * this.timeScale);
    const dtSec = (dtMs / 1000) * effectiveSpeed;

    if (dtSec > 0) {
      this.elapsedTime += dtSec;
    }

    for (const u of this.starUniforms) {
      u.uTime.value = this.elapsedTime;
    }

    this.updateOrbitPositions(dtSec);
    this.updateGuideOpacity(this.reduced ? 1 : 0.14);

    // Smooth cubic camera transition (and track moving planet if flying to closeup).
    if (this.cameraAnim && this.controls) {
      const t = clamp((now - this.cameraAnim.startTime) / this.cameraAnim.duration, 0, 1);
      const ease = 1 - Math.pow(1 - t, 3);
      if (this.preset === "closeup" && this.followOffset) {
        const focused = this.getFocusedEntry();
        if (focused) {
          focused.mesh.getWorldPosition(this.tmpVec);
          this.cameraAnim.endTarget.copy(this.tmpVec);
          this.cameraAnim.endPos.copy(this.tmpVec).add(this.followOffset);
        }
      }
      this.camera.position.lerpVectors(this.cameraAnim.startPos, this.cameraAnim.endPos, ease);
      this.controls.target.lerpVectors(this.cameraAnim.startTarget, this.cameraAnim.endTarget, ease);
      if (t >= 1) this.cameraAnim = null;
    } else if (this.preset === "closeup" && this.followOffset && this.controls && !this.userDragging) {
      // Smoothly follow the moving planet during closeup inspection.
      const focused = this.getFocusedEntry();
      if (focused) {
        focused.mesh.getWorldPosition(this.tmpVec);
        this.controls.target.copy(this.tmpVec);
        this.camera.position.copy(this.tmpVec).add(this.followOffset);
      }
    }

    this.controls?.update();
    if (this.post) this.post.render();
    else this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    window.removeEventListener("resize", this.handleResize);
    this.clearScene();
    this.controls?.dispose();
    this.post?.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
