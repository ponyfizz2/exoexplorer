/**
 * COMPARE WORLDS DRAWER — side-by-side comparison of up to 4 selected worlds
 * plus an optional Earth baseline, pairing scaled visuals with crisp metrics.
 */

import { CLASS_COLORS } from "../lib/astronomy";
import type { DerivedPlanet } from "../lib/types";
import { escapeHtml, formatLightYears, formatMass, formatPeriod, formatRadius, formatTemp, temperatureColor } from "../lib/utils";
import { renderCompareVisual } from "../render/charts";
import { ICONS } from "./icons";
import { spectraCount, swatchStyle } from "./dom";

export const MAX_COMPARE = 4;

export interface CompareCallbacks {
  onOpenDetail: (id: string) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  onToggleEarth: (include: boolean) => void;
  onClose: () => void;
}

export class CompareDrawer {
  private ids: string[] = [];
  private open = false;
  private includeEarth = true;
  private root: HTMLElement;
  private callbacks: CompareCallbacks;
  private lookup: (id: string) => DerivedPlanet | undefined;
  private getEarth: () => DerivedPlanet | undefined;

  constructor(
    root: HTMLElement,
    lookup: (id: string) => DerivedPlanet | undefined,
    getEarth: () => DerivedPlanet | undefined,
    callbacks: CompareCallbacks,
  ) {
    this.root = root;
    this.lookup = lookup;
    this.getEarth = getEarth;
    this.callbacks = callbacks;
  }

  get selectedIds(): readonly string[] { return this.ids; }
  get isOpen(): boolean { return this.open; }
  get size(): number { return this.ids.length; }

  has(id: string): boolean { return this.ids.includes(id); }

  setIds(ids: string[]): void {
    this.ids = ids.slice(0, MAX_COMPARE);
    this.render();
  }

  toggle(id: string): "added" | "removed" | "full" {
    const idx = this.ids.indexOf(id);
    if (idx >= 0) {
      this.ids.splice(idx, 1);
      this.render();
      return "removed";
    }
    if (this.ids.length >= MAX_COMPARE) return "full";
    this.ids.push(id);
    this.render();
    return "added";
  }

  remove(id: string): void {
    this.ids = this.ids.filter((x) => x !== id);
    if (this.ids.length === 0) this.open = false;
    this.render();
  }

  clear(): void {
    this.ids = [];
    this.open = false;
    this.render();
  }

  setOpen(open: boolean): void {
    this.open = open;
    this.render();
  }

  toggleOpen(): void {
    this.open = !this.open;
    this.render();
  }

  setIncludeEarth(include: boolean): void {
    this.includeEarth = include;
    this.render();
  }

