/**
 * Everything on the map that is NOT data:
 *  - Milky Way spiral disc, offset so Sgr A* sits at (+distanceToScene(8150), 0, 0)
 *    and Sol sits at (0, 0, 0) inside the Orion Spur.
 *  - Galactic centre glow + subtle "Sgr A*" label.
 *  - Concentric heliocentric distance rings.
 *  - Toggleable 3D observational survey cones (Kepler, K2, TESS, OGLE).
 *
 * All angular directions use the exact same right-handed heliocentric Galactic
 * convention as galaxy.ts heliocentric():
 *   +X -> Galactic Centre (l=0°, b=0°)
 *   +Y -> North Galactic Pole (b=+90°)
 *   -Z -> Galactic rotation (l=+90°, b=0°)
 */

import * as THREE from "three";
import { makeLabel } from "./stars";
import type { ScaleMode } from "./galaxy";

export const SUN_GALACTOCENTRIC_PC = 8150;

/** Must match SCENE_EXTENT in galaxy.ts. */
const SCENE_EXTENT = 74;

/** Fallback compressed log mapping when caller does not supply `toScene`. */
function defaultDistanceToScene(pc: number): number {
  const d = Math.min(Math.max(pc, 1.3), 12000);
  return 0.9 + (Math.log10(d / 1.3) / Math.log10(12000 / 1.3)) * SCENE_EXTENT;
}

/** Unit direction vector in the same heliocentric Galactic frame as galaxy.ts. */
export function galacticDirection(lDeg: number, bDeg: number): THREE.Vector3 {
  const l = (lDeg * Math.PI) / 180;
  const b = (bDeg * Math.PI) / 180;
  return new THREE.Vector3(
    Math.cos(b) * Math.cos(l),
    Math.sin(b),
    -Math.cos(b) * Math.sin(l),
  );
}

/** Where the Galactic Centre (Sgr A*) lands in scene units. */
export function galacticCentreScene(toScene: (pc: number) => number = defaultDistanceToScene): { x: number; z: number } {
  return { x: toScene(SUN_GALACTOCENTRIC_PC), z: 0 };
}

/** Recursively dispose geometries, materials, and canvas textures inside a group. */
export function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((object) => {
    if (object instanceof THREE.Sprite) {
      object.material.map?.dispose();
      object.material.dispose();
      return;
    }
    if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Points) {
      object.geometry?.dispose();
      const mat = object.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(mat)) {
        for (const m of mat) {
          disposeMaterialTextures(m);
          m.dispose();
        }
      } else if (mat) {
        disposeMaterialTextures(mat);
        mat.dispose();
      }
    }
  });
}

function disposeMaterialTextures(mat: THREE.Material): void {
  const basic = mat as THREE.MeshBasicMaterial;
  if (basic.map) basic.map.dispose();
}

/**
 * The Milky Way spiral disc, laid flat on the Galactic equator (y = 0) and
 * offset so its core (Sgr A*) sits at (+distanceToScene(8150), 0, 0) while Sol
 * sits at the origin (0, 0, 0) in the Orion Spur.
 */
