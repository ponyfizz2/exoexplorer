/**
 * GUIDED TOURS — one-click astrophysics stories that reconfigure the 3D map,
 * filters, survey cones, and Time Machine to highlight real discoveries.
 */

import { escapeHtml } from "../lib/utils";
import { ICONS } from "./icons";

export type TourId = "trappist" | "peg51" | "jwst" | "closest" | "kepler";

export interface TourSpec {
  id: TourId;
  label: string;
  tag: string;
  story: string;
}

export const TOURS: TourSpec[] = [
  {
    id: "trappist",
    label: "TRAPPIST-1",
    tag: "7-world chain",
    story: "Seven Earth-sized worlds packed inside 0.06 AU of an ultra-cool dwarf star, locked in near-resonant orbital chains. Three (e, f, g) sit inside the conservative habitable zone.",
  },
  {
    id: "peg51",
    label: "51 Pegasi b (1995)",
    tag: "First Sun-like",
    story: "Discovered in 1995 by Mayor & Queloz via radial velocity, this 4.2-day hot Jupiter overturned planet-formation theory and rewound astronomy into the exoplanet era.",
  },
  {
    id: "jwst",
    label: "JWST Targets",
    tag: "Spectra",
    story: "Focusing on exoplanets with transmission or emission spectroscopy — where starlight filters through alien atmospheres to reveal water, CO₂, methane, and clouds.",
  },
  {
    id: "closest",
    label: "Closest Earth-Sized",
    tag: "< 200 pc",
    story: "Zooming into our immediate solar neighbourhood on a strictly linear distance scale to spotlight nearby rocky worlds (≤ 1.8 R⊕) closest to Earth.",
  },
  {
    id: "kepler",
    label: "Kepler Bias Cone",
    tag: "l=76° b=+13°",
    story: "Flying toward Cygnus (l ≈ 76.3°, b ≈ +13.0°) with observational survey cones enabled — showing why over 40% of known worlds cluster inside Kepler's single deep stare.",
  },
];

export function renderToursBar(host: HTMLElement, activeTour: TourId | null, onSelect: (id: TourId) => void, onClear: () => void): void {
  host.innerHTML = `
    <div class="tours-label">${ICONS.compass}<span>Guided Tours</span></div>
    <div class="tours-list" role="group" aria-label="Guided tours">
      ${TOURS.map((t) => `
        <button class="tour-pill${activeTour === t.id ? " active" : ""}" type="button" data-tour="${t.id}" aria-pressed="${activeTour === t.id}">
          <b>${escapeHtml(t.label)}</b>
          <span>${escapeHtml(t.tag)}</span>
        </button>`).join("")}
      ${activeTour ? `<button class="tour-clear" type="button" id="tour-clear" title="Clear active tour">${ICONS.close} Exit tour</button>` : ""}
    </div>
  `;

  host.querySelectorAll<HTMLButtonElement>("[data-tour]").forEach((btn) => {
    btn.addEventListener("click", () => onSelect(btn.dataset.tour as TourId));
  });
  host.querySelector<HTMLButtonElement>("#tour-clear")?.addEventListener("click", onClear);
}
