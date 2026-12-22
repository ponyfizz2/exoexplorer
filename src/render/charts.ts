/**
 * ANALYTICS & SCIENTIFIC VISUALIZATIONS.
 *
 * Rendering strategy: 6,366 points is too many DOM nodes for SVG, and too pretty
 * to be left to a blurry canvas. So every scatter chart is a crisp SVG axes/grid
 * layer sitting on top of a device-pixel-ratio-aware canvas for the data itself.
 * Tens of elements, thousands of marks, sharp on retina, and smooth on updates.
 *
 * Scatter charts share one interaction model: hover to probe, drag to brush-zoom
 * (and emit linked-brush IDs for 3D Galaxy highlighting), double-click to reset.
 * Also exports DPR-aware `renderTransitCurve` and SVG `renderCompareVisual`.
 */

import type { DerivedPlanet } from "../lib/types";
import { CLASS_COLORS, PLANET_CLASSES, massFromRadius, transitDepthPpm } from "../lib/astronomy";
import { clamp } from "../lib/utils";
import { methodColor, type ColorMode } from "../render/galaxy";

export type { ColorMode };

type Scale = (value: number) => number;

interface ScaleSpec {
  type: "linear" | "log";
  domain: [number, number];
  range: [number, number];
  nice?: boolean;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const MONO_FONT = '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace';
const AU_IN_SOLAR_RADII = 215.032;

const escapeText = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));

function makeScale(spec: ScaleSpec): Scale {
  let [d0, d1] = spec.domain;
  if (!Number.isFinite(d0) || !Number.isFinite(d1) || d0 === d1) { d0 = 0; d1 = 1; }
  const [r0, r1] = spec.range;
  if (spec.type === "log") {
    const a = Math.log10(Math.max(d0, 1e-6));
    const b = Math.log10(Math.max(d1, 1e-5));
    const span = b - a || 1;
    return (v: number) => r0 + ((Math.log10(Math.max(v, 1e-6)) - a) / span) * (r1 - r0);
  }
  if (spec.nice && d1 > d0) { d1 = niceCeil(d1); }
  const span = d1 - d0 || 1;
  return (v: number) => r0 + ((v - d0) / span) * (r1 - r0);
}

function niceCeil(v: number): number {
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const n = v / base;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * base;
}

function ticksFor(spec: ScaleSpec, count = 6): number[] {
  if (spec.type === "log") {
    const out: number[] = [];
    const lo = Math.floor(Math.log10(Math.max(spec.domain[0], 1e-6)));
    const hi = Math.ceil(Math.log10(Math.max(spec.domain[1], 1e-5)));
    for (let e = lo; e <= hi; e += 1) {
      const v = Math.pow(10, e);
      if (v >= spec.domain[0] && v <= spec.domain[1]) out.push(v);
    }
    return out;
  }
  const [d0, d1] = spec.domain;
  const span = d1 - d0;
  if (!Number.isFinite(span) || span <= 0) return [d0];
  const raw = span / count;
  const exp = Math.floor(Math.log10(raw));
  const base = Math.pow(10, exp);
  const norm = raw / base;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * base;
  const out: number[] = [];
  for (let v = Math.ceil(d0 / step) * step; v <= d1 + step * 0.001; v += step) {
    out.push(Number(v.toPrecision(12)));
  }
  return out;
}

function fmt(value: number, kind: "int" | "num" | "log" = "num"): string {
  if (!Number.isFinite(value)) return "—";
  if (kind === "int") return Math.round(value).toLocaleString("en-US");
  if (kind === "log") {
    if (value === 0) return "0";
    const abs = Math.abs(value);
    if (abs >= 1e4 || abs < 1e-3) {
      const exp = Math.floor(Math.log10(abs));
      const mant = value / Math.pow(10, exp);
      return `${mant.toFixed(mant % 1 === 0 ? 0 : 1)}×10${sup(exp)}`;
    }
    return abs >= 100 ? value.toFixed(0) : value.toFixed(abs < 1 ? 2 : 1);
  }
  return Math.abs(value) >= 1000 ? value.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(Number(value.toFixed(3)));
}

const SUPERSCRIPTS: Record<string, string> = { "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹" };
const sup = (n: number) => String(n).split("").map((c) => SUPERSCRIPTS[c] ?? c).join("");

/** Draws a dark-backed pill label onto a 2D canvas for crisp readability on data plots. */
function drawCanvasPill(
  g: CanvasRenderingContext2D,
  label: string,
  x: number,
  y: number,
  color: string,
  align: CanvasTextAlign = "left",
  fontSize = 9.5,
  bg = "rgba(4, 6, 15, 0.84)",
): void {
  g.save();
  g.font = `600 ${fontSize}px ${MONO_FONT}`;
  g.textBaseline = "middle";
  g.textAlign = "left";
  const metrics = g.measureText(label);
  const padX = 4;
  const h = fontSize + 5;
  const w = metrics.width + padX * 2;
  const left = align === "right" ? x - w : align === "center" ? x - w / 2 : x;
  const top = y - h / 2;

  g.fillStyle = bg;
  g.beginPath();
  if (typeof g.roundRect === "function") {
    g.roundRect(left, top, w, h, 3);
  } else {
    g.rect(left, top, w, h);
  }
  g.fill();

  g.fillStyle = color;
  g.fillText(label, left + padX, y + 0.5);
  g.restore();
}

/** Empirical/literature Neptunian Desert polygon in [period (days), radius (R_earth)]. */
const NEPTUNIAN_DESERT_POLY: readonly [number, number][] = [
  [0.32, 14.0],
  [0.85, 11.4],
  [1.8, 8.8],
  [3.5, 5.4],
  [2.1, 3.6],
  [1.0, 2.55],
  [0.32, 1.9],
];

const SOLAR_LABEL_PRIORITY: Record<string, number> = {
  Earth: 0,
  Jupiter: 1,
  Saturn: 2,
  Mars: 3,
  Venus: 4,
  Mercury: 5,
  Neptune: 6,
  Uranus: 7,
  Pluto: 8,
};

// --- Chart scaffolding ------------------------------------------------------

export interface AxisSpec {
  key: string;
  label: string;
  scale: ScaleSpec;
  format?: "int" | "num" | "log";
  /** Where the value comes from on a DerivedPlanet. */
  get: (p: DerivedPlanet) => number | null;
}

export interface ChartHandle {
  render: (planets: DerivedPlanet[]) => void;
  destroy: () => void;
  /** Currently brushed subset, or null when unzoomed. */
  filtered: () => DerivedPlanet[] | null;
  onBrushChange: (cb: (subset: DerivedPlanet[] | null) => void) => void;
  setShowRefBands: (show: boolean) => void;
  setSolarOverlay: (worlds: DerivedPlanet[] | undefined) => void;
  clearBrush: () => void;
}

export interface ChartOptions extends AxisSpec {
  colorBy?: (p: DerivedPlanet) => string;
  xAxis: AxisSpec;
  yAxis: AxisSpec;
  /** Human label for the chart. */
  title: string;
  /** Category for the legend in stacked/bar modes. */
  mode?: "scatter" | "bars";
  onSelect?: (p: DerivedPlanet) => void;
  /** Draw scientific reference bands (Radius Valley, Neptunian Desert). Default: true. */
  showRefBands?: boolean;
  /** Optional Solar System planets rendered with distinct diamond/ring markers and labels. */
  solarOverlay?: DerivedPlanet[];
  /** Linked brushing callback emitting matching planet IDs (or null when brush clears). */
  onBrushChange?: (ids: Set<string> | null) => void;
}

const MARGIN = { top: 18, right: 22, bottom: 42, left: 58 };

interface HoverDetail { id: string; title: string; x: number; y: number; isSolar: boolean }

