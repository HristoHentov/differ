// Search panel (sidebar): ripgrep over changed files or the whole repo.
import { api, isMac, type SearchResult } from "./api";

export interface SearchHooks {
  repo(): string;
  changedPaths(): string[];
  open(path: string, line0: number, col: number, focusEditor: boolean): void;
  focusEditor(): void;
}

interface FlatHit {
  path: string;
  line: number; // 1-based
  col: number;
  endCol: number;
  el: HTMLElement;
}

const alt = isMac ? "⌥" : "Alt+";

export class SearchPanel {
  readonly el: HTMLDivElement;
  readonly input: HTMLInputElement;
  private optCase: HTMLButtonElement;
  private optRegex: HTMLButtonElement;
  private optRepo: HTMLButtonElement;
  private statusEl: HTMLDivElement;
  private results: HTMLDivElement;
  private hits: FlatHit[] = [];
  private cur = -1;
  private timer = 0;
  private seq = 0;
  kase = false;
  regex = false;
  wholeRepo = false;

  constructor(
    parent: HTMLElement,
    private hooks: SearchHooks,
  ) {
    this.el = document.createElement("div");
    this.el.className = "search-panel";
    this.el.innerHTML = `
      <div class="search-row">
        <input class="search-input" placeholder="Search changes…" spellcheck="false" autocomplete="off"/>
        <button class="opt" data-opt="case" title="Match case (${alt}C)">Aa</button>
        <button class="opt" data-opt="regex" title="Regex (${alt}R)">.*</button>
        <button class="opt" data-opt="repo" title="Whole repo (${alt}A)">Repo</button>
      </div>
      <div class="search-status"></div>
      <div class="search-results"></div>`;
    parent.append(this.el);
    this.input = this.el.querySelector(".search-input")!;
    this.optCase = this.el.querySelector('[data-opt="case"]')!;
    this.optRegex = this.el.querySelector('[data-opt="regex"]')!;
    this.optRepo = this.el.querySelector('[data-opt="repo"]')!;
    this.statusEl = this.el.querySelector(".search-status")!;
    this.results = this.el.querySelector(".search-results")!;
    for (const b of [this.optCase, this.optRegex, this.optRepo]) {
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => this.toggle(b.dataset.opt!));
    }
    this.input.addEventListener("input", () => this.schedule());
    this.input.addEventListener("keydown", (e) => this.onKey(e));
  }

  focus() {
    this.input.focus();
    this.input.select();
  }

  toggle(opt: string) {
    if (opt === "case") this.kase = !this.kase;
    if (opt === "regex") this.regex = !this.regex;
    if (opt === "repo") this.wholeRepo = !this.wholeRepo;
    this.optCase.classList.toggle("on", this.kase);
    this.optRegex.classList.toggle("on", this.regex);
    this.optRepo.classList.toggle("on", this.wholeRepo);
    this.input.placeholder = this.wholeRepo ? "Search repo…" : "Search changes…";
    this.schedule(0);
  }

  schedule(ms = 150) {
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.run(), ms);
  }

  async run() {
    const q = this.input.value;
    const my = ++this.seq;
    if (!q) {
      this.render(null);
      return;
    }
    try {
      const r = await api.search(this.hooks.repo(), q, this.regex, this.kase, this.wholeRepo ? null : this.hooks.changedPaths());
      if (my === this.seq) this.render(r);
    } catch (e) {
      if (my === this.seq) {
        this.results.textContent = "";
        this.statusEl.textContent = String(e).replace(/^Error: /, "");
      }
    }
  }

  private render(r: SearchResult | null) {
    this.results.textContent = "";
    this.hits = [];
    this.cur = -1;
    if (!r) {
      this.statusEl.textContent = "";
      return;
    }
    this.statusEl.textContent = `${r.total}${r.truncated ? "+" : ""} results in ${r.files} files · ${r.ms}ms`;
    for (const f of r.results) {
      const head = document.createElement("div");
      head.className = "sr-file";
      const slash = f.path.lastIndexOf("/");
      const b = document.createElement("b");
      b.textContent = f.path.slice(slash + 1);
      const dir = document.createElement("span");
      dir.className = "dim";
      dir.textContent = slash > 0 ? " " + f.path.slice(0, slash) : "";
      head.append(b, dir);
      this.results.append(head);
      for (const h of f.hits) {
        const row = document.createElement("div");
        row.className = "sr-hit";
        const ln = document.createElement("span");
        ln.className = "sr-line";
        ln.textContent = String(h.line);
        const txt = document.createElement("span");
        txt.className = "sr-text";
        const start = Math.max(0, h.col - 40);
        const pre = (start > 0 ? "…" : "") + h.text.slice(start, h.col).replace(/^\s+/, "");
        const mark = document.createElement("mark");
        mark.textContent = h.text.slice(h.col, h.endCol);
        txt.append(document.createTextNode(pre), mark, document.createTextNode(h.text.slice(h.endCol, h.endCol + 200)));
        row.append(ln, txt);
        const idx = this.hits.length;
        row.addEventListener("mousedown", (e) => e.preventDefault());
        row.addEventListener("click", () => this.select(idx, true));
        this.results.append(row);
        this.hits.push({ path: f.path, line: h.line, col: h.col, endCol: h.endCol, el: row });
      }
    }
  }

  private select(i: number, open: boolean, focusEditor = false) {
    if (!this.hits.length) return;
    this.cur = ((i % this.hits.length) + this.hits.length) % this.hits.length;
    this.hits.forEach((h, j) => h.el.classList.toggle("selected", j === this.cur));
    const h = this.hits[this.cur];
    h.el.scrollIntoView({ block: "nearest" });
    if (open) this.hooks.open(h.path, h.line - 1, h.col, focusEditor);
  }

  /** F4 / ⇧F4 */
  next(dir: 1 | -1) {
    if (!this.hits.length) return false;
    this.select(this.cur < 0 ? (dir > 0 ? 0 : -1) : this.cur + dir, true);
    return true;
  }

  private onKey(e: KeyboardEvent) {
    const altOnly = e.altKey && !e.metaKey && !e.ctrlKey;
    const code = e.code;
    if (altOnly && code === "KeyC") return this.consume(e, () => this.toggle("case"));
    if (altOnly && code === "KeyR") return this.consume(e, () => this.toggle("regex"));
    if (altOnly && code === "KeyA") return this.consume(e, () => this.toggle("repo"));
    if (e.key === "ArrowDown") return this.consume(e, () => this.select(this.cur + 1, false));
    if (e.key === "ArrowUp") return this.consume(e, () => this.select(this.cur - 1, false));
    if (e.key === "Enter") return this.consume(e, () => this.select(this.cur < 0 ? 0 : this.cur, true, true));
    if (e.key === "Escape") return this.consume(e, () => this.hooks.focusEditor());
  }

  private consume(e: KeyboardEvent, f: () => void) {
    e.preventDefault();
    e.stopPropagation();
    f();
  }
}