export function buildGalacticPlane(
  _mode: ScaleMode = "spread",
  toScene: (pc: number) => number = defaultDistanceToScene,
): THREE.Mesh {
  const centre = galacticCentreScene(toScene);
  // Sol lies roughly 0.44 of the way to the visible outer edge of the disc.
  const discRadius = Math.max(centre.x * 2.25, 160);
  const geometry = new THREE.CircleGeometry(discRadius, 128);
  const material = new THREE.MeshBasicMaterial({
    map: buildPlaneTexture(),
    transparent: true,
    opacity: 0.46,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    fog: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  // Offset so Galactic Centre is at (+centre.x, 0, 0) and Sol is at (0, 0, 0).
  mesh.position.set(centre.x, 0, 0);
  mesh.name = "galactic-plane";
  mesh.renderOrder = -8;
  mesh.frustumCulled = false;
  return mesh;
}

/**
 * Paints a barred grand-design Milky Way spiral texture:
 *  - Central bar angled ~27° to the Sol–GC line
 *  - Two dominant arms (Scutum–Centaurus, Perseus) + two secondary arms
 *    (Sagittarius, Norma) + subtle Orion Spur passing near Sol
 *  - Dark dust lanes along inner arm edges
 */
function buildPlaneTexture(): THREE.CanvasTexture {
  const S = 1024;
  const half = S / 2;
  const canvas = document.createElement("canvas");
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext("2d")!;

  const r0 = S * 0.032;
  const pitch = 0.24;
  const maxRadius = half * 0.96;
  const turns = 2.4;

  const armPath = (startAngle: number, tMin = 0, tMax = 1, pitchOverride = pitch, r0Override = r0) => {
    ctx.beginPath();
    let started = false;
    const steps = 200;
    for (let i = 0; i <= steps; i += 1) {
      const t = tMin + (i / steps) * (tMax - tMin);
      const theta = startAngle + t * turns * Math.PI;
      const r = r0Override * Math.exp(pitchOverride * (theta - startAngle) * 1.45);
      if (r > maxRadius) break;
      // Rotate so arms wind realistically in +X = GC, -Z = l=90° view (clockwise from NGP).
      const x = half + Math.cos(-theta) * r;
      const y = half + Math.sin(-theta) * r;
      if (!started) { ctx.moveTo(x, y); started = true; } else { ctx.lineTo(x, y); }
    }
  };

  // Two dominant arms (Perseus & Scutum-Centaurus), two secondary arms (Sagittarius & Norma).
  const arms = [
    { start: 0.35, weight: 1.0, width: 0.044, color: "148, 174, 218" },
    { start: Math.PI + 0.35, weight: 1.0, width: 0.044, color: "148, 174, 218" },
    { start: Math.PI * 0.5 + 0.35, weight: 0.55, width: 0.028, color: "136, 158, 200" },
    { start: Math.PI * 1.5 + 0.35, weight: 0.55, width: 0.028, color: "136, 158, 200" },
  ];

  const passes = [
    { widthMul: 2.3, alpha: 0.12, blur: S * 0.006 },
    { widthMul: 1.15, alpha: 0.15, blur: S * 0.003 },
    { widthMul: 0.48, alpha: 0.18, blur: S * 0.0012 },
  ];

  for (const pass of passes) {
    for (const arm of arms) {
      ctx.save();
      ctx.filter = `blur(${pass.blur.toFixed(1)}px)`;
      ctx.strokeStyle = `rgba(${arm.color}, ${(pass.alpha * arm.weight).toFixed(4)})`;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = S * arm.width * pass.widthMul;
      armPath(arm.start);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Subtle Orion Spur arc passing through Sol's location (left of texture centre along -X).
  ctx.save();
  ctx.filter = `blur(${(S * 0.005).toFixed(1)}px)`;
  ctx.strokeStyle = "rgba(130, 190, 230, 0.16)";
  ctx.lineCap = "round";
  ctx.lineWidth = S * 0.024;
  ctx.beginPath();
  ctx.arc(half, half, S * 0.222, Math.PI - 0.52, Math.PI + 0.48);
  ctx.stroke();
  ctx.restore();

  // Dust lanes along inner edge of dominant arms.
  ctx.save();
  ctx.globalCompositeOperation = "destination-out";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.filter = `blur(${(S * 0.004).toFixed(1)}px)`;
  ctx.strokeStyle = "rgba(0, 0, 0, 0.28)";
  ctx.lineWidth = S * 0.011;
  armPath(0.51);
  ctx.stroke();
  armPath(Math.PI + 0.51);
  ctx.stroke();
  ctx.restore();

  // Central Galactic Bar (~27° tilt toward Sol).
  ctx.save();
  ctx.translate(half, half);
  ctx.rotate((27 * Math.PI) / 180);
  ctx.filter = `blur(${(S * 0.016).toFixed(1)}px)`;
  const barGrad = ctx.createRadialGradient(0, 0, 0, 0, 0, S * 0.11);
  barGrad.addColorStop(0.0, "rgba(255, 224, 178, 0.48)");
  barGrad.addColorStop(0.45, "rgba(220, 188, 152, 0.20)");
  barGrad.addColorStop(1.0, "rgba(140, 130, 145, 0)");
  ctx.scale(1.6, 0.58);
  ctx.fillStyle = barGrad;
  ctx.beginPath();
  ctx.arc(0, 0, S * 0.11, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Radial disc falloff so edges vanish smoothly into space.
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  const edge = ctx.createRadialGradient(half, half, S * 0.18, half, half, half * 0.98);
  edge.addColorStop(0.0, "rgba(255,255,255,1)");
  edge.addColorStop(0.75, "rgba(255,255,255,0.65)");
  edge.addColorStop(1.0, "rgba(255,255,255,0)");
  ctx.fillStyle = edge;
  ctx.fillRect(0, 0, S, S);
  ctx.restore();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  return texture;
}

/**
 * The Galactic Centre (Sgr A*), placed at (+distanceToScene(8150), 0, 0).
 */
export function buildGalacticCore(
  _mode: ScaleMode = "spread",
  toScene: (pc: number) => number = defaultDistanceToScene,
): THREE.Group {
  const centre = galacticCentreScene(toScene);
  const group = new THREE.Group();
  group.name = "galactic-core";

  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: buildGlowTexture(),
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
    depthTest: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  }));
  sprite.position.set(centre.x, 0, centre.z);
  sprite.scale.setScalar(26);
  sprite.renderOrder = -9;
  group.add(sprite);

  // Tiny crisp marker & label for Sgr A*.
  const coreDot = new THREE.Mesh(
    new THREE.SphereGeometry(0.42, 16, 16),
    new THREE.MeshBasicMaterial({ color: 0xffdfad }),
  );
  coreDot.position.set(centre.x, 0, centre.z);
  group.add(coreDot);

  const label = makeLabel("Sgr A* (8.15 kpc)", "rgba(255,220,165,0.88)", 0.95);
  label.position.set(centre.x, 3.2, centre.z);
  group.add(label);

  // Faint galactic longitude l=0° meridian ray from Sol to Sgr A*.
  const lineGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(centre.x, 0, 0),
  ]);
  const lineMat = new THREE.LineBasicMaterial({
    color: 0xffcf88,
    transparent: true,
    opacity: 0.16,
    depthWrite: false,
  });
  group.add(new THREE.Line(lineGeo, lineMat));

  return group;
}

