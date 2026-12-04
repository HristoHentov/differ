// Command palette / quick pick overlay.
import { isMac } from "./api";

export interface Item {
  icon?: string;
  label: string;
  detail?: string;
  hint?: string;
  indent?: number;
  run: () => void | Promise<void>;
}

export interface PaletteOptions {
  title?: string;
  placeholder?: string;
  /** Static items, filtered by `filter`, or a provider called on every input. */
  items?: Item[];
  provider?: (query: string) => Item[] | Promise<Item[]>;
  filter?: (query: string, items: Item[]) => Item[];
  value?: string;
  onEnterText?: (text: string) => void; // free-form entry (e.g. Custom compare)
}

/** Icons by kind. */
export const KIND_ICON: Record<string, string> = {
  file: "□",
  class: "C",
  struct: "S",
  record: "R",
  interface: "I",
  enum: "E",
  method: "m",
  function: "ƒ",
  constructor: "c",
  property: "p",
  event: "p",
  namespace: "{}",
  type: "T",
  cmd: "›",
  loc: "→",
};

export class Palette {
  private el: HTMLDivElement;
  private input: HTMLInputElement;
  private list: HTMLDivElement;
  private titleEl: HTMLDivElement;
  private items: Item[] = [];
  private sel = 0;
  private opts: PaletteOptions = {};
  private restore: HTMLElement | null = null;
  private seq = 0;
  isOpen = false;

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "palette-backdrop";
    this.el.innerHTML = `<div class="palette"><div class="palette-title"></div><input class="palette-input" spellcheck="false" autocomplete="off"/><div class="palette-list"></div><div class="palette-foot">↑↓ move · ↵ open · Esc close</div></div>`;
    this.titleEl = this.el.querySelector(".palette-title")!;
    this.input = this.el.querySelector(".palette-input")!;
    this.list = this.el.querySelector(".palette-list")!;
    this.el.style.display = "none";
    document.body.append(this.el);
    this.el.addEventListener("mousedown", (e) => {
      if (e.target === this.el) this.close();
    });
    this.input.addEventListener("input", () => void this.refresh());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
  }

  open(opts: PaletteOptions) {
    if (!this.isOpen) {
      const a = document.activeElement as HTMLElement | null;
      this.restore = a && a !== document.body ? a : null;
    }
    this.opts = opts;
    this.isOpen = true;
    this.titleEl.textContent = opts.title ?? "";
    this.titleEl.style.display = opts.title ? "block" : "none";
    this.input.placeholder = opts.placeholder ?? "";
    this.input.value = opts.value ?? "";
    this.el.style.display = "block";
    this.input.focus();
    this.input.select();
    void this.refresh();
  }

  close(restoreFocus = true) {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.el.style.display = "none";
    this.list.textContent = "";
    if (restoreFocus && this.restore && this.restore.isConnected) this.restore.focus();
    this.restore = null;
  }

  contains(el: Element | null) {
    return !!el && this.el.contains(el);
  }

  private async refresh() {
    const q = this.input.value;
    const my = ++this.seq;
    let items: Item[];
    if (this.opts.provider) items = await this.opts.provider(q);
    else if (this.opts.filter) items = this.opts.filter(q, this.opts.items ?? []);
    else items = defaultFilter(q, this.opts.items ?? []);
    if (my !== this.seq || !this.isOpen) return;
    this.items = items;
    this.sel = 0;
    this.render();
  }

  private render() {
    this.list.textContent = "";
    if (!this.items.length) {
      const e = document.createElement("div");
      e.className = "palette-empty";
      e.textContent = this.opts.onEnterText ? "Press Enter to use this value" : "No results";
      this.list.append(e);
      return;
    }
    this.items.forEach((it, i) => {
      const row = document.createElement("div");
      row.className = "palette-row" + (i === this.sel ? " selected" : "");
      if (it.indent) row.style.paddingLeft = 12 + it.indent * 14 + "px";
      const icon = document.createElement("span");
      icon.className = "p-icon";
      icon.textContent = it.icon ?? "";
      const label = document.createElement("span");
      label.className = "p-label";
      label.textContent = it.label;
      row.append(icon, label);
      if (it.detail) {
        const d = document.createElement("span");
        d.className = "p-detail";
        d.textContent = it.detail;
        row.append(d);
      }
      if (it.hint) {
        const h = document.createElement("span");
        h.className = "p-hint";
        h.textContent = it.hint;
        row.append(h);
      }
      row.addEventListener("mousedown", (e) => e.preventDefault());
      row.addEventListener("click", () => {
        this.sel = i;
        this.choose();
      });
      this.list.append(row);
    });
    this.list.children[this.sel]?.scrollIntoView({ block: "nearest" });
  }

  private move(d: number) {
    if (!this.items.length) return;
    this.sel = Math.max(0, Math.min(this.items.length - 1, this.sel + d));
    this.render();
  }

  private choose() {
    const it = this.items[this.sel];
    const text = this.input.value;
    if (!it) {
      if (this.opts.onEnterText) {
        const f = this.opts.onEnterText;
        this.close(false);
        f(text);
      }
      return;
    }
    this.close(false);
    void it.run();
  }

  private onKey(e: KeyboardEvent) {
    e.stopPropagation();
    const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
    if (e.key === "ArrowDown" || (ctrl && (e.key === "n" || e.key === "j"))) {
      e.preventDefault();
      this.move(1);
    } else if (e.key === "ArrowUp" || (ctrl && (e.key === "p" || e.key === "k"))) {
      e.preventDefault();
      this.move(-1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      this.move(10);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      this.move(-10);
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.choose();
    } else if (e.key === "Escape") {
      e.preventDefault();
      this.close();
    }
  }
}

// ---------- fuzzy (TS version) ----------

/** Same scorer as Rust plus +40 if basename contains query, +100 if equals, −0.5×length. */
export function fuzzy(query: string, cand: string): number | null {
  if (!query) return -cand.length * 0.5;
  const q = query;
  const ql = q.toLowerCase();
  const cl = cand.toLowerCase();
  let score = 0;
  let qi = 0;
  let last = -2;
  for (let i = 0; i < cand.length && qi < q.length; i++) {
    if (cl[i] === ql[qi]) {
      score += 10;
      if (cand[i] === q[qi]) score += 2;
      if (i === 0) score += 30;
      if (last === i - 1) score += 15;
      const prev = cand[i - 1];
      if (i > 0 && ("_./-".includes(prev) || (cand[i] !== cand[i].toLowerCase() && cand[i] === cand[i].toUpperCase())))
        score += 10;
      last = i;
      qi++;
    }
  }
  if (qi < q.length) return null;
  if (cl === ql) score += 100;
  const base = cl.slice(cl.lastIndexOf("/") + 1);
  if (base.includes(ql)) score += 40;
  if (base === ql) score += 100;
  return score - 0.5 * cand.length;
}

function defaultFilter(q: string, items: Item[]): Item[] {
  if (!q) return items;
  const scored: [number, Item][] = [];
  for (const it of items) {
    const s = fuzzy(q, it.label + (it.detail ? " " + it.detail : ""));
    if (s !== null) scored.push([s, it]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  return scored.map((s) => s[1]);
}

export const MOD = isMac ? "⌘" : "Ctrl+";
