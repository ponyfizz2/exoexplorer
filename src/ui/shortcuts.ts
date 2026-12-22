/**
 * KEYBOARD SHORTCUTS MODAL (`?`) — documents all navigation, search, 3D map,
 * dossier, and compare shortcuts in one crisp overlay.
 */

import { ICONS } from "./icons";

interface ShortcutGroup {
  title: string;
  items: { keys: string[]; label: string }[];
}

const GROUPS: ShortcutGroup[] = [
  {
    title: "Navigation",
    items: [
      { keys: ["1", "–", "5"], label: "Switch views (Galaxy, Atlas, Analytics, Worlds, Archive)" },
      { keys: ["←", "→"], label: "Cycle tabs when a tab button is focused" },
      { keys: ["?"], label: "Toggle this keyboard shortcuts modal" },
      { keys: ["Esc"], label: "Close dossier, Compare drawer, or modal" },
    ],
  },
  {
    title: "Search & Compare",
    items: [
      { keys: ["/"], label: "Focus search input in the active view" },
      { keys: ["c"], label: "Toggle Compare Worlds drawer" },
    ],
  },
  {
    title: "3D Galaxy Map",
    items: [
      { keys: ["Drag"], label: "Orbit around Sol or the data centre" },
      { keys: ["Scroll"], label: "Zoom smoothly across parsecs" },
      { keys: ["Click"], label: "Select a planet and open its dossier" },
    ],
  },
  {
    title: "System Dossier",
    items: [
      { keys: ["Space"], label: "Pause or resume orbital simulation" },
      { keys: ["O", "Z", "W"], label: "Camera presets: Orbit view, Close-up, Wide system" },
    ],
  },
];

export class ShortcutsModal {
  private root: HTMLElement;
  private open = false;
  private prevFocus: HTMLElement | null = null;

  constructor(root: HTMLElement) {
    this.root = root;
    this.root.innerHTML = `
      <div class="modal-backdrop" data-close-modal="1"></div>
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">
        <div class="modal-head">
          <div style="display:flex;align-items:center;gap:9px">
            <span style="width:17px;height:17px;display:inline-flex;color:var(--cyan)">${ICONS.keyboard}</span>
            <h2 id="shortcuts-title">Keyboard Shortcuts</h2>
          </div>
          <button class="btn btn--sm btn--icon" type="button" id="shortcuts-close" aria-label="Close keyboard shortcuts">${ICONS.close}</button>
        </div>
        <div class="shortcuts-grid">
          ${GROUPS.map((g) => `
            <section class="shortcut-group">
              <h3>${g.title}</h3>
              <ul>
                ${g.items.map((item) => `
                  <li>
                    <span class="shortcut-keys">${item.keys.map((k) => k === "–" ? `<span class="shortcut-sep">–</span>` : `<kbd>${k}</kbd>`).join("")}</span>
                    <span class="shortcut-desc">${item.label}</span>
                  </li>`).join("")}
              </ul>
            </section>`).join("")}
        </div>
        <p class="modal-foot">Tip: press <kbd>/</kbd> anywhere to search, or <kbd>Esc</kbd> to step back.</p>
      </div>
    `;

    this.root.querySelector<HTMLButtonElement>("#shortcuts-close")?.addEventListener("click", () => this.hide());
    this.root.querySelector("[data-close-modal]")?.addEventListener("click", () => this.hide());
  }

  get isOpen(): boolean { return this.open; }

  show(): void {
    if (this.open) return;
    this.prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.open = true;
    this.root.classList.add("open");
    this.root.setAttribute("aria-hidden", "false");
    this.root.querySelector<HTMLButtonElement>("#shortcuts-close")?.focus();
  }

  hide(): void {
    if (!this.open) return;
    this.open = false;
    this.root.classList.remove("open");
    this.root.setAttribute("aria-hidden", "true");
    this.prevFocus?.focus();
    this.prevFocus = null;
  }

  toggle(): void {
    this.open ? this.hide() : this.show();
  }
}
