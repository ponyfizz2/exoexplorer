/**
 * THE GALACTIC MAP — every confirmed exoplanet, positioned in real 3D space.
 *
 * The NASA Exoplanet Archive provides J2000 equatorial coordinates (RA, Dec)
 * plus a distance in parsecs. Every world is transformed via the exact
 * J2000 -> Galactic rotation (`equatorialToGalactic`) into `(l, b, d)` and then
 * placed in a right-handed heliocentric Galactic frame:
 *   +X -> Galactic Centre (l=0°, b=0°)
 *   +Y -> North Galactic Pole (b=+90°)
 *   -Z -> Galactic rotation direction (l=+90°, b=0°)
 *
 * All ~6,000+ worlds render as one additive point cloud with GPU attributes for
 * `size`, `color`, `visibility`, and `highlight` so filtering, searching, year
 * scrubbing, and 2D-to-3D chart brushing NEVER tear down GPU buffers.
 */

import * as THREE from "three";
import type { DerivedPlanet, PlanetClass } from "../lib/types";
import { CLASS_COLORS, equatorialToGalactic } from "../lib/astronomy";
import { clamp, formatDistance, formatLightYears, temperatureColor } from "../lib/utils";
import { buildNearbyStars, makeLabel } from "./stars";
import {
  buildDistanceRings,
  buildGalacticCore,
  buildGalacticPlane,
  buildSurveyCones,
  disposeObjectTree,
  galacticDirection,
} from "./structure";
import type { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

/** Pointer travel, in pixels, still counted as a click rather than a drag. */
const CLICK_SLOP_PX = 5;
/** Maximum screen-space pixel distance to snap a hover/click onto a world. */
const PICK_RADIUS_PX = 24;

export type ColorMode = "class" | "temperature" | "method" | "year" | "habitability";
export type SizeMode = "radius" | "mass" | "year" | "distance" | "uniform";

export interface GalaxyOptions {
  reducedMotion: boolean;
}

export interface CameraState {
  pos: [number, number, number];
  target: [number, number, number];
}

interface Pickable { index: number; position: THREE.Vector3 }

interface FlyAnimation {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startTime: number;
  duration: number;
}

const METHOD_COLORS: Record<string, string> = {
  Transit: "#22d3ee",
  "Radial Velocity": "#f472b6",
  Microlensing: "#a78bfa",
  Imaging: "#facc15",
  "Transit Timing Variations": "#fb923c",
  "Eclipse Timing Variations": "#f87171",
  "Orbital Brightness Modulation": "#4ade80",
  "Pulsar Timing": "#34d399",
  Astrometry: "#60a5fa",
  "Pulsation Timing Variations": "#f0abfc",
  "Disk Kinematics": "#94a3b8",
};

export function methodColor(method: string): string {
  return METHOD_COLORS[method] ?? "#94a3b8";
}

export const DISCOVERY_METHODS = Object.keys(METHOD_COLORS);

/**
 * Galactocentric Cartesian coordinates from galactic longitude l, latitude b and
 * distance d (parsecs). Retained for external callers.
 */
export function galacticToCartesian(lDeg: number, bDeg: number, distancePc: number, sunOffsetPc = 8150): THREE.Vector3 {
  const l = (lDeg * Math.PI) / 180;
  const b = (bDeg * Math.PI) / 180;
  const x = distancePc * Math.cos(b) * Math.cos(l);
  const y = distancePc * Math.cos(b) * Math.sin(l);
  const z = distancePc * Math.sin(b);
  return new THREE.Vector3(x + sunOffsetPc, y, z);
}

/**
 * Heliocentric Galactic Cartesian coordinates in Three.js Y-up right-handed frame:
 *   +X -> Galactic Centre (l=0°, b=0°)
 *   +Y -> North Galactic Pole (b=+90°)
 *   -Z -> Galactic rotation (l=+90°, b=0°)
 */
export function heliocentric(lDeg: number, bDeg: number, distancePc: number): THREE.Vector3 {
  const l = (lDeg * Math.PI) / 180;
  const b = (bDeg * Math.PI) / 180;
  return new THREE.Vector3(
    distancePc * Math.cos(b) * Math.cos(l),
    distancePc * Math.sin(b),
    -distancePc * Math.cos(b) * Math.sin(l),
  );
}

export type ScaleMode = "spread" | "nearby" | "log";

/** Radius, in parsecs, inside which the "nearby" mode is strictly linear. */
export const NEARBY_HORIZON_PC = 200;

/** Total radius of the mapped volume, in scene units. */
export const SCENE_EXTENT = 74;

export function distanceToScene(distancePc: number, mode: ScaleMode): number {
  if (mode === "log") {
    const d = clamp(distancePc, 1.3, 12000);
    const t = Math.log10(d / 1.3) / Math.log10(12000 / 1.3);
    return 0.9 + t * SCENE_EXTENT;
  }

  const d = Math.max(distancePc, 0);

  if (mode === "nearby") {
    return 1 + (clamp(d, 0, NEARBY_HORIZON_PC) / NEARBY_HORIZON_PC) * SCENE_EXTENT;
  }

  const SOFTENING_PC = 100;
  const t = Math.asinh(d / SOFTENING_PC) / Math.asinh(12000 / SOFTENING_PC);
  return 1 + clamp(t, 0, 1) * SCENE_EXTENT;
}

/** Whether a world is inside the currently selected radius. */
export function withinScale(distancePc: number | undefined, mode: ScaleMode): boolean {
  if (mode !== "nearby") return true;
  return typeof distancePc === "number" && distancePc > 0 && distancePc <= NEARBY_HORIZON_PC;
}

export class GalaxyView {
  private container: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  /** Attached asynchronously so the OrbitControls chunk is not on the critical path. */
  private controls?: OrbitControls;
  private raf = 0;
  private disposed = false;
  private reduced: boolean;
  private resizeObserver: ResizeObserver;

  private points: THREE.Points | null = null;
  private geometry: THREE.BufferGeometry | null = null;
  private material: THREE.ShaderMaterial | null = null;
  private planets: DerivedPlanet[] = [];
  private idToIndex = new Map<string, number>();
  private galacticCoords: { l: number; b: number }[] = [];
  private positions = new Float32Array(0);
  private colors = new Float32Array(0);
  private sizes = new Float32Array(0);
  private baseSizes = new Float32Array(0);
  private visibility = new Float32Array(0);
  private targetVisibility = new Float32Array(0);
  private highlights = new Float32Array(0);
  private targetHighlights = new Float32Array(0);
  private pickables: Pickable[] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(-10, -10);
  private pointerPx = { x: -1000, y: -1000 };
  /** Where the current press began, so a drag can be told from a click. */
  private pressOrigin: { x: number; y: number } | null = null;

  private sun!: THREE.Group;
  private highlightDot!: THREE.Mesh;
  private selectionRing!: THREE.Line;
  private selectionOuterRing!: THREE.Line;
  private hoverReticle!: THREE.LineSegments;
  private galacticPlane: THREE.Mesh | null = null;
  private galacticCore: THREE.Group | null = null;
  private structure: THREE.Group | null = null;
  private rings: THREE.Group | null = null;
  private surveyCones: THREE.Group | null = null;

  private rulerGroup!: THREE.Group;
  private rulerLine!: THREE.Line;
  private rulerLabel: THREE.Sprite | null = null;
  private rulerTargetIndex = -1;

  private colorMode: ColorMode = "class";
  private sizeMode: SizeMode = "radius";
  private scaleMode: ScaleMode = "spread";
  /** The Milky Way plate and distance rings. Off by default: dots are the data. */
  private galaxyVisible = false;
  private surveyConesVisible = false;
  private distanceRulerVisible = false;
  /** When true the camera orbits the centre of the data instead of the Sun. */
  private centredOnData = false;
  private dataCentroid = new THREE.Vector3();
  private yearFilter = 2026;
  private filterIds: ReadonlySet<string> | null = null;
  private highlightIds: ReadonlySet<string> | null = null;
  private selectedIndex = -1;
  private hoveredIndex = -1;
  private flyAnim: FlyAnimation | null = null;
  private pendingTarget = new THREE.Vector3(0, 0, 0);
  private onHover: ((p: DerivedPlanet | null, event: PointerEvent) => void) | null = null;
  private onSelect: ((p: DerivedPlanet) => void) | null = null;

  constructor(container: HTMLElement, options: GalaxyOptions) {
    this.container = container;
    this.reduced = options.reducedMotion || (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.85));
    const initW = container.clientWidth || 1;
    const initH = container.clientHeight || 1;
    this.renderer.setSize(initW, initH);
    // No tone mapping here: ACES crushes the dim additive points into black.
    this.renderer.toneMapping = THREE.NoToneMapping;
    container.appendChild(this.renderer.domElement);

    this.camera = new THREE.PerspectiveCamera(55, initW / initH, 0.05, 3000);
    // Tilted well off the plane: shallow enough that the Milky Way band reads as
    // a band, steep enough to see the vertical spread of the survey.
    this.camera.position.set(0, 62, 68);

    this.buildStructure();
    this.buildSun();
    this.buildReticles();
    this.buildRuler();

    void import("three/examples/jsm/controls/OrbitControls.js").then(({ OrbitControls }) => {
      if (this.disposed) return;
      this.controls = new OrbitControls(this.camera, this.renderer.domElement);
      this.controls.enableDamping = true;
      this.controls.dampingFactor = 0.06;
      this.controls.rotateSpeed = 0.42;
      this.controls.zoomSpeed = 0.85;
      this.controls.minDistance = 0.6;
      this.controls.maxDistance = 420;
      this.controls.autoRotate = false;
      this.controls.enablePan = true;
      this.controls.target.copy(this.pendingTarget);
      this.controls.addEventListener("start", () => {
        // User interaction immediately interrupts any fly-to transition.
        this.flyAnim = null;
      });
      if (this.centredOnData) this.applyDataCentredFraming();
      else this.controls.update();
    });

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(container);
    if (!container.clientWidth || !container.clientHeight) {
      const settle = new ResizeObserver(() => {
        if (container.clientWidth && container.clientHeight) {
          this.handleResize();
          settle.disconnect();
        }
      });
      settle.observe(container);
    }

    this.renderer.domElement.addEventListener("pointerdown", this.handlePointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.handlePointerUp);
    this.renderer.domElement.addEventListener("pointermove", this.handlePointerMove);
    this.renderer.domElement.addEventListener("pointerleave", this.handlePointerLeave);
    window.addEventListener("resize", this.handleResize);

    this.animate = this.animate.bind(this);
    this.raf = requestAnimationFrame(this.animate);
  }

  // --- Scene construction ---------------------------------------------------

  private toScene = (pc: number): number => distanceToScene(pc, this.scaleMode);

  private buildStructure(): void {
    this.rebuildGalacticScenery();
    this.structure = buildNearbyStars();
    this.scene.add(this.structure);
    this.setGalaxyVisible(this.galaxyVisible);
    this.setSurveyConesVisible(this.surveyConesVisible);
  }

  private rebuildGalacticScenery(): void {
    if (this.galacticPlane) {
      this.scene.remove(this.galacticPlane);
      disposeObjectTree(this.galacticPlane);
    }
    this.galacticPlane = buildGalacticPlane(this.scaleMode, this.toScene);
    this.galacticPlane.visible = this.galaxyVisible;
    this.scene.add(this.galacticPlane);

    if (this.galacticCore) {
      this.scene.remove(this.galacticCore);
      disposeObjectTree(this.galacticCore);
    }
    this.galacticCore = buildGalacticCore(this.scaleMode, this.toScene);
    this.galacticCore.visible = this.galaxyVisible;
    this.scene.add(this.galacticCore);

    if (this.rings) {
      this.scene.remove(this.rings);
      disposeObjectTree(this.rings);
    }
    this.rings = buildDistanceRings(this.scaleMode, this.toScene);
    this.rings.visible = this.galaxyVisible;
    this.scene.add(this.rings);

    if (this.surveyCones) {
      this.scene.remove(this.surveyCones);
      disposeObjectTree(this.surveyCones);
    }
    this.surveyCones = buildSurveyCones(this.scaleMode, this.toScene);
    this.surveyCones.visible = this.surveyConesVisible;
    this.scene.add(this.surveyCones);
  }

  /** The Sun sits at the origin — it is the coordinate system, not a data point. */
  private buildSun(): void {
    const group = new THREE.Group();
    group.name = "sun";
    const solDot = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0xfff6d5 }),
    );
    group.add(solDot);
    const label = makeLabel("Sol", "rgba(255,246,213,0.95)", 1.0);
    label.position.set(0, 1.5, 0);
    label.name = "sol-label";
    group.add(label);
    this.sun = group;
    this.scene.add(group);
  }

  private buildReticles(): void {
    // Selected planet marker + pulsing double ring.
    this.highlightDot = new THREE.Mesh(
      new THREE.SphereGeometry(0.45, 16, 16),
      new THREE.MeshBasicMaterial({ color: 0x00f3ff, transparent: true, opacity: 0.95 }),
    );
    this.highlightDot.visible = false;
    this.scene.add(this.highlightDot);

    const makeCircle = (radius: number, segs: number, color: number, opacity: number) => {
      const pts: THREE.Vector3[] = [];
      for (let i = 0; i <= segs; i += 1) {
        const a = (i / segs) * Math.PI * 2;
        pts.push(new THREE.Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      return new THREE.Line(geo, new THREE.LineBasicMaterial({
        color, transparent: true, opacity, depthWrite: false, depthTest: false,
      }));
    };

    this.selectionRing = makeCircle(1, 64, 0x00f3ff, 0.9);
    this.selectionRing.visible = false;
    this.selectionRing.renderOrder = 20;
    this.scene.add(this.selectionRing);

    this.selectionOuterRing = makeCircle(1.45, 64, 0x38bdf8, 0.45);
    this.selectionOuterRing.visible = false;
    this.selectionOuterRing.renderOrder = 19;
    this.scene.add(this.selectionOuterRing);

    // Hover crosshair reticle (circle + 4 short ticks).
    const hoverVerts: number[] = [];
    const r = 1;
    const segs = 36;
    for (let i = 0; i < segs; i += 1) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      hoverVerts.push(Math.cos(a0) * r, Math.sin(a0) * r, 0, Math.cos(a1) * r, Math.sin(a1) * r, 0);
    }
    for (const a of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) {
      hoverVerts.push(
        Math.cos(a) * 1.15, Math.sin(a) * 1.15, 0,
        Math.cos(a) * 1.65, Math.sin(a) * 1.65, 0,
      );
    }
    const hoverGeo = new THREE.BufferGeometry();
    hoverGeo.setAttribute("position", new THREE.Float32BufferAttribute(hoverVerts, 3));
    this.hoverReticle = new THREE.LineSegments(
      hoverGeo,
      new THREE.LineBasicMaterial({
        color: 0xffffff, transparent: true, opacity: 0.72, depthWrite: false, depthTest: false,
      }),
    );
    this.hoverReticle.visible = false;
    this.hoverReticle.renderOrder = 18;
    this.scene.add(this.hoverReticle);
  }

  private buildRuler(): void {
    this.rulerGroup = new THREE.Group();
    this.rulerGroup.name = "distance-ruler";
    this.rulerGroup.visible = false;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0], 3));
    const mat = new THREE.LineBasicMaterial({
      color: 0xfacc15,
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      depthTest: false,
    });
    this.rulerLine = new THREE.Line(geo, mat);
    this.rulerLine.renderOrder = 15;
    this.rulerGroup.add(this.rulerLine);
    this.scene.add(this.rulerGroup);
  }

  private updateRuler(): void {
    const idx = this.selectedIndex >= 0 ? this.selectedIndex : this.hoveredIndex;
    if (!this.distanceRulerVisible || idx < 0 || !this.pickables[idx]) {
      this.rulerGroup.visible = false;
      return;
    }

    const p = this.planets[idx];
    const targetPos = this.pickables[idx].position;
    this.rulerGroup.visible = true;

    const posAttr = this.rulerLine.geometry.getAttribute("position") as THREE.BufferAttribute;
    posAttr.setXYZ(0, 0, 0, 0);
    posAttr.setXYZ(1, targetPos.x, targetPos.y, targetPos.z);
    posAttr.needsUpdate = true;

    if (idx !== this.rulerTargetIndex) {
      this.rulerTargetIndex = idx;
      if (this.rulerLabel) {
        this.rulerGroup.remove(this.rulerLabel);
        this.rulerLabel.material.map?.dispose();
        this.rulerLabel.material.dispose();
        this.rulerLabel = null;
      }
      const distPc = p.planet.sy_dist;
      const text = typeof distPc === "number" && Number.isFinite(distPc)
        ? `${formatDistance(distPc)} · ${formatLightYears(distPc)}`
        : "distance unknown";
      this.rulerLabel = makeLabel(text, "rgba(254,240,138,0.95)", 0.92);
      this.rulerLabel.renderOrder = 16;
      this.rulerGroup.add(this.rulerLabel);
    }

    if (this.rulerLabel) {
      this.rulerLabel.position.copy(targetPos).multiplyScalar(0.5);
      this.rulerLabel.position.y += 1.4;
    }
  }

  setPlanets(planets: DerivedPlanet[]): void {
    this.planets = planets;
    const n = planets.length;

    if (this.points) {
      this.scene.remove(this.points);
      this.geometry?.dispose();
      this.material?.dispose();
      this.points = null;
    }

    this.idToIndex.clear();
    this.galacticCoords = new Array(n);
    this.positions = new Float32Array(n * 3);
    this.colors = new Float32Array(n * 3);
    this.sizes = new Float32Array(n);
    this.baseSizes = new Float32Array(n);
    this.visibility = new Float32Array(n);
    this.targetVisibility = new Float32Array(n);
    this.highlights = new Float32Array(n);
    this.targetHighlights = new Float32Array(n);
    this.pickables = new Array(n);

    const radiusExtent = extent(planets.map((p) => p.radiusEarth));
    const massExtent = extent(planets.map((p) => p.massEarth));
    const distExtent = extent(planets.map((p) => p.planet.sy_dist ?? null));
    const yearExtent = extent(planets.map((p) => p.planet.disc_year));

    for (let i = 0; i < n; i += 1) {
      const p = planets[i];
      this.idToIndex.set(p.id, i);

      // Transform J2000 equatorial (RA, Dec) -> true Galactic (l, b).
      const ra = Number.isFinite(p.planet.ra) ? (p.planet.ra as number) : 0;
      const dec = Number.isFinite(p.planet.dec) ? (p.planet.dec as number) : 0;
      const gal = equatorialToGalactic(ra, dec);
      this.galacticCoords[i] = gal;

      const dist = p.planet.sy_dist ?? 100;
      const pos = heliocentric(gal.l, gal.b, distanceToScene(dist, this.scaleMode));
      this.positions[i * 3] = pos.x;
      this.positions[i * 3 + 1] = pos.y;
      this.positions[i * 3 + 2] = pos.z;
      this.pickables[i] = { index: i, position: pos };

      this.baseSizes[i] = this.sizeFor(p, { radiusExtent, massExtent, distExtent, yearExtent });

      const vis = this.isPlanetVisible(p) ? 1 : 0;
      this.visibility[i] = vis;
      this.targetVisibility[i] = vis;

      const hl = this.highlightValueFor(p.id);
      this.highlights[i] = hl;
      this.targetHighlights[i] = hl;
    }

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
    this.geometry.setAttribute("color", new THREE.BufferAttribute(this.colors, 3));
    this.geometry.setAttribute("size", new THREE.BufferAttribute(this.sizes, 1));
    this.geometry.setAttribute("visibility", new THREE.BufferAttribute(this.visibility, 1));
    this.geometry.setAttribute("highlight", new THREE.BufferAttribute(this.highlights, 1));

    const h = this.container.clientHeight || 800;
    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uScale: { value: h * 0.2 },
        uPixelRatio: { value: this.renderer.getPixelRatio() },
        uHasBrush: { value: this.highlightIds !== null && this.highlightIds.size > 0 ? 1 : 0 },
      },
      vertexShader: `
        attribute float size;
        attribute float visibility;
        attribute float highlight;
        varying vec3 vColor;
        varying float vVisibility;
        varying float vHighlight;
        uniform float uScale;
        uniform float uHasBrush;
        void main() {
          vColor = color;
          vVisibility = visibility;
          vHighlight = highlight;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          float hlSize = mix(1.0, highlight > 1.0 ? 1.55 : 0.72, uHasBrush);
          gl_PointSize = size * hlSize * (uScale / max(-mv.z, 0.001));
          gl_PointSize = clamp(gl_PointSize, 2.2, 56.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: `
        varying vec3 vColor;
        varying float vVisibility;
        varying float vHighlight;
        uniform float uHasBrush;
        void main() {
          if (vVisibility < 0.02) discard;
          vec2 d = gl_PointCoord - vec2(0.5);
          float dist = length(d) * 2.0;
          if (dist > 0.98) discard;
          // Pure analytical circular bloom (core + wide radial glow) rendered directly
          // without UnrealBloomPass's separable box-kernel halos or OutputPass sRGB
          // tail lift / alpha flattening.
          float core = exp(-dist * dist * 13.5);
          float innerGlow = exp(-dist * dist * 4.2) * 0.55;
          float haloBase = 1.0 - smoothstep(0.0, 0.96, dist);
          float halo = haloBase * haloBase * haloBase * 0.34;
          float edgeFade = 1.0 - smoothstep(0.70, 0.97, dist);
          float energy = (core + innerGlow + halo) * edgeFade;
          float alphaMul = vVisibility * mix(1.0, vHighlight, uHasBrush);
          vec3 col = mix(vColor, vColor * 1.45 + vec3(0.28), core * (vHighlight > 1.1 ? 1.15 : 0.82));
          if (uHasBrush > 0.5 && vHighlight > 1.1) {
            col *= 1.3;
          }
          float finalAlpha = clamp(energy * 1.15, 0.0, 1.0) * clamp(alphaMul, 0.0, 1.0);
          gl_FragColor = vec4(col * finalAlpha * 1.35, finalAlpha);
        }
      `,
      vertexColors: true,
    });

    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.name = "exoplanets";
    this.scene.add(this.points);

    this.dataCentroid = this.centroidOf(this.positions);
    this.selectedIndex = -1;
    this.hoveredIndex = -1;
    this.rulerTargetIndex = -1;
    this.highlightDot.visible = false;
    this.selectionRing.visible = false;
    this.selectionOuterRing.visible = false;
    this.hoverReticle.visible = false;
    this.updateRuler();

    this.applyColors();
    this.applySizes();
    if (this.centredOnData) this.applyDataCentredFraming();
  }

  private isPlanetVisible(p: DerivedPlanet): boolean {
    if (p.planet.disc_year > this.yearFilter) return false;
    if (!withinScale(p.planet.sy_dist, this.scaleMode)) return false;
    if (this.filterIds !== null && !this.filterIds.has(p.id)) return false;
    return true;
  }

  private highlightValueFor(id: string): number {
    if (this.highlightIds === null || this.highlightIds.size === 0) return 1.0;
    return this.highlightIds.has(id) ? 1.65 : 0.14;
  }

  private recomputeTargetVisibility(): void {
    if (!this.geometry) return;
    let snapped = false;
    for (let i = 0; i < this.planets.length; i += 1) {
      const target = this.isPlanetVisible(this.planets[i]) ? 1 : 0;
      this.targetVisibility[i] = target;
      if (this.reduced && this.visibility[i] !== target) {
        this.visibility[i] = target;
        snapped = true;
      }
    }
    if (snapped) {
      (this.geometry.getAttribute("visibility") as THREE.BufferAttribute).needsUpdate = true;
    }
  }

  /**
   * Attribute-only filter update — hides/reveals planets in-place without
   * rebuilding GPU BufferGeometry or ShaderMaterial.
   */
  setFilterIds(ids: ReadonlySet<string> | null): void {
    this.filterIds = ids;
    this.recomputeTargetVisibility();
    // Clear hover if the hovered planet is now filtered out.
    if (this.hoveredIndex >= 0 && this.targetVisibility[this.hoveredIndex] < 0.5) {
      this.hoveredIndex = -1;
      this.hoverReticle.visible = false;
      this.onHover?.(null, null as unknown as PointerEvent);
    }
  }

  /**
   * Attribute-only brush/highlight update — dims non-matching planets and boosts
   * brushed matches without rebuilding GPU BufferGeometry or ShaderMaterial.
   */
  setHighlightIds(ids: ReadonlySet<string> | null): void {
    this.highlightIds = ids;
    if (!this.geometry || !this.material) return;
    const hasBrush = ids !== null && ids.size > 0;
    this.material.uniforms.uHasBrush.value = hasBrush ? 1 : 0;
    const attr = this.geometry.getAttribute("highlight") as THREE.BufferAttribute;
    for (let i = 0; i < this.planets.length; i += 1) {
      const val = this.highlightValueFor(this.planets[i].id);
      this.targetHighlights[i] = val;
      this.highlights[i] = val;
    }
    attr.needsUpdate = true;
  }

  /** Mean position of the data — used only for the "centre on data" frame. */
  private centroidOf(positions: Float32Array): THREE.Vector3 {
    const out = new THREE.Vector3();
    const count = positions.length / 3;
    if (!count) return out;
    for (let i = 0; i < count; i += 1) {
      out.x += positions[i * 3];
      out.y += positions[i * 3 + 1];
      out.z += positions[i * 3 + 2];
    }
    return out.multiplyScalar(1 / count);
  }

  private sizeFor(p: DerivedPlanet, extents: Record<string, [number, number]>): number {
    const norm = (v: number | null, [lo, hi]: [number, number]) => {
      if (v === null || !Number.isFinite(v)) return 0.25;
      if (hi <= lo) return 0.5;
      return clamp(
        (Math.log10(Math.max(v, 1e-4)) - Math.log10(Math.max(lo, 1e-4))) /
          (Math.log10(Math.max(hi, 1e-3)) - Math.log10(Math.max(lo, 1e-4))),
        0,
        1,
      );
    };
    let t: number;
    switch (this.sizeMode) {
      case "radius": t = norm(p.radiusEarth, extents.radiusExtent); break;
      case "mass": t = norm(p.massEarth, extents.massExtent); break;
      case "distance": t = norm(p.planet.sy_dist ?? null, extents.distExtent); break;
      case "year":
        t = extents.yearExtent[1] > extents.yearExtent[0]
          ? clamp((p.planet.disc_year - extents.yearExtent[0]) / (extents.yearExtent[1] - extents.yearExtent[0]), 0, 1)
          : 0.5;
        break;
      default: t = 0.5;
    }
    return 0.16 + t * 0.62;
  }

  setColorMode(mode: ColorMode): void {
    this.colorMode = mode;
    this.applyColors();
  }

  /** Switches the distance projection and updates GPU positions in-place. */
  setScaleMode(mode: ScaleMode): void {
    if (this.scaleMode === mode) return;
    this.scaleMode = mode;
    if (this.geometry) {
      for (let i = 0; i < this.planets.length; i += 1) {
        const p = this.planets[i];
        const gal = this.galacticCoords[i];
        const pos = heliocentric(gal.l, gal.b, distanceToScene(p.planet.sy_dist ?? 100, this.scaleMode));
        this.positions[i * 3] = pos.x;
        this.positions[i * 3 + 1] = pos.y;
        this.positions[i * 3 + 2] = pos.z;
        this.pickables[i].position.copy(pos);
      }
      (this.geometry.getAttribute("position") as THREE.BufferAttribute).needsUpdate = true;
      this.dataCentroid = this.centroidOf(this.positions);
      this.recomputeTargetVisibility();
    }
    this.rebuildGalacticScenery();
    this.clearFocus();
  }

  get scaleModeValue(): ScaleMode { return this.scaleMode; }
  get galaxyVisibleValue(): boolean { return this.galaxyVisible; }
  get surveyConesVisibleValue(): boolean { return this.surveyConesVisible; }
  get distanceRulerVisibleValue(): boolean { return this.distanceRulerVisible; }
  get centredOnDataValue(): boolean { return this.centredOnData; }

  /** Show or hide the Milky Way spiral disc, Sgr A* core, nearby stars, and distance rings. */
  setGalaxyVisible(visible: boolean): void {
    this.galaxyVisible = visible;
    if (this.structure) this.structure.visible = visible;
    if (this.rings) this.rings.visible = visible;
    if (this.galacticPlane) this.galacticPlane.visible = visible;
    if (this.galacticCore) this.galacticCore.visible = visible;
  }

  /** Show or hide 3D observational survey cones (Kepler, K2, TESS, OGLE). */
  setSurveyConesVisible(v: boolean): void {
    this.surveyConesVisible = v;
    if (this.surveyCones) this.surveyCones.visible = v;
  }

  /** Show or hide the Sol -> selected/hovered planet distance ruler. */
  setDistanceRulerVisible(v: boolean): void {
    this.distanceRulerVisible = v;
    this.updateRuler();
  }

  /** Re-centre the orbit target between Sol (origin) and the catalogue centroid. */
  setCentredOnData(centred: boolean): void {
    this.centredOnData = centred;
    const target = centred ? this.dataCentroid.clone() : new THREE.Vector3(0, 0, 0);
    if (!this.controls) {
      this.pendingTarget.copy(target);
      return;
    }
    const offset = this.camera.position.clone().sub(this.controls.target);
    if (offset.lengthSq() < 1e-6) offset.set(0, 62, 68);
    this.flyTo(target.clone().add(offset), target, 650);
  }

  private applyDataCentredFraming(): void {
    if (!this.controls) return;
    const target = this.centredOnData ? this.dataCentroid : new THREE.Vector3(0, 0, 0);
    this.controls.target.copy(target);
    this.controls.update();
  }

  setSizeMode(mode: SizeMode): void {
    this.sizeMode = mode;
    const radiusExtent = extent(this.planets.map((p) => p.radiusEarth));
    const massExtent = extent(this.planets.map((p) => p.massEarth));
    const distExtent = extent(this.planets.map((p) => p.planet.sy_dist ?? null));
    const yearExtent = extent(this.planets.map((p) => p.planet.disc_year));
    const extents = { radiusExtent, massExtent, distExtent, yearExtent };
    for (let i = 0; i < this.planets.length; i += 1) {
      this.baseSizes[i] = this.sizeFor(this.planets[i], extents);
    }
    this.applySizes();
  }

  private colorFor(p: DerivedPlanet): THREE.Color {
    switch (this.colorMode) {
      case "temperature":
        return new THREE.Color(temperatureColor(p.equilibriumTemp));
      case "method":
        return new THREE.Color(methodColor(p.planet.discoverymethod));
      case "year": {
        const t = clamp((p.planet.disc_year - 1992) / 34, 0, 1);
        return new THREE.Color().setHSL(0.62 - t * 0.62, 0.85, 0.45 + t * 0.18);
      }
      case "habitability": {
        const t = clamp(p.habitability / 100, 0, 1);
        return t < 0.5
          ? new THREE.Color("#1e3a8a").lerp(new THREE.Color("#facc15"), t * 2)
          : new THREE.Color("#facc15").lerp(new THREE.Color("#22c55e"), (t - 0.5) * 2);
      }
      default:
        return new THREE.Color(CLASS_COLORS[p.cls as PlanetClass] ?? "#64748b");
    }
  }

  private applyColors(): void {
    if (!this.geometry) return;
    const attr = this.geometry.getAttribute("color") as THREE.BufferAttribute;
    const c = new THREE.Color();
    for (let i = 0; i < this.planets.length; i += 1) {
      c.copy(this.colorFor(this.planets[i]));
      const boost = 1 + clamp(this.planets[i].habitability / 100, 0, 1) * 0.48;
      this.colors[i * 3] = clamp(c.r * boost, 0, 1);
      this.colors[i * 3 + 1] = clamp(c.g * boost, 0, 1);
      this.colors[i * 3 + 2] = clamp(c.b * boost, 0, 1);
    }
    attr.needsUpdate = true;
  }

  private applySizes(): void {
    if (!this.geometry) return;
    const attr = this.geometry.getAttribute("size") as THREE.BufferAttribute;
    for (let i = 0; i < this.planets.length; i += 1) this.sizes[i] = this.baseSizes[i];
    attr.needsUpdate = true;
  }

  // --- Timeline -------------------------------------------------------------

  setYear(year: number): void {
    this.yearFilter = year;
    this.recomputeTargetVisibility();
  }

  // --- Camera control & fly-to ----------------------------------------------

  private flyTo(endPos: THREE.Vector3, endTarget: THREE.Vector3, duration = 900): void {
    if (this.reduced || !this.controls) {
      this.flyAnim = null;
      this.camera.position.copy(endPos);
      this.pendingTarget.copy(endTarget);
      if (this.controls) {
        this.controls.target.copy(endTarget);
        this.controls.update();
      }
      return;
    }
    this.flyAnim = {
      startPos: this.camera.position.clone(),
      endPos: endPos.clone(),
      startTarget: this.controls.target.clone(),
      endTarget: endTarget.clone(),
      startTime: performance.now(),
      duration,
    };
  }

  getCameraState(): CameraState {
    const target = this.controls?.target ?? this.pendingTarget;
    return {
      pos: [
        +this.camera.position.x.toFixed(3),
        +this.camera.position.y.toFixed(3),
        +this.camera.position.z.toFixed(3),
      ],
      target: [
        +target.x.toFixed(3),
        +target.y.toFixed(3),
        +target.z.toFixed(3),
      ],
    };
  }

  setCameraState(pos: [number, number, number], target: [number, number, number]): void {
    this.flyAnim = null;
    this.camera.position.set(pos[0], pos[1], pos[2]);
    this.pendingTarget.set(target[0], target[1], target[2]);
    if (this.controls) {
      this.controls.target.set(target[0], target[1], target[2]);
      this.controls.update();
    }
  }

  /**
   * Smoothly frames a Galactic longitude/latitude direction (e.g., Kepler
   * Cygnus beam l=76.3°, b=13.5° or OGLE Bulge l=0°, b=-3°).
   */
  focusGalacticDirection(lDeg: number, bDeg: number, distancePc = 1400): void {
    const dir = galacticDirection(lDeg, bDeg).normalize();
    const reach = distanceToScene(distancePc, this.scaleMode);
    const target = dir.clone().multiplyScalar(reach * 0.42);
    // Stand off to the side and slightly above the beam so Sol and the cone read clearly.
    const up = Math.abs(dir.y) > 0.85 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const side = new THREE.Vector3().crossVectors(dir, up).normalize();
    const camPos = dir.clone().multiplyScalar(-reach * 0.35)
      .addScaledVector(side, reach * 1.15)
      .addScaledVector(up, reach * 0.58);
    this.flyTo(camPos, target, 1050);
  }

  // --- Interaction ----------------------------------------------------------

  onHoverChange(cb: (p: DerivedPlanet | null, event: PointerEvent) => void): void { this.onHover = cb; }
  onSelectPlanet(cb: (p: DerivedPlanet) => void): void { this.onSelect = cb; }

  /**
   * Focus a planet by index or planet id string; pass `null` to clear focus.
   */
  focusPlanet(target: number | string | null, fly = true): void {
    if (target === null) {
      this.clearFocus();
      return;
    }
    const index = typeof target === "number" ? target : (this.idToIndex.get(target) ?? -1);
    const pick = this.pickables[index];
    if (!pick) return;

    this.selectedIndex = index;
    this.highlightDot.visible = true;
    this.highlightDot.position.copy(pick.position);
    this.selectionRing.visible = true;
    this.selectionRing.position.copy(pick.position);
    this.selectionRing.lookAt(this.camera.position);
    this.selectionOuterRing.visible = true;
    this.selectionOuterRing.position.copy(pick.position);
    this.selectionOuterRing.lookAt(this.camera.position);
    this.updateRuler();

    if (fly) {
      const curTarget = this.controls?.target ?? this.pendingTarget;
      const dir = this.camera.position.clone().sub(curTarget).normalize();
      if (dir.lengthSq() < 0.001) dir.set(0, 0.4, 1).normalize();
      const endPos = pick.position.clone().add(dir.multiplyScalar(8.5));
      this.flyTo(endPos, pick.position, 900);
    }
  }

  clearFocus(): void {
    this.selectedIndex = -1;
    this.rulerTargetIndex = -1;
    this.highlightDot.visible = false;
    this.selectionRing.visible = false;
    this.selectionOuterRing.visible = false;
    this.updateRuler();
  }

  private updatePointer(event: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerPx.x = event.clientX - rect.left;
    this.pointerPx.y = event.clientY - rect.top;
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  private handlePointerMove = (event: PointerEvent): void => {
    this.updatePointer(event);
    if (!this.points) return;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    const camDist = this.camera.position.distanceTo(this.controls?.target ?? this.pendingTarget);
    this.raycaster.params.Points = { threshold: Math.max(2.6, camDist * 0.025) };
    const hits = this.raycaster.intersectObject(this.points, false);

    // Rank candidate hits strictly by 2D screen-space pixel distance to the cursor.
    const w = this.renderer.domElement.clientWidth || 1;
    const h = this.renderer.domElement.clientHeight || 1;
    const proj = new THREE.Vector3();
    let bestIndex = -1;
    let bestDistSq = PICK_RADIUS_PX * PICK_RADIUS_PX;

    for (const hit of hits) {
      const i = hit.index ?? -1;
      if (i < 0 || this.targetVisibility[i] < 0.5 || this.visibility[i] < 0.2) continue;
      proj.copy(this.pickables[i].position).project(this.camera);
      if (proj.z < -1 || proj.z > 1) continue;
      const sx = (proj.x * 0.5 + 0.5) * w;
      const sy = (-proj.y * 0.5 + 0.5) * h;
      const dx = sx - this.pointerPx.x;
      const dy = sy - this.pointerPx.y;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestIndex = i;
      }
    }

    if (bestIndex !== this.hoveredIndex) {
      this.hoveredIndex = bestIndex;
      this.renderer.domElement.style.cursor = bestIndex >= 0 ? "pointer" : "grab";
      if (bestIndex >= 0) {
        this.hoverReticle.visible = true;
        this.hoverReticle.position.copy(this.pickables[bestIndex].position);
      } else {
        this.hoverReticle.visible = false;
      }
      this.updateRuler();
      this.onHover?.(bestIndex >= 0 ? this.planets[bestIndex] : null, event);
    } else if (bestIndex >= 0) {
      this.onHover?.(this.planets[bestIndex], event);
    }
  };

  private handlePointerLeave = (): void => {
    this.hoveredIndex = -1;
    this.hoverReticle.visible = false;
    this.updateRuler();
    this.onHover?.(null, null as unknown as PointerEvent);
  };

  private handlePointerDown = (event: PointerEvent): void => {
    this.pressOrigin = { x: event.clientX, y: event.clientY };
  };

  private handlePointerUp = (event: PointerEvent): void => {
    const origin = this.pressOrigin;
    this.pressOrigin = null;
    if (!origin) return;
    const travel = Math.hypot(event.clientX - origin.x, event.clientY - origin.y);
    if (travel > CLICK_SLOP_PX) return;
    if (this.hoveredIndex >= 0) {
      this.focusPlanet(this.hoveredIndex, false);
      this.onSelect?.(this.planets[this.hoveredIndex]);
    }
  };

  // --- Loop -----------------------------------------------------------------

  private handleResize = (): void => {
    if (this.disposed || !this.container.clientWidth || !this.container.clientHeight) return;
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    if (this.material) this.material.uniforms.uScale.value = h * 0.2;
  };

  private animate(now: number): void {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.animate);

    // Smooth cubic ease-out fly-to transition.
    if (this.flyAnim && this.controls) {
      const t = clamp((now - this.flyAnim.startTime) / this.flyAnim.duration, 0, 1);
      const ease = 1 - Math.pow(1 - t, 3);
      this.camera.position.lerpVectors(this.flyAnim.startPos, this.flyAnim.endPos, ease);
      this.controls.target.lerpVectors(this.flyAnim.startTarget, this.flyAnim.endTarget, ease);
      if (t >= 1) this.flyAnim = null;
    }

    // Ease visibility smoothly (timeline scrub & attribute filters).
    if (this.geometry) {
      let changed = false;
      const attr = this.geometry.getAttribute("visibility") as THREE.BufferAttribute;
      for (let i = 0; i < this.visibility.length; i += 1) {
        const diff = this.targetVisibility[i] - this.visibility[i];
        if (Math.abs(diff) > 0.002) {
          this.visibility[i] += this.reduced ? diff : diff * 0.18;
          changed = true;
        } else if (diff !== 0) {
          this.visibility[i] = this.targetVisibility[i];
          changed = true;
        }
      }
      if (changed) attr.needsUpdate = true;
    }

    // Selection reticle pulse (scaled cleanly relative to camera distance).
    if (this.selectedIndex >= 0 && this.selectionRing.visible) {
      const dist = this.camera.position.distanceTo(this.selectionRing.position);
      const baseScale = Math.max(0.55, dist * 0.022);
      const pulse = this.reduced ? 1 : 1 + Math.sin(now * 0.0032) * 0.14;
      this.selectionRing.lookAt(this.camera.position);
      this.selectionRing.scale.setScalar(baseScale * pulse);
      (this.selectionRing.material as THREE.LineBasicMaterial).opacity =
        this.reduced ? 0.85 : 0.65 + Math.sin(now * 0.0032) * 0.25;

      this.selectionOuterRing.lookAt(this.camera.position);
      this.selectionOuterRing.scale.setScalar(baseScale * (this.reduced ? 1.05 : 1 + Math.sin(now * 0.0032 - 0.8) * 0.22));
      (this.selectionOuterRing.material as THREE.LineBasicMaterial).opacity =
        this.reduced ? 0.4 : 0.28 + Math.sin(now * 0.0032 - 0.8) * 0.18;
    }

    // Hover reticle billboard + gentle scale proportional to camera distance.
    if (this.hoveredIndex >= 0 && this.hoverReticle.visible) {
      const dist = this.camera.position.distanceTo(this.hoverReticle.position);
      this.hoverReticle.lookAt(this.camera.position);
      this.hoverReticle.scale.setScalar(Math.max(0.45, dist * 0.017));
    }

    this.controls?.update();
    this.renderer.render(this.scene, this.camera);
  }

  // --- Lifecycle ------------------------------------------------------------

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    window.removeEventListener("resize", this.handleResize);
    this.renderer.domElement.removeEventListener("pointerdown", this.handlePointerDown);
    this.renderer.domElement.removeEventListener("pointerup", this.handlePointerUp);
    this.renderer.domElement.removeEventListener("pointermove", this.handlePointerMove);
    this.renderer.domElement.removeEventListener("pointerleave", this.handlePointerLeave);
    this.controls?.dispose();
    disposeObjectTree(this.scene);
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  get cameraPosition(): THREE.Vector3 { return this.camera.position; }
  get colorModeValue(): ColorMode { return this.colorMode; }
  get sizeModeValue(): SizeMode { return this.sizeMode; }

  /** Called when the galaxy view becomes visible again after a hidden tab. */
  resizeIfNeeded(): void { this.handleResize(); }

  /** Diagnostics: how much of the catalogue is genuinely on screen right now. */
  debugState(): unknown {
    this.camera.updateMatrixWorld();
    const frustum = new THREE.Frustum();
    const matrix = new THREE.Matrix4().multiplyMatrices(
      this.camera.projectionMatrix,
      this.camera.matrixWorldInverse,
    );
    frustum.setFromProjectionMatrix(matrix);
    let inFrustum = 0;
    let minSize = Infinity;
    let maxSize = 0;
    for (let i = 0; i < this.planets.length; i += 1) {
      const point = this.pickables[i]?.position;
      if (!point) continue;
      if (frustum.containsPoint(point)) inFrustum += 1;
    }
    for (const size of this.sizes) {
      if (size < minSize) minSize = size;
      if (size > maxSize) maxSize = size;
    }
    const canvasHeight = this.container.clientHeight;
    const camDistance = this.camera.position.distanceTo(this.controls?.target ?? this.pendingTarget);
    return {
      camera: this.camera.position.toArray().map((v) => +v.toFixed(2)),
      target: (this.controls?.target ?? this.pendingTarget).toArray().map((v) => +v.toFixed(2)),
      camDistance: +camDistance.toFixed(2),
      fov: this.camera.fov,
      inFrustum,
      total: this.planets.length,
      filteredCount: this.filterIds ? this.filterIds.size : this.planets.length,
      highlightedCount: this.highlightIds ? this.highlightIds.size : 0,
      sizeRange: [+minSize.toFixed(3), +maxSize.toFixed(3)],
      uScale: this.material?.uniforms.uScale.value,
      samplePixelSize: +((3 * (this.material?.uniforms.uScale.value ?? 0)) / Math.max(camDistance, 0.001)).toFixed(2),
      radialStats: this.sampleExtent(),
      projection: this.projectionStats(),
      angular: this.angularStats(),
      scaleMode: this.scaleMode,
      ringsPresent: !!this.rings,
      structurePresent: !!this.structure,
      surveyConesVisible: this.surveyConesVisible,
      distanceRulerVisible: this.distanceRulerVisible,
      bloomActive: false,
      analyticalGlow: true,
      structureChildren: this.structure?.children.map((c) => c.name || c.type),
      canvasHeight,
    };
  }

  private projectionStats(): Record<string, number> {
    this.camera.updateMatrixWorld();
    this.camera.updateProjectionMatrix();
    let onScreen = 0;
    let behind = 0;
    let nearMiss = 0;
    const ndcX: number[] = [];
    const v = new THREE.Vector3();
    for (const pick of this.pickables) {
      v.copy(pick.position).project(this.camera);
      if (v.z > 1 || v.z < -1) { behind += 1; continue; }
      if (Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1) {
        onScreen += 1;
        ndcX.push(v.x);
      } else if (Math.abs(v.x) <= 3 && Math.abs(v.y) <= 3) {
        nearMiss += 1;
      }
    }
    ndcX.sort((a, b) => a - b);
    const q = (p: number) => +(ndcX[Math.floor(ndcX.length * p)] ?? 0).toFixed(2);
    const buckets = [0, 0, 0, 0, 0];
    for (const x of ndcX) buckets[Math.min(4, Math.floor(((x + 1) / 2) * 5))] += 1;
    return {
      onScreen,
      behind,
      nearMiss,
      ndcQ05: q(0.05), ndcQ25: q(0.25), ndcQ50: q(0.5), ndcQ75: q(0.75), ndcQ95: q(0.95),
      screenSpread: +(q(0.95) - q(0.05)).toFixed(2),
      columnHistogram: buckets.join("|") as unknown as number,
    };
  }

  private angularStats(): Record<string, number> {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion).normalize();
    const toPoint = new THREE.Vector3();
    let within30 = 0; let within60 = 0; let within90 = 0; let behind = 0;
    let minAngle = 999; let total = 0;
    for (const pick of this.pickables) {
      toPoint.copy(pick.position).sub(this.camera.position);
      const len = toPoint.length();
      if (len < 1e-6) continue;
      total += 1;
      const cos = toPoint.divideScalar(len).dot(forward);
      if (cos < 0) { behind += 1; continue; }
      const angle = THREE.MathUtils.radToDeg(Math.acos(Math.min(cos, 1)));
      if (angle < minAngle) minAngle = angle;
      if (angle <= 30) within30 += 1;
      else if (angle <= 60) within60 += 1;
      else if (angle <= 90) within90 += 1;
    }
    return { total, within30, within60, within90, behindCamera: behind, minAngleDeg: +minAngle.toFixed(2) };
  }

  private sampleExtent(): number[] {
    if (!this.positions.length) return [];
    const radii: number[] = [];
    const ys: number[] = [];
    for (let i = 0; i < this.positions.length; i += 3) {
      radii.push(Math.hypot(this.positions[i], this.positions[i + 1], this.positions[i + 2]));
      ys.push(Math.abs(this.positions[i + 1]));
    }
    radii.sort((a, b) => a - b);
    ys.sort((a, b) => a - b);
    const q = (arr: number[], p: number) => +(arr[Math.floor(arr.length * p)] ?? 0).toFixed(2);
    const within = (limit: number) => radii.filter((r) => r <= limit).length;
    return [
      q(radii, 0.05), q(radii, 0.25), q(radii, 0.5), q(radii, 0.75), q(radii, 0.95), q(radii, 0.999),
      within(10), within(20), within(40), within(60), within(74),
      q(ys, 0.5), q(ys, 0.95),
    ];
  }
}

function extent(values: (number | null)[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v === null || !Number.isFinite(v) || v <= 0) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo === hi) return [1, 10];
  return [lo, hi];
}