/** Soft warm glow, drawn once and reused. */
function buildGlowTexture(): THREE.CanvasTexture {
  const S = 128;
  const canvas = document.createElement("canvas");
  canvas.width = S;
  canvas.height = S;
  const ctx = canvas.getContext("2d")!;
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0.0, "rgba(255, 244, 218, 0.92)");
  g.addColorStop(0.24, "rgba(255, 214, 152, 0.42)");
  g.addColorStop(0.62, "rgba(220, 168, 108, 0.11)");
  g.addColorStop(1.0, "rgba(180, 130, 80, 0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Faint concentric rings marking heliocentric distance, with labels on two sides. */
export function buildDistanceRings(mode: ScaleMode, toScene: (pc: number) => number): THREE.Group {
  const group = new THREE.Group();
  group.name = "distance-rings";

  const steps = mode === "nearby"
    ? [10, 25, 50, 100, 200]
    : mode === "log"
      ? [10, 100, 1000, 10000]
      : [10, 50, 100, 200, 500, 1000, 3000];

  for (const pc of steps) {
    const radius = toScene(pc);
    if (!Number.isFinite(radius) || radius < 2) continue;

    const points: THREE.Vector3[] = [];
    const segments = 220;
    for (let i = 0; i <= segments; i += 1) {
      const a = (i / segments) * Math.PI * 2;
      points.push(new THREE.Vector3(Math.cos(a) * radius, 0, Math.sin(a) * radius));
    }
    const geometry = new THREE.BufferGeometry().setFromPoints(points);
    const material = new THREE.LineBasicMaterial({
      color: 0x7c8ba1, transparent: true, opacity: 0.15, depthWrite: false,
    });
    const ring = new THREE.Line(geometry, material);
    ring.name = `ring-${pc}pc`;
    group.add(ring);

    for (const angle of [0.45, Math.PI + 0.45]) {
      const label = makeLabel(pc >= 1000 ? `${pc / 1000} kpc` : `${pc} pc`);
      label.position.set(Math.cos(angle) * radius, 0.5, Math.sin(angle) * radius);
      group.add(label);
    }
  }

  return group;
}

/**
 * Helper to construct a translucent volumetric + wireframe observational cone
 * originating at Sol (0, 0, 0) pointing along Galactic `(lDeg, bDeg)`.
 */
function buildSurveyCone(opts: {
  name: string;
  lDeg: number;
  bDeg: number;
  length: number;
  halfAngleDeg: number;
  color: number;
  fillOpacity: number;
  wireOpacity: number;
  label?: string;
  labelColor?: string;
  ribCount?: number;
}): THREE.Group {
  const group = new THREE.Group();
  group.name = opts.name;

  const dir = galacticDirection(opts.lDeg, opts.bDeg).normalize();
  const radius = Math.tan(THREE.MathUtils.degToRad(opts.halfAngleDeg)) * opts.length;

  // Cylinder/ConeGeometry has apex at +Y/2 and base at -Y/2 along +Y.
  // Align so apex is at Sol (0,0,0) and cone opens along `dir`.
  const coneGeo = new THREE.ConeGeometry(radius, opts.length, 32, 1, true);
  coneGeo.translate(0, -opts.length / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);

  const coneMat = new THREE.MeshBasicMaterial({
    color: opts.color,
    transparent: true,
    opacity: opts.fillOpacity,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
  });
  const coneMesh = new THREE.Mesh(coneGeo, coneMat);
  coneMesh.quaternion.copy(q);
  coneMesh.renderOrder = -4;
  group.add(coneMesh);

  // Subtle wireframe ribs + aperture circle.
  const linePositions: number[] = [];
  const ribs = opts.ribCount ?? 6;
  const ringSegs = 48;

  // Build orthonormal basis (u, v) perpendicular to dir.
  const ref = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
  const u = new THREE.Vector3().crossVectors(dir, ref).normalize();
  const v = new THREE.Vector3().crossVectors(dir, u).normalize();

  const apex = new THREE.Vector3(0, 0, 0);
  const baseCentre = dir.clone().multiplyScalar(opts.length);

  for (let i = 0; i < ribs; i += 1) {
    const a = (i / ribs) * Math.PI * 2;
    const rim = baseCentre.clone()
      .addScaledVector(u, Math.cos(a) * radius)
      .addScaledVector(v, Math.sin(a) * radius);
    linePositions.push(apex.x, apex.y, apex.z, rim.x, rim.y, rim.z);
  }

  for (let i = 0; i < ringSegs; i += 1) {
    const a0 = (i / ringSegs) * Math.PI * 2;
    const a1 = ((i + 1) / ringSegs) * Math.PI * 2;
    const p0 = baseCentre.clone().addScaledVector(u, Math.cos(a0) * radius).addScaledVector(v, Math.sin(a0) * radius);
    const p1 = baseCentre.clone().addScaledVector(u, Math.cos(a1) * radius).addScaledVector(v, Math.sin(a1) * radius);
    linePositions.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
  }

  const wireGeo = new THREE.BufferGeometry();
  wireGeo.setAttribute("position", new THREE.Float32BufferAttribute(linePositions, 3));
  const wireMat = new THREE.LineBasicMaterial({
    color: opts.color,
    transparent: true,
    opacity: opts.wireOpacity,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const segments = new THREE.LineSegments(wireGeo, wireMat);
  segments.renderOrder = -3;
  group.add(segments);

  if (opts.label) {
    const sprite = makeLabel(opts.label, opts.labelColor ?? "rgba(226,232,240,0.92)", 1.0);
    const pos = dir.clone().multiplyScalar(opts.length * 1.08);
    sprite.position.copy(pos);
    group.add(sprite);
  }

  return group;
}

/**
 * Toggleable 3D observational survey cones showing why the confirmed exoplanet
 * catalogue is spatially anisotropic:
 *  - Kepler: narrow deep beam in Cygnus (l ≈ 76.3°, b ≈ +13.5°)
 *  - K2: representative ecliptic campaign beams
 *  - TESS: broad local bright-star shell + North/South ecliptic continuous viewing zones
 *  - OGLE: narrow deep microlensing beam into the Galactic Bulge (l ≈ 0°, b ≈ -3°)
 */
export function buildSurveyCones(mode: ScaleMode, toScene: (pc: number) => number): THREE.Group {
  const group = new THREE.Group();
  group.name = "survey-cones";

  const isNearby = mode === "nearby";

  // 1. Kepler prime field (Cygnus) — l=76.3°, b=+13.5°
  const keplerLen = toScene(isNearby ? 200 : 3200);
  group.add(buildSurveyCone({
    name: "cone-kepler",
    lDeg: 76.3,
    bDeg: 13.5,
    length: keplerLen,
    halfAngleDeg: 8.2,
    color: 0x22d3ee,
    fillOpacity: 0.065,
    wireOpacity: 0.34,
    label: "Kepler · Cygnus",
    labelColor: "rgba(103,232,249,0.95)",
    ribCount: 8,
  }));

  // 2. OGLE microlensing field (Galactic Bulge) — l=0°, b=-3°
  const ogleLen = toScene(isNearby ? 200 : SUN_GALACTOCENTRIC_PC);
  group.add(buildSurveyCone({
    name: "cone-ogle",
    lDeg: 0,
    bDeg: -3,
    length: ogleLen,
    halfAngleDeg: 4.4,
    color: 0xf472b6,
    fillOpacity: 0.06,
    wireOpacity: 0.30,
    label: "OGLE · Bulge",
    labelColor: "rgba(249,168,212,0.92)",
    ribCount: 6,
  }));

  // 3. K2 representative ecliptic fields
  const k2Len = toScene(isNearby ? 190 : 1200);
  const k2Fields = [
    { l: 245, b: 60, label: "K2 · Ecliptic" },
    { l: 353, b: 18 },
    { l: 174, b: -24 },
    { l: 318, b: 52 },
    { l: 138, b: -50 },
  ];
  for (let i = 0; i < k2Fields.length; i += 1) {
    const f = k2Fields[i];
    group.add(buildSurveyCone({
      name: `cone-k2-${i}`,
      lDeg: f.l,
      bDeg: f.b,
      length: k2Len,
      halfAngleDeg: 6.2,
      color: 0xa78bfa,
      fillOpacity: 0.032,
      wireOpacity: 0.16,
      label: f.label,
      labelColor: "rgba(196,181,253,0.82)",
      ribCount: 4,
    }));
  }

  // 4. TESS bright-star local shell + North/South ecliptic poles (CVZ hint)
  const tessShellR = toScene(isNearby ? 90 : 135);
  const shellGeo = new THREE.SphereGeometry(tessShellR, 32, 20);
  const shellMat = new THREE.MeshBasicMaterial({
    color: 0x34d399,
    transparent: true,
    opacity: 0.025,
    wireframe: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const shell = new THREE.Mesh(shellGeo, shellMat);
  shell.name = "tess-shell";
  shell.renderOrder = -5;
  group.add(shell);

  const tessPoleLen = toScene(isNearby ? 160 : 280);
  group.add(buildSurveyCone({
    name: "cone-tess-nep",
    lDeg: 96.4,
    bDeg: 29.8,
    length: tessPoleLen,
    halfAngleDeg: 18,
    color: 0x34d399,
    fillOpacity: 0.028,
    wireOpacity: 0.15,
    label: "TESS · CVZ",
    labelColor: "rgba(110,231,183,0.84)",
    ribCount: 6,
  }));
  group.add(buildSurveyCone({
    name: "cone-tess-sep",
    lDeg: 276.4,
    bDeg: -29.8,
    length: tessPoleLen,
    halfAngleDeg: 18,
    color: 0x34d399,
    fillOpacity: 0.028,
    wireOpacity: 0.15,
    ribCount: 6,
  }));

  return group;
}