  render(): void {
    this.root.classList.toggle("open", this.open);
    this.root.setAttribute("aria-hidden", String(!this.open));

    const worlds = this.ids.map((id) => this.lookup(id)).filter((d): d is DerivedPlanet => Boolean(d));
    const earth = this.includeEarth ? this.getEarth() : undefined;
    const displayed = earth && !worlds.some((w) => w.id === earth.id) ? [earth, ...worlds] : worlds;

    const showSurfTemp = displayed.some((w) => w.planet.surfacetemp !== undefined);

    const rows: { label: string; render: (d: DerivedPlanet) => string }[] = [
      { label: "Class", render: (d) => `<span style="color:${CLASS_COLORS[d.cls]}">${escapeHtml(d.cls)}</span>` },
      { label: "Radius", render: (d) => { const r = formatRadius(d.radiusEarth); return `${r.value} <small>${r.unit}${d.radiusInferred ? " est" : ""}</small>`; } },
      { label: "Mass", render: (d) => { const m = formatMass(d.massEarth); return `${m.value} <small>${m.unit}${d.massInferred ? " est" : ""}</small>`; } },
      { label: "Density", render: (d) => d.density === null ? "—" : `${d.density.toFixed(2)} <small>g/cm³</small>` },
      { label: "Gravity", render: (d) => d.gravity === null ? "—" : `${d.gravity.toFixed(2)} <small>g</small>` },
      { label: "Eq. temp", render: (d) => { const t = formatTemp(d.equilibriumTemp); return `<span style="color:${temperatureColor(d.equilibriumTemp)}">${t.value} <small>${t.unit}</small></span>`; } },
      ...(showSurfTemp ? [{
        label: "Surface temp",
        render: (d: DerivedPlanet) => d.planet.surfacetemp === undefined ? "—" : `<span style="color:${temperatureColor(d.planet.surfacetemp)}">${formatTemp(d.planet.surfacetemp).value} <small>K</small></span>`,
      }] : []),
      { label: "Insolation", render: (d) => d.insolation === null ? "—" : `${d.insolation >= 100 ? d.insolation.toFixed(0) : d.insolation.toFixed(2)} <small>S⊕</small>` },
      { label: "Period", render: (d) => formatPeriod(d.planet.pl_orbper) },
      { label: "Semi-major axis", render: (d) => d.semiMajorAxis === null ? "—" : `${d.semiMajorAxis < 0.01 ? d.semiMajorAxis.toExponential(2) : d.semiMajorAxis.toFixed(3)} <small>AU</small>` },
      { label: "Habitable zone", render: (d) => d.hzStatus === "inside" ? `<span style="color:var(--emerald)">Inside HZ</span>` : d.hzStatus === "outside-inner" ? `<span style="color:var(--rose)">Too hot</span>` : d.hzStatus === "outside-outer" ? `<span style="color:var(--cyan)">Too cold</span>` : "—" },
      { label: "ESI", render: (d) => d.esi === null ? "—" : `<b>${d.esi.toFixed(3)}</b>` },
      { label: "Habitability", render: (d) => `<b style="color:${d.habitability >= 60 ? "var(--emerald)" : d.habitability >= 35 ? "var(--amber)" : "var(--rose)"}">${d.habitability.toFixed(1)}</b><small>/100</small>` },
      { label: "Distance", render: (d) => d.id === "Earth" ? "0 ly" : formatLightYears(d.planet.sy_dist) },
      { label: "Host / SpType", render: (d) => `${escapeHtml(d.planet.hostname)} <small>${escapeHtml(d.star.spectralClass)}</small>` },
      { label: "Spectra", render: (d) => { const n = spectraCount(d); return n > 0 ? `<span style="color:var(--violet)">${n}</span>` : "—"; } },
    ];

    this.root.innerHTML = `
      <div class="compare-sheet">
        <div class="compare-head">
          <div style="display:flex;align-items:center;gap:10px;min-width:0">
            <span style="width:16px;height:16px;display:inline-flex;color:var(--cyan)">${ICONS.compare}</span>
            <h2>Compare Worlds</h2>
            <span class="chip chip--info">${worlds.length} / ${MAX_COMPARE} selected</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <label class="switch">
              <input type="checkbox" id="cmp-earth" ${this.includeEarth ? "checked" : ""} />
              <span class="switch-track"></span>
              <span>Earth baseline</span>
            </label>
            ${worlds.length ? `<button class="btn btn--sm btn--ghost" type="button" id="cmp-clear">${ICONS.trash} Clear all</button>` : ""}
            <button class="btn btn--sm btn--icon" type="button" id="cmp-close" aria-label="Close compare drawer">${ICONS.close}</button>
          </div>
        </div>

        ${displayed.length === 0 ? `
          <div class="compare-empty">
            <p>Select up to ${MAX_COMPARE} exoplanets using the <b>Compare</b> button on any Atlas card, leaderboard row, or world dossier.</p>
          </div>
        ` : `
          <div class="compare-body">
            <div class="compare-visual-host" id="compare-visual"></div>
            <div class="compare-table-wrap">
              <table class="compare-table">
                <thead>
                  <tr>
                    <th>Metric</th>
                    ${displayed.map((d) => {
                      const isBaseline = earth && d.id === earth.id && !this.ids.includes(d.id);
                      return `<th>
                        <div class="cmp-col-head">
                          <span class="planet-swatch cmp-swatch" style="${swatchStyle(d)}"></span>
                          <div style="min-width:0">
                            ${isBaseline
                              ? `<span class="cmp-name">${escapeHtml(d.planet.pl_name)} <em class="cmp-base">baseline</em></span>`
                              : `<button class="cmp-name-btn" type="button" data-cmp-open="${escapeHtml(d.id)}">${escapeHtml(d.planet.pl_name)}</button>`}
                            <div class="cmp-sub">${escapeHtml(d.planet.hostname)} · ${d.planet.disc_year > 0 ? d.planet.disc_year : "Sol"}</div>
                          </div>
                          ${!isBaseline ? `<button class="cmp-rm" type="button" data-cmp-rm="${escapeHtml(d.id)}" aria-label="Remove ${escapeHtml(d.planet.pl_name)}">${ICONS.close}</button>` : ""}
                        </div>
                      </th>`;
                    }).join("")}
                  </tr>
                </thead>
                <tbody>
                  ${rows.map((r) => `
                    <tr>
                      <td class="cmp-label">${r.label}</td>
                      ${displayed.map((d) => `<td>${r.render(d)}</td>`).join("")}
                    </tr>`).join("")}
                </tbody>
              </table>
            </div>
          </div>
        `}
      </div>
    `;

    this.root.querySelector<HTMLButtonElement>("#cmp-close")?.addEventListener("click", () => {
      this.open = false;
      this.render();
      this.callbacks.onClose();
    });
    this.root.querySelector<HTMLButtonElement>("#cmp-clear")?.addEventListener("click", () => {
      this.callbacks.onClear();
    });
    this.root.querySelector<HTMLInputElement>("#cmp-earth")?.addEventListener("change", (event) => {
      const checked = (event.target as HTMLInputElement).checked;
      this.includeEarth = checked;
      this.render();
      this.callbacks.onToggleEarth(checked);
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-cmp-rm]").forEach((btn) => {
      btn.addEventListener("click", () => this.callbacks.onRemove(btn.dataset.cmpRm!));
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-cmp-open]").forEach((btn) => {
      btn.addEventListener("click", () => this.callbacks.onOpenDetail(btn.dataset.cmpOpen!));
    });

    if (this.open && displayed.length > 0) {
      const host = this.root.querySelector<HTMLElement>("#compare-visual");
      if (host) {
        window.requestAnimationFrame(() => renderCompareVisual(host, displayed));
      }
    }
  }
}