export function createScatterChart(host: HTMLElement, options: ChartOptions, tooltip: HTMLElement): ChartHandle {
  host.innerHTML = "";
  host.classList.add("chart-host");

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "chart-svg");
  svg.setAttribute("aria-hidden", "true");
  const canvas = document.createElement("canvas");
  canvas.className = "chart-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `${options.title}: ${options.xAxis.label} vs ${options.yAxis.label}`);
  host.append(canvas, svg);

  let planets: DerivedPlanet[] = [];
  let showRefBands = options.showRefBands ?? true;
  let solarOverlay: DerivedPlanet[] = options.solarOverlay ?? [];
  let width = 320;
  let height = 240;
  let lastCanvasW = 0;
  let lastCanvasH = 0;
  let lastDpr = 0;
  let brush: { x0: number; y0: number; x1: number; y1: number } | null = null;
  let drag: { x0: number; y0: number; x1: number; y1: number } | null = null;
  let subset: DerivedPlanet[] | null = null;
  let brushCallback: ((s: DerivedPlanet[] | null) => void) | null = null;
  let hover: HoverDetail | null = null;

  const ctx = canvas.getContext("2d")!;

  function emitBrush(next: DerivedPlanet[] | null): void {
    subset = next;
    brushCallback?.(next);
    options.onBrushChange?.(next ? new Set(next.map((p) => p.id)) : null);
  }

  function resize(): void {
    const rect = host.getBoundingClientRect();
    const nextW = Math.max(220, rect.width);
    const nextH = Math.max(180, rect.height || 240);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (nextW === lastCanvasW && nextH === lastCanvasH && dpr === lastDpr) return;
    width = nextW;
    height = nextH;
    lastCanvasW = nextW;
    lastCanvasH = nextH;
    lastDpr = dpr;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", String(width));
    svg.setAttribute("height", String(height));
  }

  function plotArea() {
    return {
      x0: MARGIN.left, y0: MARGIN.top,
      x1: width - MARGIN.right, y1: height - MARGIN.bottom,
      w: width - MARGIN.left - MARGIN.right,
      h: height - MARGIN.top - MARGIN.bottom,
    };
  }

  function activeX(): AxisSpec {
    if (!brush) return options.xAxis;
    return { ...options.xAxis, scale: { ...options.xAxis.scale, domain: [brush.x0, brush.x1] } };
  }
  function activeY(): AxisSpec {
    if (!brush) return options.yAxis;
    return { ...options.yAxis, scale: { ...options.yAxis.scale, domain: [brush.y0, brush.y1] } };
  }

  function draw(): void {
    const area = plotArea();
    const xAxis = activeX();
    const yAxis = activeY();
    const xSpec = { ...xAxis.scale, range: [area.x0, area.x1] as [number, number] };
    const ySpec = { ...yAxis.scale, range: [area.y1, area.y0] as [number, number] };
    const sx = makeScale(xSpec);
    const sy = makeScale(ySpec);

    ctx.clearRect(0, 0, width, height);

    // --- plot frame & grid -------------------------------------------------
    ctx.save();
    ctx.strokeStyle = "rgba(148,163,184,0.10)";
    ctx.lineWidth = 1;
    for (const t of ticksFor(xSpec, 6)) {
      const x = Math.round(sx(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, area.y0); ctx.lineTo(x, area.y1); ctx.stroke();
    }
    for (const t of ticksFor(ySpec, 5)) {
      const y = Math.round(sy(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(area.x0, y); ctx.lineTo(area.x1, y); ctx.stroke();
    }
    ctx.restore();

    // --- scientific reference bands (behind points) ------------------------
    if (showRefBands) {
      drawReferenceBands(ctx, area, sx, sy, xAxis.key, yAxis.key);
    }

    // --- data --------------------------------------------------------------
    // Inferred values are drawn as dimmer marks so measurement and
    // extrapolation stay visually distinct.
    ctx.save();
    ctx.beginPath();
    ctx.rect(area.x0 - 2, area.y0 - 2, area.w + 4, area.h + 4);
    ctx.clip();
    for (const p of planets) {
      const vx = xAxis.get(p);
      const vy = yAxis.get(p);
      if (vx === null || vy === null || !Number.isFinite(vx) || !Number.isFinite(vy)) continue;
      const cx = sx(vx);
      const cy = sy(vy);
      if (cx < area.x0 - 2 || cx > area.x1 + 2 || cy < area.y0 - 2 || cy > area.y1 + 2) continue;
      const inferred = p.massInferred || p.radiusInferred;
      ctx.globalAlpha = inferred ? 0.34 : 0.82;
      ctx.fillStyle = options.colorBy ? options.colorBy(p) : "#22d3ee";
      ctx.beginPath();
      ctx.arc(cx, cy, inferred ? 1.5 : 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // --- overlays: Chen & Kipping curve, Earth crosshairs, Solar System ----
    drawOverlays(ctx, area, sx, sy, xAxis, yAxis);

    // --- scientific reference band labels (on top of points, never occluded)
    if (showRefBands) {
      drawReferenceBandLabels(ctx, area, sx, sy, xAxis, yAxis);
    }

    // --- hover highlight ---------------------------------------------------
    if (hover) {
      ctx.save();
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hover.x, area.y0); ctx.lineTo(hover.x, area.y1); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(area.x0, hover.y); ctx.lineTo(area.x1, hover.y); ctx.stroke();
      ctx.fillStyle = hover.isSolar ? "#fbbf24" : "#ffffff";
      ctx.beginPath(); ctx.arc(hover.x, hover.y, 4, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = hover.isSolar ? "#fef08a" : "#22d3ee";
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(hover.x, hover.y, 8, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    // --- brush rectangle ---------------------------------------------------
    if (drag) {
      ctx.save();
      ctx.fillStyle = "rgba(34,211,238,0.14)";
      ctx.strokeStyle = "rgba(34,211,238,0.72)";
      ctx.lineWidth = 1;
      const rx = clamp(Math.min(drag.x0, drag.x1), area.x0, area.x1);
      const ry = clamp(Math.min(drag.y0, drag.y1), area.y0, area.y1);
      const rx2 = clamp(Math.max(drag.x0, drag.x1), area.x0, area.x1);
      const ry2 = clamp(Math.max(drag.y0, drag.y1), area.y0, area.y1);
      ctx.fillRect(rx, ry, rx2 - rx, ry2 - ry);
      ctx.strokeRect(rx, ry, rx2 - rx, ry2 - ry);
      ctx.restore();
    }

    // --- SVG axes ----------------------------------------------------------
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const text = (x: number, y: number, content: string, anchor = "middle", cls = "chart-tick") => {
      const el = document.createElementNS(SVG_NS, "text");
      el.setAttribute("x", String(x)); el.setAttribute("y", String(y));
      el.setAttribute("text-anchor", anchor);
      el.setAttribute("class", cls);
      el.textContent = content;
      svg.appendChild(el);
    };

    for (const t of ticksFor(xSpec, 6)) {
      text(sx(t), area.y1 + 18, fmt(t, xAxis.format ?? "num"), "middle", "chart-tick chart-tick-x");
    }
    for (const t of ticksFor(ySpec, 5)) {
      text(area.x0 - 10, sy(t) + 4, fmt(t, yAxis.format ?? "num"), "end", "chart-tick chart-tick-y");
    }
    text(area.x0 + area.w / 2, height - 5, xAxis.label, "middle", "chart-axis-label");
    const yLabel = document.createElementNS(SVG_NS, "text");
    yLabel.setAttribute("x", String(-(area.y0 + area.h / 2)));
    yLabel.setAttribute("y", "13");
    yLabel.setAttribute("text-anchor", "middle");
    yLabel.setAttribute("transform", "rotate(-90)");
    yLabel.setAttribute("class", "chart-axis-label");
    yLabel.textContent = yAxis.label;
    svg.appendChild(yLabel);

    if (brush) {
      const reset = document.createElementNS(SVG_NS, "text");
      reset.setAttribute("x", String(area.x1 - 6));
      reset.setAttribute("y", String(area.y0 + 12));
      reset.setAttribute("text-anchor", "end");
      reset.setAttribute("class", "chart-reset");
      reset.textContent = "⤢ double-click to reset zoom";
      svg.appendChild(reset);
    }
  }

  function drawReferenceBands(
    g: CanvasRenderingContext2D,
    area: ReturnType<typeof plotArea>,
    sx: Scale,
    sy: Scale,
    xKey: string,
    yKey: string,
  ): void {
    g.save();
    g.beginPath();
    g.rect(area.x0, area.y0, area.w, area.h);
    g.clip();

    // 1. Radius Valley (1.5–2.0 R⊕) — Fulton et al. (2017)
    if (xKey === "radius") {
      const rx0 = Math.min(sx(1.5), sx(2.0));
      const rx1 = Math.max(sx(1.5), sx(2.0));
      if (rx1 >= area.x0 && rx0 <= area.x1) {
        g.fillStyle = "rgba(34, 211, 238, 0.085)";
        g.fillRect(rx0, area.y0, Math.max(1, rx1 - rx0), area.h);
        g.strokeStyle = "rgba(34, 211, 238, 0.34)";
        g.lineWidth = 1;
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(rx0, area.y0); g.lineTo(rx0, area.y1);
        g.moveTo(rx1, area.y0); g.lineTo(rx1, area.y1);
        g.stroke();
        g.setLineDash([]);
      }
    } else if (yKey === "radius") {
      const ry0 = Math.min(sy(2.0), sy(1.5));
      const ry1 = Math.max(sy(2.0), sy(1.5));
      if (ry1 >= area.y0 && ry0 <= area.y1) {
        g.fillStyle = "rgba(34, 211, 238, 0.085)";
        g.fillRect(area.x0, ry0, area.w, Math.max(1, ry1 - ry0));
        g.strokeStyle = "rgba(34, 211, 238, 0.34)";
        g.lineWidth = 1;
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(area.x0, ry0); g.lineTo(area.x1, ry0);
        g.moveTo(area.x0, ry1); g.lineTo(area.x1, ry1);
        g.stroke();
        g.setLineDash([]);
      }
    }

    // 2. Neptunian Desert — period–radius dearth at P < ~3.5 d, ~2–11 R⊕
    if ((xKey === "period" && yKey === "radius") || (xKey === "radius" && yKey === "period")) {
      const pts = NEPTUNIAN_DESERT_POLY.map(([per, rad]) => ({
        x: xKey === "period" ? sx(per) : sx(rad),
        y: xKey === "period" ? sy(rad) : sy(per),
      }));
      g.fillStyle = "rgba(251, 113, 133, 0.09)";
      g.strokeStyle = "rgba(251, 113, 133, 0.42)";
      g.lineWidth = 1.1;
      g.setLineDash([4, 4]);
      g.beginPath();
      pts.forEach((pt, idx) => { if (idx === 0) g.moveTo(pt.x, pt.y); else g.lineTo(pt.x, pt.y); });
      g.closePath();
      g.fill();
      g.stroke();
      g.setLineDash([]);
    }

    g.restore();
  }

  function drawReferenceBandLabels(
    g: CanvasRenderingContext2D,
    area: ReturnType<typeof plotArea>,
    sx: Scale,
    sy: Scale,
    xAxis: AxisSpec,
    yAxis: AxisSpec,
  ): void {
    const xKey = xAxis.key;
    const yKey = yAxis.key;
    g.save();
    g.beginPath();
    g.rect(area.x0, area.y0, area.w, area.h);
    g.clip();

    // 1. Radius Valley label — tucked in open vertical space (top or bottom, whichever has fewer points)
    if (xKey === "radius") {
      const rx0 = Math.min(sx(1.5), sx(2.0));
      const rx1 = Math.max(sx(1.5), sx(2.0));
      if (rx1 >= area.x0 && rx0 <= area.x1) {
        const cx = (rx0 + rx1) / 2;
        const label = "Radius valley (1.5–2.0 R⊕)";
        const halfPill = 72;
        const lx = clamp(cx, area.x0 + halfPill + 4, area.x1 - halfPill - 4);
        let topCount = 0;
        let botCount = 0;
        for (const p of planets) {
          const vx = xAxis.get(p);
          const vy = yAxis.get(p);
          if (vx === null || vy === null || !Number.isFinite(vx) || !Number.isFinite(vy)) continue;
          const px = sx(vx);
          if (px < lx - halfPill - 4 || px > lx + halfPill + 4) continue;
          const py = sy(vy);
          if (py >= area.y0 && py <= area.y0 + 30) topCount += 1;
          if (py >= area.y1 - 30 && py <= area.y1) botCount += 1;
        }
        const ly = botCount <= topCount ? area.y1 - 12 : area.y0 + 12;
        drawCanvasPill(g, label, lx, ly, "rgba(103, 232, 249, 0.94)", "center", 8.5, "rgba(4, 6, 15, 0.88)");
      }
    } else if (yKey === "radius") {
      const ry0 = Math.min(sy(2.0), sy(1.5));
      const ry1 = Math.max(sy(2.0), sy(1.5));
      if (ry1 >= area.y0 && ry0 <= area.y1) {
        drawCanvasPill(
          g,
          "Radius valley (1.5–2.0 R⊕)",
          area.x1 - 6,
          clamp((ry0 + ry1) / 2, area.y0 + 10, area.y1 - 10),
          "rgba(103, 232, 249, 0.94)",
          "right",
          8.5,
          "rgba(4, 6, 15, 0.86)",
        );
      }
    }

    // 2. Neptunian Desert label — inside polygon when zoomed wide, else tucked in open corner with subtle leader
    if ((xKey === "period" && yKey === "radius") || (xKey === "radius" && yKey === "period")) {
      const pts = NEPTUNIAN_DESERT_POLY.map(([per, rad]) => ({
        x: xKey === "period" ? sx(per) : sx(rad),
        y: xKey === "period" ? sy(rad) : sy(per),
      }));
      const visMinX = Math.max(area.x0, Math.min(...pts.map((p) => p.x)));
      const visMaxX = Math.min(area.x1, Math.max(...pts.map((p) => p.x)));
      const visMinY = Math.max(area.y0, Math.min(...pts.map((p) => p.y)));
      const visMaxY = Math.min(area.y1, Math.max(...pts.map((p) => p.y)));
      const visW = visMaxX - visMinX;
      const visH = visMaxY - visMinY;

      if (visW > 4 && visH > 4) {
        const label = "Neptunian desert";
        if (visW >= 112 && visH >= 36) {
          drawCanvasPill(
            g,
            label,
            clamp((visMinX + visMaxX) / 2, area.x0 + 50, area.x1 - 50),
            clamp((visMinY + visMaxY) / 2, area.y0 + 12, area.y1 - 12),
            "rgba(253, 164, 175, 0.96)",
            "center",
            8.5,
            "rgba(4, 6, 15, 0.86)",
          );
        } else {
          // Anchor in open upper-left (P-R) or lower-right (R-P) corner with crisp leader line
          const isPR = xKey === "period";
          const targetX = clamp(isPR ? sx(0.75) : sx(6.5), area.x0 + 4, area.x1 - 4);
          const targetY = clamp(isPR ? sy(12.2) : sy(0.85), area.y0 + 4, area.y1 - 4);
          const pillX = isPR ? area.x0 + 6 : area.x1 - 6;
          const pillY = isPR ? area.y0 + 12 : area.y1 - 12;
          const align: CanvasTextAlign = isPR ? "left" : "right";

          g.save();
          g.strokeStyle = "rgba(251, 113, 133, 0.52)";
          g.lineWidth = 1;
          g.setLineDash([2, 2]);
          g.beginPath();
          g.moveTo(isPR ? pillX + 26 : pillX - 26, isPR ? pillY + 7 : pillY - 7);
          g.lineTo(targetX, targetY);
          g.stroke();
          g.restore();

          drawCanvasPill(g, label, pillX, pillY, "rgba(253, 164, 175, 0.96)", align, 8.3, "rgba(4, 6, 15, 0.88)");
        }
      }
    }

    g.restore();
  }

  function drawOverlays(
    g: CanvasRenderingContext2D,
    area: ReturnType<typeof plotArea>,
    sx: Scale,
    sy: Scale,
    xAxis: AxisSpec,
    yAxis: AxisSpec,
  ): void {
    const xKey = xAxis.key;
    const yKey = yAxis.key;

    g.save();
    g.beginPath();
    g.rect(area.x0, area.y0, area.w, area.h);
    g.clip();

    // Mass-radius: Chen & Kipping (2017) forecaster curve via shared science layer.
    if ((xKey === "radius" && yKey === "mass") || (xKey === "mass" && yKey === "radius")) {
      g.save();
      g.strokeStyle = "rgba(244,114,182,0.62)";
      g.lineWidth = 1.6;
      g.setLineDash([5, 4]);
      g.beginPath();
      let started = false;
      let labelPt: { x: number; y: number } | null = null;
      for (let i = 0; i <= 140; i += 1) {
        const r = 0.25 * Math.pow(32 / 0.25, i / 140);
        const m = massFromRadius(r);
        const px = xKey === "radius" ? sx(r) : sx(m);
        const py = xKey === "radius" ? sy(m) : sy(r);
        if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
        if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
        if (!labelPt && px > area.x0 + 28 && px < area.x1 - 120 && py > area.y0 + 18 && py < area.y1 - 24 && r >= 4.5) {
          labelPt = { x: px, y: py };
        }
      }
      g.stroke();
      g.restore();
      if (labelPt) {
        drawCanvasPill(g, "Chen & Kipping (2017)", labelPt.x + 6, labelPt.y - 10, "#f9a8d4", "left", 8.5, "rgba(4,6,15,0.78)");
      }
    }

    // Earth reference crosshairs with crisp "Earth" label.
    const hasEarthX = xKey === "radius" || xKey === "mass";
    const hasEarthY = yKey === "radius" || yKey === "mass";
    const earthOverlayPresent = solarOverlay.some((s) => s.planet.pl_name === "Earth" || s.id === "Earth");
    const ex = hasEarthX ? sx(1) : null;
    const ey = hasEarthY ? sy(1) : null;
    const exIn = ex !== null && ex >= area.x0 && ex <= area.x1;
    const eyIn = ey !== null && ey >= area.y0 && ey <= area.y1;

    if (exIn && ex !== null) {
      g.save();
      g.setLineDash([3, 3]);
      g.strokeStyle = "rgba(96, 165, 250, 0.58)";
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(ex, area.y0); g.lineTo(ex, area.y1); g.stroke();
      g.restore();
    }
    if (eyIn && ey !== null) {
      g.save();
      g.setLineDash([3, 3]);
      g.strokeStyle = "rgba(96, 165, 250, 0.58)";
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(area.x0, ey); g.lineTo(area.x1, ey); g.stroke();
      g.restore();
    }

    if (exIn && eyIn && ex !== null && ey !== null) {
      if (!earthOverlayPresent) {
        g.save();
        g.strokeStyle = "#60a5fa";
        g.lineWidth = 1.6;
        g.beginPath(); g.arc(ex, ey, 5.5, 0, Math.PI * 2); g.stroke();
        g.fillStyle = "#93c5fd";
        g.beginPath(); g.arc(ex, ey, 2.2, 0, Math.PI * 2); g.fill();
        g.restore();
        const alignRight = ex > area.x1 - 56;
        drawCanvasPill(g, "Earth", alignRight ? ex - 9 : ex + 9, ey - 9, "#93c5fd", alignRight ? "right" : "left", 9.2);
      }
    } else if (exIn && ex !== null) {
      if (!earthOverlayPresent) {
        const alignRight = ex > area.x1 - 52;
        drawCanvasPill(g, "Earth", alignRight ? ex - 5 : ex + 5, area.y0 + 11, "#93c5fd", alignRight ? "right" : "left", 9.2);
      }
    } else if (eyIn && ey !== null) {
      if (!earthOverlayPresent) {
        drawCanvasPill(g, "Earth", area.x0 + 6, clamp(ey - 10, area.y0 + 10, area.y1 - 10), "#93c5fd", "left", 9.2);
      }
    }

    // Solar System overlay: crisp diamond + ring markers with collision-aware labels.
    if (solarOverlay.length > 0) {
      const placedBoxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
      const sorted = [...solarOverlay].sort(
        (a, b) => (SOLAR_LABEL_PRIORITY[a.planet.pl_name] ?? 99) - (SOLAR_LABEL_PRIORITY[b.planet.pl_name] ?? 99),
      );
      g.font = `600 9px ${MONO_FONT}`;
      for (const sp of sorted) {
        const vx = xAxis.get(sp);
        const vy = yAxis.get(sp);
        if (vx === null || vy === null || !Number.isFinite(vx) || !Number.isFinite(vy)) continue;
        const px = sx(vx);
        const py = sy(vy);
        if (px < area.x0 - 4 || px > area.x1 + 4 || py < area.y0 - 4 || py > area.y1 + 4) continue;

        const isEarth = sp.planet.pl_name === "Earth";
        const accent = isEarth ? "#60a5fa" : "#fbbf24";
        const r = isEarth ? 5.2 : 4.4;

        g.save();
        // Subtle outer halo ring
        g.strokeStyle = isEarth ? "rgba(96, 165, 250, 0.55)" : "rgba(251, 191, 36, 0.45)";
        g.lineWidth = 1.25;
        g.beginPath();
        g.arc(px, py, r + 3, 0, Math.PI * 2);
        g.stroke();

        // Crisp diamond marker
        g.fillStyle = accent;
        g.strokeStyle = "#04060f";
        g.lineWidth = 1.4;
        g.beginPath();
        g.moveTo(px, py - r);
        g.lineTo(px + r, py);
        g.lineTo(px, py + r);
        g.lineTo(px - r, py);
        g.closePath();
        g.fill();
        g.stroke();
        g.restore();

        // Collision-aware label placement
        const name = sp.planet.pl_name;
        const labelW = g.measureText(name).width + 8;
        const labelH = 14;
        const candidates = [
          { x: px + r + 5, y: py, align: "left" as CanvasTextAlign },
          { x: px - r - 5, y: py, align: "right" as CanvasTextAlign },
          { x: px, y: py - r - 11, align: "center" as CanvasTextAlign },
          { x: px, y: py + r + 11, align: "center" as CanvasTextAlign },
        ];
        for (const cand of candidates) {
          const left = cand.align === "right" ? cand.x - labelW : cand.align === "center" ? cand.x - labelW / 2 : cand.x;
          const top = cand.y - labelH / 2;
          const box = { x0: left, y0: top, x1: left + labelW, y1: top + labelH };
          if (box.x0 < area.x0 + 2 || box.x1 > area.x1 - 2 || box.y0 < area.y0 + 2 || box.y1 > area.y1 - 2) continue;
          const collides = placedBoxes.some((b) => !(box.x1 < b.x0 || box.x0 > b.x1 || box.y1 < b.y0 || box.y0 > b.y1));
          if (!collides) {
            placedBoxes.push(box);
            drawCanvasPill(g, name, cand.x, cand.y, isEarth ? "#bfdbfe" : "#fde68a", cand.align, 8.8, "rgba(4,6,15,0.86)");
            break;
          }
        }
      }
    }

    g.restore();
  }

  function pickAt(mx: number, my: number): { planet: DerivedPlanet; x: number; y: number; isSolar: boolean } | null {
    const area = plotArea();
    const xAxis = activeX();
    const yAxis = activeY();
    const xSpec = { ...xAxis.scale, range: [area.x0, area.x1] as [number, number] };
    const ySpec = { ...yAxis.scale, range: [area.y1, area.y0] as [number, number] };
    const sx = makeScale(xSpec);
    const sy = makeScale(ySpec);

    let best: { planet: DerivedPlanet; x: number; y: number; d: number; isSolar: boolean } | null = null;

    // Slight priority for Solar System markers when right under cursor
    for (const p of solarOverlay) {
      const vx = xAxis.get(p); const vy = yAxis.get(p);
      if (vx === null || vy === null || !Number.isFinite(vx) || !Number.isFinite(vy)) continue;
      const px = sx(vx); const py = sy(vy);
      if (px < area.x0 - 4 || px > area.x1 + 4 || py < area.y0 - 4 || py > area.y1 + 4) continue;
      const d = (px - mx) ** 2 + (py - my) ** 2;
      if (d <= 14 * 14 && (!best || d < best.d)) best = { planet: p, x: px, y: py, d, isSolar: true };
    }
    if (best) return { planet: best.planet, x: best.x, y: best.y, isSolar: true };

    for (const p of planets) {
      const vx = xAxis.get(p); const vy = yAxis.get(p);
      if (vx === null || vy === null || !Number.isFinite(vx) || !Number.isFinite(vy)) continue;
      const px = sx(vx); const py = sy(vy);
      if (px < area.x0 - 2 || px > area.x1 + 2 || py < area.y0 - 2 || py > area.y1 + 2) continue;
      const d = (px - mx) ** 2 + (py - my) ** 2;
      if (!best || d < best.d) best = { planet: p, x: px, y: py, d, isSolar: false };
    }
    if (!best || best.d > 26 * 26) return null;
    return { planet: best.planet, x: best.x, y: best.y, isSolar: false };
  }

  function showTooltip(p: DerivedPlanet, mx: number, my: number, isSolar: boolean): void {
    const xAxis = activeX(); const yAxis = activeY();
    const fmtValue = (axis: AxisSpec) => {
      const v = axis.get(p);
      if (v === null) return "—";
      return fmt(v, axis.format ?? "num");
    };
    const sub = isSolar
      ? `Solar System · ${escapeText(p.cls)}`
      : `${escapeText(p.planet.hostname)} · ${escapeText(p.cls)}`;
    tooltip.innerHTML = `
      <div class="tooltip-title">${escapeText(p.planet.pl_name)}</div>
      <div class="tooltip-sub">${sub}</div>
      <div class="tooltip-row"><span>${escapeText(xAxis.label)}</span><b>${fmtValue(xAxis)}</b></div>
      <div class="tooltip-row"><span>${escapeText(yAxis.label)}</span><b>${fmtValue(yAxis)}</b></div>
      <div class="tooltip-row"><span>Habitability</span><b>${p.habitability.toFixed(1)}</b></div>
    `;
    tooltip.classList.add("visible");
    const rect = tooltip.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    const left = clamp(mx + 16, 8, Math.max(8, hostRect.width - rect.width - 8));
    const top = clamp(my - rect.height - 12, 8, Math.max(8, hostRect.height - rect.height - 8));
    tooltip.style.transform = `translate(${left}px, ${top}px)`;
  }

  // --- Events ---------------------------------------------------------------

  const onPointerMove = (event: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    if (drag) {
      drag.x1 = mx; drag.y1 = my;
      draw();
      return;
    }
    const hit = pickAt(mx, my);
    if (hit) {
      const changed = !hover || hover.id !== hit.planet.id;
      hover = { id: hit.planet.id, title: hit.planet.planet.pl_name, x: hit.x, y: hit.y, isSolar: hit.isSolar };
      showTooltip(hit.planet, mx, my, hit.isSolar);
      canvas.style.cursor = "pointer";
      if (changed) draw();
    } else if (hover !== null) {
      hover = null;
      tooltip.classList.remove("visible");
      canvas.style.cursor = "crosshair";
      draw();
    } else {
      canvas.style.cursor = "crosshair";
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect();
    drag = { x0: event.clientX - rect.left, y0: event.clientY - rect.top, x1: event.clientX - rect.left, y1: event.clientY - rect.top };
    canvas.setPointerCapture(event.pointerId);
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!drag) return;
    const area = plotArea();
    const dx = Math.abs(drag.x1 - drag.x0);
    const dy = Math.abs(drag.y1 - drag.y0);
    if (dx > 12 && dy > 12) {
      const xAxisPrev = activeX();
      const yAxisPrev = activeY();
      const xSpec = { ...xAxisPrev.scale, range: [area.x0, area.x1] as [number, number] };
      const ySpec = { ...yAxisPrev.scale, range: [area.y1, area.y0] as [number, number] };
      const invX = invert(xSpec);
      const invY = invert(ySpec);
      const px0 = clamp(Math.min(drag.x0, drag.x1), area.x0, area.x1);
      const px1 = clamp(Math.max(drag.x0, drag.x1), area.x0, area.x1);
      const py0 = clamp(Math.min(drag.y0, drag.y1), area.y0, area.y1);
      const py1 = clamp(Math.max(drag.y0, drag.y1), area.y0, area.y1);
      const nx0 = invX(px0);
      const nx1 = invX(px1);
      const ny1 = invY(py0);
      const ny0 = invY(py1);
      brush = { x0: Math.min(nx0, nx1), x1: Math.max(nx0, nx1), y0: Math.min(ny0, ny1), y1: Math.max(ny0, ny1) };
      const matched = planets.filter((p) => {
        const vx = xAxisPrev.get(p); const vy = yAxisPrev.get(p);
        if (vx === null || vy === null) return false;
        return vx >= brush!.x0 && vx <= brush!.x1 && vy >= brush!.y0 && vy <= brush!.y1;
      });
      emitBrush(matched);
    } else {
      const rect = canvas.getBoundingClientRect();
      const hit = pickAt(event.clientX - rect.left, event.clientY - rect.top);
      if (hit) options.onSelect?.(hit.planet);
    }
    drag = null;
    try { canvas.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    draw();
  };

  const onPointerLeave = (): void => {
    if (hover !== null) {
      hover = null;
      draw();
    }
    tooltip.classList.remove("visible");
  };

  const onDoubleClick = (): void => {
    brush = null;
    emitBrush(null);
    draw();
  };

  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("dblclick", onDoubleClick);

  function invert(spec: ScaleSpec): Scale {
    const [d0, d1] = spec.domain;
    const [r0, r1] = spec.range;
    if (spec.type === "log") {
      const a = Math.log10(Math.max(d0, 1e-6));
      const b = Math.log10(Math.max(d1, 1e-5));
      return (v: number) => Math.pow(10, a + ((v - r0) / (r1 - r0 || 1)) * (b - a));
    }
    return (v: number) => d0 + ((v - r0) / (r1 - r0 || 1)) * (d1 - d0);
  }

  resize();
  draw();

  return {
    render(next: DerivedPlanet[]) {
      planets = next;
      resize();
      draw();
    },
    destroy() {
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("dblclick", onDoubleClick);
      host.innerHTML = "";
    },
    filtered: () => subset,
    onBrushChange(cb) { brushCallback = cb; },
    setShowRefBands(show: boolean) {
      if (showRefBands === show) return;
      showRefBands = show;
      draw();
    },
    setSolarOverlay(worlds: DerivedPlanet[] | undefined) {
      solarOverlay = worlds ?? [];
      draw();
    },
    clearBrush() {
      if (!brush && !subset) return;
      brush = null;
      emitBrush(null);
      draw();
    },
  };
}

// --- Discovery timeline -----------------------------------------------------

export interface TimelineHandle {
  render: (planets: DerivedPlanet[], upToYear: number) => void;
  onYearChange: (cb: (year: number) => void) => void;
  destroy: () => void;
}

export function createTimeline(host: HTMLElement, tooltip: HTMLElement): TimelineHandle {
  host.innerHTML = "";
  const canvas = document.createElement("canvas");
  canvas.className = "chart-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Exoplanet discoveries per year by detection method");
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;

  let planets: DerivedPlanet[] = [];
  let upTo = 2026;
  let width = 320; let height = 160;
  let lastW = 0; let lastH = 0; let lastDpr = 0;
  let hoverYear: number | null = null;
  let yearCallback: ((year: number) => void) | null = null;
  let stacks: { year: number; methods: Map<string, number>; total: number; cumulative: number }[] = [];

  function resize(): void {
    const rect = host.getBoundingClientRect();
    const nextW = Math.max(240, rect.width);
    const nextH = Math.max(120, rect.height || 160);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (nextW === lastW && nextH === lastH && dpr === lastDpr) return;
    width = nextW; height = nextH; lastW = nextW; lastH = nextH; lastDpr = dpr;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function compute(): void {
    const byYear = new Map<number, Map<string, number>>();
    for (const p of planets) {
      const year = p.planet.disc_year;
      if (!Number.isFinite(year)) continue;
      if (!byYear.has(year)) byYear.set(year, new Map());
      const bucket = byYear.get(year)!;
      const method = p.planet.discoverymethod || "Other";
      bucket.set(method, (bucket.get(method) ?? 0) + 1);
    }
    const years = [...byYear.keys()].sort((a, b) => a - b);
    let cumulative = 0;
    stacks = years.map((year) => {
      const methods = byYear.get(year)!;
      const total = [...methods.values()].reduce((a, b) => a + b, 0);
      cumulative += total;
      return { year, methods, total, cumulative };
    });
  }

  function draw(): void {
    const area = { x0: 46, y0: 14, x1: width - 12, y1: height - 26 };
    const w = area.x1 - area.x0;
    const h = area.y1 - area.y0;
    ctx.clearRect(0, 0, width, height);
    if (!stacks.length) return;

    const maxTotal = Math.max(...stacks.map((s) => s.total));
    const barWidth = Math.max(2, (w / stacks.length) * 0.74);

    // Grid
    ctx.strokeStyle = "rgba(148,163,184,0.10)";
    for (let i = 0; i <= 4; i += 1) {
      const y = Math.round(area.y0 + (h / 4) * i) + 0.5;
      ctx.beginPath(); ctx.moveTo(area.x0, y); ctx.lineTo(area.x1, y); ctx.stroke();
    }

    stacks.forEach((stack, i) => {
      const cx = area.x0 + (i + 0.5) * (w / stacks.length);
      let yCursor = area.y1;
      const methods = [...stack.methods.entries()].sort((a, b) => b[1] - a[1]);
      const revealed = stack.year <= upTo;
      for (const [method, count] of methods) {
        const barHeight = (count / maxTotal) * h;
        ctx.fillStyle = methodColor(method);
        ctx.globalAlpha = revealed ? (hoverYear === null || hoverYear === stack.year ? 0.95 : 0.35) : 0.1;
        ctx.fillRect(cx - barWidth / 2, yCursor - barHeight, barWidth, Math.max(barHeight, 0.5));
        yCursor -= barHeight;
      }
      ctx.globalAlpha = 1;
    });

    // Axis labels
    ctx.fillStyle = "rgba(148,163,184,0.85)";
    ctx.font = `500 10px ${MONO_FONT}`;
    ctx.textAlign = "right";
    for (let i = 0; i <= 4; i += 1) {
      const value = Math.round((maxTotal / 4) * (4 - i));
      ctx.fillText(String(value), area.x0 - 6, area.y0 + (h / 4) * i + 3);
    }
    ctx.textAlign = "center";
    const first = stacks[0].year;
    const last = stacks[stacks.length - 1].year;
    for (let year = Math.ceil(first / 5) * 5; year <= last; year += 5) {
      const index = stacks.findIndex((s) => s.year === year);
      if (index < 0) continue;
      ctx.fillText(String(year), area.x0 + (index + 0.5) * (w / stacks.length), area.y1 + 15);
    }

    if (hoverYear !== null) {
      const index = stacks.findIndex((s) => s.year === hoverYear);
      if (index >= 0) {
        const cx = area.x0 + (index + 0.5) * (w / stacks.length);
        ctx.strokeStyle = "rgba(255,255,255,0.4)";
        ctx.beginPath(); ctx.moveTo(cx, area.y0); ctx.lineTo(cx, area.y1); ctx.stroke();
      }
    }
  }

  const onMove = (event: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const area = { x0: 46, x1: width - 12 };
    const w = area.x1 - area.x0;
    if (!stacks.length || mx < area.x0 || mx > area.x1) {
      if (hoverYear !== null) { hoverYear = null; draw(); }
      tooltip.classList.remove("visible");
      return;
    }
    const index = clamp(Math.floor(((mx - area.x0) / w) * stacks.length), 0, stacks.length - 1);
    const stack = stacks[index];
    const changed = hoverYear !== stack.year;
    hoverYear = stack.year;
    const top = [...stack.methods.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    tooltip.innerHTML = `
      <div class="tooltip-title">${stack.year}</div>
      <div class="tooltip-row"><span>Discovered</span><b>${stack.total}</b></div>
      <div class="tooltip-row"><span>Running total</span><b>${stack.cumulative.toLocaleString("en-US")}</b></div>
      ${top.map(([m, c]) => `<div class="tooltip-row"><span><i class="dot" style="background:${methodColor(m)}"></i>${escapeText(m)}</span><b>${c}</b></div>`).join("")}
    `;
    tooltip.classList.add("visible");
    tooltip.style.transform = `translate(${clamp(mx + 14, 8, Math.max(8, width - 220))}px, 8px)`;
    if (changed) draw();
  };

  const onLeave = (): void => {
    if (hoverYear !== null) { hoverYear = null; draw(); }
    tooltip.classList.remove("visible");
  };

  const onClick = (event: MouseEvent): void => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const area = { x0: 46, x1: width - 12 };
    const w = area.x1 - area.x0;
    if (!stacks.length || mx < area.x0 || mx > area.x1) return;
    const index = clamp(Math.floor(((mx - area.x0) / w) * stacks.length), 0, stacks.length - 1);
    yearCallback?.(stacks[index].year);
  };

  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);
  canvas.addEventListener("click", onClick);

  resize();
  return {
    render(next, upToYear) { planets = next; upTo = upToYear; resize(); compute(); draw(); },
    onYearChange(cb) { yearCallback = cb; },
    destroy() {
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("click", onClick);
      host.innerHTML = "";
    },
  };
}

// --- Discovery-method donut -------------------------------------------------

export function createMethodDonut(host: HTMLElement, legend: HTMLElement, tooltip: HTMLElement): {
  render: (planets: DerivedPlanet[]) => void;
  destroy: () => void;
} {
  host.innerHTML = "";
  const canvas = document.createElement("canvas");
  canvas.className = "chart-canvas";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Confirmed exoplanets by discovery method");
  host.appendChild(canvas);
  const ctx = canvas.getContext("2d")!;
  let planets: DerivedPlanet[] = [];
  let hoverSlice: number | null = null;
  let slices: { method: string; count: number; start: number; end: number }[] = [];
  let size = 180;
  let lastSize = 0; let lastDpr = 0;

  function resize(): void {
    const rect = host.getBoundingClientRect();
    const nextSize = Math.max(140, Math.min(rect.width, rect.height || 180));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (nextSize === lastSize && dpr === lastDpr) return;
    size = nextSize; lastSize = nextSize; lastDpr = dpr;
    canvas.width = Math.floor(size * dpr);
    canvas.height = Math.floor(size * dpr);
    canvas.style.width = `${size}px`;
    canvas.style.height = `${size}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function draw(): void {
    ctx.clearRect(0, 0, size, size);
    const cx = size / 2; const cy = size / 2;
    const outer = size * 0.46;
    const inner = size * 0.3;
    slices.forEach((slice, index) => {
      ctx.beginPath();
      ctx.arc(cx, cy, outer, slice.start, slice.end);
      ctx.arc(cx, cy, inner, slice.end, slice.start, true);
      ctx.closePath();
      ctx.fillStyle = methodColor(slice.method);
      ctx.globalAlpha = hoverSlice === null || hoverSlice === index ? 0.95 : 0.35;
      ctx.fill();
      if (hoverSlice === index) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = "rgba(255,255,255,0.85)";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    });
    ctx.globalAlpha = 1;

    const total = slices.reduce((a, s) => a + s.count, 0);
    ctx.fillStyle = "#e8eefc";
    ctx.textAlign = "center";
    ctx.font = `700 20px ${MONO_FONT}`;
    ctx.fillText(total.toLocaleString("en-US"), cx, cy + 2);
    ctx.font = `500 9px ${MONO_FONT}`;
    ctx.fillStyle = "rgba(147,164,196,0.9)";
    ctx.fillText("CONFIRMED", cx, cy + 16);
  }

  function compute(): void {
    const counts = new Map<string, number>();
    for (const p of planets) {
      const m = p.planet.discoverymethod || "Other";
      counts.set(m, (counts.get(m) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
    let angle = -Math.PI / 2;
    slices = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([method, count]) => {
        const span = (count / total) * Math.PI * 2;
        const slice = { method, count, start: angle, end: angle + span };
        angle += span;
        return slice;
      });

    legend.innerHTML = slices.map((slice, index) => `
      <li data-index="${index}">
        <span class="dot" style="background:${methodColor(slice.method)}"></span>
        <span class="legend-name">${escapeText(slice.method)}</span>
        <span class="legend-count">${slice.count.toLocaleString("en-US")}</span>
        <span class="legend-pct">${((slice.count / total) * 100).toFixed(1)}%</span>
      </li>
    `).join("");
    legend.querySelectorAll("li").forEach((li) => {
      li.addEventListener("pointerenter", () => { hoverSlice = Number((li as HTMLElement).dataset.index); draw(); });
      li.addEventListener("pointerleave", () => { hoverSlice = null; draw(); });
    });
  }

  const onMove = (event: PointerEvent): void => {
    const rect = canvas.getBoundingClientRect();
    const mx = event.clientX - rect.left - size / 2;
    const my = event.clientY - rect.top - size / 2;
    const dist = Math.hypot(mx, my);
    const outer = size * 0.46; const inner = size * 0.3;
    if (dist < inner || dist > outer) {
      if (hoverSlice !== null) { hoverSlice = null; draw(); }
      tooltip.classList.remove("visible");
      return;
    }
    let angle = Math.atan2(my, mx);
    if (angle < -Math.PI / 2) angle += Math.PI * 2;
    const index = slices.findIndex((s) => angle >= s.start && angle <= s.end);
    if (index !== hoverSlice) { hoverSlice = index; draw(); }
    const slice = slices[index];
    if (!slice) return;
    tooltip.innerHTML = `<div class="tooltip-title">${escapeText(slice.method)}</div><div class="tooltip-row"><span>Planets</span><b>${slice.count.toLocaleString("en-US")}</b></div>`;
    tooltip.classList.add("visible");
    const hostRect = host.getBoundingClientRect();
    tooltip.style.transform = `translate(${clamp(event.clientX - hostRect.left + 12, 8, size + 120)}px, ${event.clientY - hostRect.top - 20}px)`;
  };

  const onLeave = (): void => {
    if (hoverSlice !== null) { hoverSlice = null; draw(); }
    tooltip.classList.remove("visible");
  };

  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerleave", onLeave);
  resize();

  return {
    render(next) { planets = next; resize(); compute(); draw(); },
    destroy() {
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      host.innerHTML = "";
    },
  };
}

// --- Live Transit Light-Curve preview ---------------------------------------

interface TransitCache {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  lastW: number;
  lastH: number;
  lastDpr: number;
  lastPlanetId: string;
}

const transitCaches = new WeakMap<HTMLElement, TransitCache>();

/** Exact circle-circle overlap fraction (occulted stellar disc fraction) for sky separation z and ratio k = R_p/R_*. */
function occultedFraction(z: number, k: number): number {
  if (k <= 0 || z >= 1 + k) return 0;
  if (k >= 1 && z <= k - 1) return 1;
  if (z <= 1 - k) return k * k;
  const k2 = k * k;
  const z2 = z * z;
  const kappa0 = Math.acos(clamp((k2 + z2 - 1) / (2 * k * z), -1, 1));
  const kappa1 = Math.acos(clamp((1 + z2 - k2) / (2 * z), -1, 1));
  const radical = Math.max(0, 4 * z2 - Math.pow(1 + z2 - k2, 2));
  return clamp((k2 * kappa0 + kappa1 - 0.5 * Math.sqrt(radical)) / Math.PI, 0, 1);
}

/** Normalized stellar flux with quadratic limb darkening at sky separation z (in R_*). */
function limbDarkenedFlux(z: number, k: number, u1: number, u2: number): number {
  const fOcc = occultedFraction(z, k);
  if (fOcc <= 0) return 1;
  const rEff = clamp(z, 0, 0.9999);
  const mu = Math.sqrt(Math.max(0, 1 - rEff * rEff));
  const intensity = 1 - u1 * (1 - mu) - u2 * (1 - mu) * (1 - mu);
  const meanIntensity = 1 - u1 / 3 - u2 / 6;
  return clamp(1 - fOcc * (intensity / Math.max(meanIntensity, 0.1)), 0, 1);
}

function wrapPhase(phase01: number): number {
  const p = ((phase01 % 1) + 1) % 1;
  return p > 0.5 ? p - 1 : p;
}

function fmtTransitDepth(ppm: number): string {
  if (!Number.isFinite(ppm) || ppm <= 0) return "—";
  if (ppm >= 10000) return `${(ppm / 10000).toFixed(2)}% (${Math.round(ppm).toLocaleString("en-US")} ppm)`;
  if (ppm >= 100) return `${Math.round(ppm).toLocaleString("en-US")} ppm`;
  return `${ppm.toFixed(1)} ppm`;
}

function fmtTransitDuration(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours) || hours <= 0) return "—";
  if (hours < 1) return `${(hours * 60).toFixed(0)} min`;
  return `${hours.toFixed(2)} h`;
}

/**
 * Renders a crisp, DPR-aware normalized stellar transit light curve with quadratic
 * limb darkening, a live moving marker at `phase01` (`0` = mid-transit), and
 * depth (ppm) / duration readouts. Safe to call every animation frame — reuses
 * its canvas node and avoids layout thrash.
 */
export function renderTransitCurve(container: HTMLElement, derived: DerivedPlanet, phase01: number): void {
  let cache = transitCaches.get(container);
  if (!cache || !container.contains(cache.canvas)) {
    container.innerHTML = "";
    const canvas = document.createElement("canvas");
    canvas.className = "chart-canvas transit-canvas";
    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.setAttribute("role", "img");
    container.appendChild(canvas);
    cache = { canvas, ctx: canvas.getContext("2d")!, lastW: 0, lastH: 0, lastDpr: 0, lastPlanetId: "" };
    transitCaches.set(container, cache);
  }

  const rect = container.getBoundingClientRect();
  const width = Math.max(220, rect.width || 300);
  const height = Math.max(118, rect.height || 138);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  if (width !== cache.lastW || height !== cache.lastH || dpr !== cache.lastDpr) {
    cache.lastW = width;
    cache.lastH = height;
    cache.lastDpr = dpr;
    cache.canvas.width = Math.floor(width * dpr);
    cache.canvas.height = Math.floor(height * dpr);
    cache.canvas.style.width = "100%";
    cache.canvas.style.height = rect.height > 0 ? "100%" : `${height}px`;
    cache.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  const g = cache.ctx;
  g.clearRect(0, 0, width, height);

  const rEarth = derived.radiusEarth;
  const rawStarRad = derived.planet.st_rad;
  const starRadEst = Number.isFinite(rawStarRad) && (rawStarRad as number) > 0
    ? { value: rawStarRad as number, estimated: false }
    : Number.isFinite(derived.planet.st_mass) && (derived.planet.st_mass as number) > 0
      ? { value: Math.pow(derived.planet.st_mass as number, 0.8), estimated: true }
      : null;

  if (rEarth === null || !Number.isFinite(rEarth) || rEarth <= 0 || !starRadEst) {
    g.fillStyle = "rgba(147, 164, 196, 0.85)";
    g.font = `500 10.5px ${MONO_FONT}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("Insufficient planet or stellar radius for transit curve", width / 2, height / 2);
    if (cache.lastPlanetId !== derived.id) {
      cache.canvas.setAttribute("aria-label", `${derived.planet.pl_name}: insufficient data for transit light curve`);
      cache.lastPlanetId = derived.id;
    }
    return;
  }

  const rStarSun = starRadEst.value;
  const depthPpm = transitDepthPpm(rEarth, rStarSun);
  const k = Math.sqrt(Math.max(0, depthPpm) / 1e6);

  // Limb darkening coefficients tuned gently by stellar Teff
  const teff = derived.planet.st_teff ?? 5772;
  const u1 = clamp(0.42 + (5772 - teff) / 6500, 0.15, 0.65);
  const u2 = clamp(0.24 - (5772 - teff) / 18000, 0.12, 0.32);

  // Orbital geometry for duration & impact parameter
  const aAu = derived.semiMajorAxis ?? (derived.star.luminosity > 0 ? Math.sqrt(derived.star.luminosity) : 0.05);
  const aOverRstar = Math.max(1.25 + k, (aAu * AU_IN_SOLAR_RADII) / rStarSun);
  const hasIncl = Number.isFinite(derived.planet.pl_orbincl);
  const rawB = hasIncl ? aOverRstar * Math.cos(((derived.planet.pl_orbincl as number) * Math.PI) / 180) : 0.25;
  const nonTransiting = hasIncl && rawB >= 1 + k && derived.planet.tran_flag !== 1;
  const bCurve = nonTransiting ? 0.25 : clamp(Math.abs(rawB), 0, Math.max(0, 1 + k - 0.05));

  const periodDays = Number.isFinite(derived.planet.pl_orbper) && (derived.planet.pl_orbper as number) > 0
    ? (derived.planet.pl_orbper as number)
    : null;
  const sinTerm = Math.sqrt(Math.max(0, (1 + k) * (1 + k) - bCurve * bCurve)) / Math.max(aOverRstar, 1 + k);
  const durPhase = Math.max(0.001, Math.asin(clamp(sinTerm, 0, 1)) / Math.PI);
  const durHours = periodDays !== null ? durPhase * periodDays * 24 : null;

  // Phase window zooms around the transit dip so its shape reads clearly.
  const halfWin = clamp(durPhase * 1.9, 0.008, 0.22);

  const fluxAtPhase = (phi: number): number => {
    const w = wrapPhase(phi);
    if (Math.abs(w) > 0.25) return 1;
    const theta = 2 * Math.PI * w;
    const z = Math.hypot(aOverRstar * Math.sin(theta), bCurve * Math.cos(theta));
    return limbDarkenedFlux(z, k, u1, u2);
  };

  const minFluxSample = limbDarkenedFlux(bCurve, k, u1, u2);
  const actualDip = Math.max(1e-6, 1 - minFluxSample);
  const yTop = 1 + actualDip * 0.18;
  const yBot = 1 - actualDip * 1.24;

  const pad = { top: 24, right: 12, bottom: 26, left: 48 };
  const pw = width - pad.left - pad.right;
  const ph = height - pad.top - pad.bottom;
  const xOf = (phi: number) => pad.left + ((phi + halfWin) / (2 * halfWin)) * pw;
  const yOf = (flux: number) => pad.top + ((yTop - flux) / (yTop - yBot)) * ph;

  // Update accessible description only when planet changes
  if (cache.lastPlanetId !== derived.id) {
    const desc = `${derived.planet.pl_name} transit light curve: depth ${fmtTransitDepth(depthPpm)}, duration ${fmtTransitDuration(durHours)}${nonTransiting ? " (edge-on reference)" : ""}`;
    cache.canvas.setAttribute("aria-label", desc);
    cache.lastPlanetId = derived.id;
  }

  // Subtle backdrop grid
  g.save();
  g.strokeStyle = "rgba(148, 163, 184, 0.11)";
  g.lineWidth = 1;
  const y1 = Math.round(yOf(1)) + 0.5;
  const yMid = Math.round(yOf(minFluxSample)) + 0.5;
  g.setLineDash([3, 3]);
  g.beginPath(); g.moveTo(pad.left, y1); g.lineTo(pad.left + pw, y1); g.stroke();
  g.beginPath(); g.moveTo(pad.left, yMid); g.lineTo(pad.left + pw, yMid); g.stroke();
  g.setLineDash([]);

  // Center mid-transit hairline
  const cx0 = Math.round(xOf(0)) + 0.5;
  g.strokeStyle = "rgba(148, 163, 184, 0.14)";
  g.beginPath(); g.moveTo(cx0, pad.top); g.lineTo(cx0, pad.top + ph); g.stroke();
  g.restore();

  // Sample curve
  const steps = 160;
  const points: { x: number; y: number; flux: number; phi: number }[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const phi = -halfWin + (2 * halfWin * i) / steps;
    const flux = fluxAtPhase(phi);
    points.push({ x: xOf(phi), y: yOf(flux), flux, phi });
  }

  // Filled dip area
  const yBase = yOf(1);
  g.save();
  const areaGrad = g.createLinearGradient(0, yBase, 0, yOf(minFluxSample));
  areaGrad.addColorStop(0, nonTransiting ? "rgba(148, 163, 184, 0.08)" : "rgba(34, 211, 238, 0.06)");
  areaGrad.addColorStop(1, nonTransiting ? "rgba(148, 163, 184, 0.18)" : "rgba(34, 211, 238, 0.28)");
  g.fillStyle = areaGrad;
  g.beginPath();
  g.moveTo(points[0].x, yBase);
  for (const pt of points) g.lineTo(pt.x, pt.y);
  g.lineTo(points[points.length - 1].x, yBase);
  g.closePath();
  g.fill();
  g.restore();

  // Determine live marker state
  const wrapped = wrapPhase(phase01);
  const inWindow = Math.abs(wrapped) <= halfWin;
  const inTransit = !nonTransiting && Math.abs(wrapped) <= durPhase * 0.5;

  // Light curve stroke
  g.save();
  g.strokeStyle = nonTransiting ? "rgba(147, 164, 196, 0.72)" : inTransit ? "#67e8f9" : "#22d3ee";
  g.lineWidth = 1.85;
  if (nonTransiting) g.setLineDash([4, 3]);
  g.beginPath();
  points.forEach((pt, idx) => { if (idx === 0) g.moveTo(pt.x, pt.y); else g.lineTo(pt.x, pt.y); });
  g.stroke();
  g.restore();

  // Axis ticks & labels
  g.save();
  g.font = `500 8.8px ${MONO_FONT}`;
  g.fillStyle = "rgba(168, 85, 247, 0.9)";
  g.textAlign = "right";
  g.textBaseline = "middle";
  g.fillText("1.000", pad.left - 5, yOf(1));
  const minDigits = actualDip < 0.0005 ? 5 : actualDip < 0.005 ? 4 : 3;
  g.fillText(minFluxSample.toFixed(minDigits), pad.left - 5, yOf(minFluxSample));

  g.fillStyle = "rgba(34, 211, 238, 0.78)";
  g.textAlign = "center";
  g.textBaseline = "top";
  if (durHours !== null && periodDays !== null) {
    const winHours = halfWin * periodDays * 24;
    const fmtH = (h: number) => (Math.abs(h) < 1 ? `${Math.round(h * 60)}m` : `${h.toFixed(1)}h`);
    g.fillText(`-${fmtH(winHours)}`, pad.left + 8, pad.top + ph + 6);
    g.fillText("0 (mid-transit)", xOf(0), pad.top + ph + 6);
    g.fillText(`+${fmtH(winHours)}`, pad.left + pw - 8, pad.top + ph + 6);
  } else {
    g.fillText(`φ -${halfWin.toFixed(2)}`, pad.left + 12, pad.top + ph + 6);
    g.fillText("φ 0", xOf(0), pad.top + ph + 6);
    g.fillText(`φ +${halfWin.toFixed(2)}`, pad.left + pw - 12, pad.top + ph + 6);
  }
  g.restore();

  // Live phase marker
  if (inWindow) {
    const mx = xOf(wrapped);
    const mf = nonTransiting ? 1 : fluxAtPhase(wrapped);
    const my = yOf(mf);
    const markerColor = inTransit ? "#34d399" : "#22d3ee";
    g.save();
    g.strokeStyle = inTransit ? "rgba(52, 211, 153, 0.5)" : "rgba(34, 211, 238, 0.35)";
    g.lineWidth = 1;
    g.beginPath(); g.moveTo(mx, pad.top); g.lineTo(mx, pad.top + ph); g.stroke();
    g.fillStyle = inTransit ? "rgba(52, 211, 153, 0.28)" : "rgba(34, 211, 238, 0.24)";
    g.beginPath(); g.arc(mx, my, inTransit ? 8 : 6.5, 0, Math.PI * 2); g.fill();
    g.fillStyle = markerColor;
    g.strokeStyle = "#04060f";
    g.lineWidth = 1.4;
    g.beginPath(); g.arc(mx, my, 3.6, 0, Math.PI * 2); g.fill(); g.stroke();
    g.restore();
  } else {
    // Pinned directional edge cue when orbit phase is outside the zoomed transit window
    const onRight = wrapped > 0;
    const edgeX = onRight ? pad.left + pw - 4 : pad.left + 4;
    const edgeY = yOf(1);
    g.save();
    g.fillStyle = "rgba(251, 191, 36, 0.85)";
    g.beginPath();
    g.moveTo(edgeX, edgeY);
    g.lineTo(onRight ? edgeX - 5 : edgeX + 5, edgeY - 3.5);
    g.lineTo(onRight ? edgeX - 5 : edgeX + 5, edgeY + 3.5);
    g.closePath();
    g.fill();
    g.restore();
  }

  // Top telemetry strip (drawn on canvas: zero DOM churn at 60 fps)
  g.save();
  g.font = `600 9px ${MONO_FONT}`;
  g.textBaseline = "middle";
  const topY = 10;
  g.textAlign = "left";
  g.fillStyle = "#e8eefc";
  const depthText = `DEPTH ${fmtTransitDepth(depthPpm)}${starRadEst.estimated ? "~" : ""}`;
  g.fillText(depthText, pad.left, topY);

  g.textAlign = "right";
  if (inTransit) {
    drawCanvasPill(g, "IN TRANSIT", pad.left + pw, topY, "#34d399", "right", 8.2, "rgba(6, 78, 59, 0.65)");
  } else if (nonTransiting) {
    drawCanvasPill(g, "EDGE-ON REF", pad.left + pw, topY, "#fbbf24", "right", 8.0, "rgba(120, 53, 15, 0.45)");
  } else {
    g.fillStyle = "rgba(147, 164, 196, 0.9)";
    const norm01 = ((phase01 % 1) + 1) % 1;
    g.fillText(`DUR ${fmtTransitDuration(durHours)} · φ ${norm01.toFixed(2)}`, pad.left + pw, topY);
  }
  g.restore();
}

// --- Compare Worlds visual (scaled discs + mini HZ strip) ------------------

function hexShade(hex: string, factor: number): string {
  const h = hex.replace("#", "");
  if (h.length !== 6) return hex;
  const r = clamp(Math.round(parseInt(h.slice(0, 2), 16) * factor), 0, 255);
  const g = clamp(Math.round(parseInt(h.slice(2, 4), 16) * factor), 0, 255);
  const b = clamp(Math.round(parseInt(h.slice(4, 6), 16) * factor), 0, 255);
  return `rgb(${r},${g},${b})`;
}

/**
 * Renders a crisp side-by-side SVG comparing scaled planetary discs (relative to
 * Earth = 1 R⊕ with a dashed Earth outline) plus a mini habitable-zone strip
 * placing each world relative to its star's conservative & optimistic HZ.
 */
export function renderCompareVisual(container: HTMLElement, worlds: DerivedPlanet[]): void {
  const list = worlds.slice(0, 4);
  if (!list.length) {
    container.innerHTML = `<div class="empty-state" style="padding:20px 12px;text-align:center;color:var(--text-dim);font-size:12px;">Add up to 4 worlds to compare sizes and habitable-zone placement against Earth.</div>`;
    return;
  }

  const width = Math.max(360, Math.min(920, container.getBoundingClientRect().width || 640));
  const discTop = 28;
  const maxDiscR = 46;
  const minDiscR = 3.5;
  const maxEarthR = Math.max(1, ...list.map((w) => (w.radiusEarth !== null && Number.isFinite(w.radiusEarth) ? w.radiusEarth : 1)));
  const pxPerEarth = maxDiscR / maxEarthR;
  const earthPx = Math.max(2.2, pxPerEarth);
  const discCenterY = discTop + maxDiscR + 6;
  const colW = width / list.length;

  const hzHeaderY = discCenterY + maxDiscR + 58;
  const hzRowH = 30;
  const hzStartY = hzHeaderY + 18;
  const height = hzStartY + list.length * hzRowH + 14;

  const defs: string[] = [];
  const discEls: string[] = [];

  list.forEach((w, idx) => {
    const cx = colW * (idx + 0.5);
    const color = CLASS_COLORS[w.cls] ?? "#64748b";
    const gradId = `cmp-grad-${idx}-${Math.abs(w.id.split("").reduce((a, c) => ((a << 5) - a + c.charCodeAt(0)) | 0, 0))}`;
    defs.push(`
      <radialGradient id="${gradId}" cx="34%" cy="30%" r="72%">
        <stop offset="0%" stop-color="${hexShade(color, 1.38)}" />
        <stop offset="52%" stop-color="${color}" />
        <stop offset="100%" stop-color="${hexShade(color, 0.24)}" />
      </radialGradient>
    `);

    const rVal = w.radiusEarth;
    const drawR = rVal !== null && Number.isFinite(rVal) ? clamp(rVal * pxPerEarth, minDiscR, maxDiscR) : 0;
    const name = w.planet.pl_name.length > 18 ? `${w.planet.pl_name.slice(0, 17)}…` : w.planet.pl_name;
    const rLabel = rVal !== null && Number.isFinite(rVal)
      ? `${w.radiusInferred ? "~" : ""}${rVal < 10 ? rVal.toFixed(2) : rVal.toFixed(1)} R⊕`
      : "Unknown R";
    const mLabel = w.massEarth !== null && Number.isFinite(w.massEarth)
      ? `${w.massInferred ? "~" : ""}${w.massEarth < 10 ? w.massEarth.toFixed(2) : Math.round(w.massEarth).toLocaleString("en-US")} M⊕`
      : "— M⊕";

    discEls.push(`
      <g>
        ${drawR > 0
          ? `<circle cx="${cx.toFixed(1)}" cy="${discCenterY.toFixed(1)}" r="${drawR.toFixed(1)}" fill="url(#${gradId})" stroke="rgba(255,255,255,0.18)" stroke-width="0.9" />`
          : `<circle cx="${cx.toFixed(1)}" cy="${discCenterY.toFixed(1)}" r="10" fill="none" stroke="rgba(148,163,184,0.45)" stroke-dasharray="2 2" />`
        }
        <circle cx="${cx.toFixed(1)}" cy="${discCenterY.toFixed(1)}" r="${earthPx.toFixed(1)}" fill="none" stroke="#60a5fa" stroke-width="1.25" stroke-dasharray="3 2.5" opacity="0.92" />
        <text x="${cx.toFixed(1)}" y="${(discCenterY + maxDiscR + 20).toFixed(1)}" text-anchor="middle" fill="#e8eefc" font-family="var(--font-sans, sans-serif)" font-size="11.5" font-weight="600">${escapeText(name)}</text>
        <text x="${cx.toFixed(1)}" y="${(discCenterY + maxDiscR + 34).toFixed(1)}" text-anchor="middle" fill="${color}" font-family="var(--font-mono, monospace)" font-size="9.5" font-weight="600">${escapeText(rLabel)} · ${escapeText(mLabel)}</text>
      </g>
    `);
  });

  // Mini habitable-zone strip: normalized per star so M-dwarf & G-dwarf worlds align!
  const labelW = Math.min(138, width * 0.25);
  const statusW = Math.min(112, width * 0.23);
  const barX0 = labelW + 8;
  const barX1 = width - statusW - 8;
  const barW = Math.max(120, barX1 - barX0);

  // Normalized coordinate:
  //   0.30..0.70 = optimistic HZ (recent Venus -> early Mars)
  //   conservative HZ sits proportionally inside that span
  //   <0.30 = inner/hot tail (log ratio), >0.70 = outer/cold tail (log ratio)
  const mapToHzBar = (a: number, optIn: number, optOut: number): { x: number; clamped: "low" | "high" | null } => {
    const span = Math.max(1e-6, optOut - optIn);
    if (a >= optIn && a <= optOut) {
      return { x: barX0 + (0.30 + 0.40 * ((a - optIn) / span)) * barW, clamped: null };
    }
    if (a < optIn) {
      const ratio = Math.log10(Math.max(a, optIn * 0.02) / optIn); // negative
      const t = clamp(1 + ratio / 1.7, 0, 1);
      return { x: barX0 + 0.30 * t * barW, clamped: a < optIn * 0.02 ? "low" : null };
    }
    const ratio = Math.log10(Math.min(a, optOut * 50) / optOut); // positive
    const t = clamp(ratio / 1.7, 0, 1);
    return { x: barX0 + (0.70 + 0.30 * t) * barW, clamped: a > optOut * 50 ? "high" : null };
  };

  const hzRows: string[] = [];
  list.forEach((w, idx) => {
    const ry = hzStartY + idx * hzRowH + hzRowH * 0.5;
    const barH = 12;
    const name = w.planet.pl_name.length > 18 ? `${w.planet.pl_name.slice(0, 17)}…` : w.planet.pl_name;
    const color = CLASS_COLORS[w.cls] ?? "#64748b";
    const { hzInner, hzOuter, hzInnerOptimistic, hzOuterOptimistic } = w.star;
    const hasHz = hzInner !== null && hzOuter !== null && hzInner > 0 && hzOuter > hzInner;
    const optIn = hasHz ? (hzInnerOptimistic !== null && hzInnerOptimistic <= hzInner ? hzInnerOptimistic : hzInner * 0.72) : 0;
    const optOut = hasHz ? (hzOuterOptimistic !== null && hzOuterOptimistic >= hzOuter ? hzOuterOptimistic : hzOuter * 1.35) : 1;

    const optX0 = barX0 + 0.30 * barW;
    const optW = 0.40 * barW;
    const conX0 = hasHz ? mapToHzBar(hzInner!, optIn, optOut).x : optX0 + 0.06 * optW;
    const conX1 = hasHz ? mapToHzBar(hzOuter!, optIn, optOut).x : optX0 + 0.94 * optW;

    let markerSvg = "";
    let statusText = "HZ unknown";
    let statusColor = "#93a4c4";

    if (hasHz && w.semiMajorAxis !== null && Number.isFinite(w.semiMajorAxis) && w.semiMajorAxis > 0) {
      const pos = mapToHzBar(w.semiMajorAxis, optIn, optOut);
      const aLabel = w.semiMajorAxis < 0.1 ? w.semiMajorAxis.toFixed(3) : w.semiMajorAxis.toFixed(2);
      if (w.hzStatus === "inside") {
        statusText = `${aLabel} AU · HZ`;
        statusColor = "#34d399";
      } else if (w.hzStatus === "outside-inner") {
        statusText = `${aLabel} AU · Hot`;
        statusColor = "#fb7185";
      } else if (w.hzStatus === "outside-outer") {
        statusText = `${aLabel} AU · Cold`;
        statusColor = "#60a5fa";
      } else {
        statusText = `${aLabel} AU`;
      }
      markerSvg = `
        <line x1="${pos.x.toFixed(1)}" y1="${(ry - 8).toFixed(1)}" x2="${pos.x.toFixed(1)}" y2="${(ry + 8).toFixed(1)}" stroke="#e8eefc" stroke-width="1" opacity="0.55" />
        <circle cx="${pos.x.toFixed(1)}" cy="${ry.toFixed(1)}" r="4.8" fill="${color}" stroke="#04060f" stroke-width="1.5" />
        <circle cx="${pos.x.toFixed(1)}" cy="${ry.toFixed(1)}" r="6.2" fill="none" stroke="rgba(255,255,255,0.65)" stroke-width="0.8" />
        ${pos.clamped === "low" ? `<polygon points="${barX0},${ry} ${barX0 + 5},${ry - 3.5} ${barX0 + 5},${ry + 3.5}" fill="#fb7185" />` : ""}
        ${pos.clamped === "high" ? `<polygon points="${barX1},${ry} ${barX1 - 5},${ry - 3.5} ${barX1 - 5},${ry + 3.5}" fill="#60a5fa" />` : ""}
      `;
    }

    hzRows.push(`
      <g>
        <text x="${(barX0 - 10).toFixed(1)}" y="${(ry + 3.5).toFixed(1)}" text-anchor="end" fill="#e8eefc" font-family="var(--font-sans, sans-serif)" font-size="10.5" font-weight="500">${escapeText(name)}</text>
        <rect x="${barX0.toFixed(1)}" y="${(ry - barH / 2).toFixed(1)}" width="${barW.toFixed(1)}" height="${barH}" rx="4" fill="rgba(148,163,184,0.09)" stroke="rgba(148,163,184,0.16)" stroke-width="0.8" />
        <rect x="${optX0.toFixed(1)}" y="${(ry - barH / 2).toFixed(1)}" width="${optW.toFixed(1)}" height="${barH}" fill="rgba(251,191,36,0.17)" />
        <rect x="${conX0.toFixed(1)}" y="${(ry - barH / 2).toFixed(1)}" width="${Math.max(2, conX1 - conX0).toFixed(1)}" height="${barH}" fill="rgba(52,211,153,0.32)" stroke="rgba(52,211,153,0.68)" stroke-width="0.8" />
        ${markerSvg}
        <text x="${(barX1 + 10).toFixed(1)}" y="${(ry + 3.5).toFixed(1)}" text-anchor="start" fill="${statusColor}" font-family="var(--font-mono, monospace)" font-size="9.2" font-weight="600">${escapeText(statusText)}</text>
      </g>
    `);
  });

  const summary = `Size and habitable-zone comparison for ${list.map((w) => w.planet.pl_name).join(", ")}`;
  container.innerHTML = `
    <svg class="compare-visual-svg" viewBox="0 0 ${width.toFixed(0)} ${height.toFixed(0)}" width="100%" role="img" aria-label="${escapeText(summary)}">
      <defs>${defs.join("")}</defs>
      <text x="4" y="13" fill="#93a4c4" font-family="var(--font-mono, monospace)" font-size="9" letter-spacing="0.1em">RELATIVE SIZE (LINEAR RADIUS)</text>
      <text x="${(width - 4).toFixed(0)}" y="13" text-anchor="end" fill="#60a5fa" font-family="var(--font-mono, monospace)" font-size="8.8">--- Earth (1.0 R⊕)</text>
      ${discEls.join("")}
      <line x1="0" y1="${(hzHeaderY - 14).toFixed(1)}" x2="${width.toFixed(0)}" y2="${(hzHeaderY - 14).toFixed(1)}" stroke="rgba(148,163,184,0.14)" stroke-width="1" />
      <text x="4" y="${hzHeaderY.toFixed(1)}" fill="#93a4c4" font-family="var(--font-mono, monospace)" font-size="9" letter-spacing="0.1em">HABITABLE ZONE POSITION (NORMALIZED PER HOST STAR)</text>
      <text x="${(width - 4).toFixed(0)}" y="${hzHeaderY.toFixed(1)}" text-anchor="end" font-family="var(--font-mono, monospace)" font-size="8.5">
        <tspan fill="#fbbf24">■ Optimistic</tspan>
        <tspan fill="#64748b"> · </tspan>
        <tspan fill="#34d399">■ Conservative</tspan>
      </text>
      ${hzRows.join("")}
    </svg>
  `;
}

// --- Prebuilt axis presets --------------------------------------------------

function getter(path: string): (p: DerivedPlanet) => number | null {
  switch (path) {
    case "radius": return (p) => p.radiusEarth;
    case "mass": return (p) => p.massEarth;
    case "density": return (p) => p.density;
    case "period": return (p) => p.planet.pl_orbper ?? null;
    case "insolation": return (p) => p.insolation ?? p.planet.pl_insol ?? null;
    case "distance": return (p) => p.planet.sy_dist ?? null;
    case "year": return (p) => p.planet.disc_year;
    case "eqtemp": return (p) => p.equilibriumTemp;
    case "starTemp": return (p) => p.planet.st_teff ?? null;
    case "starRadius": return (p) => p.planet.st_rad ?? null;
    case "starMass": return (p) => p.planet.st_mass ?? null;
    case "luminosity": return (p) => p.star.luminosity;
    case "habitability": return (p) => p.habitability;
    case "esi": return (p) => p.esi;
    case "hzDistance": return (p) => (p.hzStatus === "inside" ? 0 : p.hzDistance ?? null);
    case "semiMajorAxis": return (p) => p.semiMajorAxis;
    default: return () => null;
  }
}

export const AXIS_PRESETS: Record<string, { label: string; scale: ScaleSpec["type"]; format: "int" | "num" | "log"; defaultDomain?: [number, number] }> = {
  radius: { label: "Radius (R⊕)", scale: "log", format: "log" },
  mass: { label: "Mass (M⊕)", scale: "log", format: "log" },
  density: { label: "Density (g/cm³)", scale: "log", format: "log" },
  period: { label: "Orbital period (days)", scale: "log", format: "log" },
  insolation: { label: "Insolation (S⊕)", scale: "log", format: "log" },
  distance: { label: "Distance (pc)", scale: "log", format: "log" },
  year: { label: "Discovery year", scale: "linear", format: "int" },
  eqtemp: { label: "Equilibrium temp (K)", scale: "linear", format: "int" },
  starTemp: { label: "Star Teff (K)", scale: "linear", format: "int" },
  starRadius: { label: "Star radius (R☉)", scale: "log", format: "log" },
  starMass: { label: "Star mass (M☉)", scale: "log", format: "log" },
  luminosity: { label: "Star luminosity (L☉)", scale: "log", format: "log" },
  habitability: { label: "Habitability index", scale: "linear", format: "num" },
  esi: { label: "Earth Similarity Index", scale: "linear", format: "num" },
  semiMajorAxis: { label: "Semi-major axis (AU)", scale: "log", format: "log" },
  hzDistance: { label: "Distance from HZ edge (AU)", scale: "linear", format: "num" },
};

/** Builds an AxisSpec (with a data-driven domain) for a preset key. */
export function axisSpec(key: string, planets: DerivedPlanet[]): AxisSpec {
  const preset = AXIS_PRESETS[key] ?? AXIS_PRESETS.radius;
  const get = getter(key);
  const values = planets.map(get).filter((v): v is number => v !== null && Number.isFinite(v) && (preset.scale === "log" ? v > 0 : true));
  let domain: [number, number];
  if (preset.scale === "log") {
    const min = values.length ? Math.min(...values) : 0.1;
    const max = values.length ? Math.max(...values) : 100;
    domain = [Math.max(min * 0.85, 1e-4), max * 1.15];
  } else {
    const min = values.length ? Math.min(...values) : 0;
    const max = values.length ? Math.max(...values) : 100;
    const pad = (max - min) * 0.04 || 1;
    const lo = min >= 0 ? Math.max(0, min - pad) : min - pad;
    domain = [lo, max + pad];
  }
  return { key, label: preset.label, scale: { type: preset.scale, domain, range: [0, 1] }, format: preset.format, get };
}

export { makeScale, ticksFor, fmt as formatTick };
export type { ScaleSpec, AxisSpec as ChartAxisSpec };

export const DEFAULT_COLOR_BY = (p: DerivedPlanet): string => CLASS_COLORS[p.cls] ?? "#64748b";
export { CLASS_COLORS, PLANET_CLASSES };
