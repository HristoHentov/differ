// Virtualized file tree (Changed / All files).
import type { FileEntry, Thread } from "./api";
import { fuzzy } from "./palette";

const ROW_H = 24;
const OVERSCAN = 15;

export type TreeMode = "changed" | "all";

export interface TreeData {
  files: FileEntry[];
  allFiles: string[] | null;
  isRead: (path: string) => boolean;
  threads: Thread[];
  current: string | null;
  mode: TreeMode;
  filter: string;
  /** Shown instead of "No changes" when there is nothing to list (e.g. no repository open). */
  empty?: string;
}

export interface TreeHooks {
  open(path: string): void;
  toggleRead(path: string): void;
  focusEditor(): void;
  focusFilter(): void;
}

type Row =
  | { kind: "dir"; key: string; path: string; name: string; depth: number; open: boolean; count: number }
  | { kind: "file"; key: string; path: string; name: string; depth: number; entry?: FileEntry }
  | { kind: "note"; key: string; text: string }
  | { kind: "header"; key: string; text: string; open: boolean };

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: { name: string; path: string }[];
  changed: number;
}

function buildTree(paths: string[], changed: Set<string>): DirNode {
  const root: DirNode = { name: "", path: "", dirs: new Map(), files: [], changed: 0 };
  for (const p of paths) {
    const parts = p.split("/");
    let node = root;
    if (changed.has(p)) root.changed++;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = node.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [], changed: 0 };
        node.dirs.set(seg, next);
      }
      if (changed.has(p)) next.changed++;
      node = next;
    }
    node.files.push({ name: parts[parts.length - 1], path: p });
  }
  return root;
}

const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

export class FileTree {
  readonly el: HTMLDivElement;
  private spacer: HTMLDivElement;
  private layer: HTMLDivElement;
  private rows: Row[] = [];
  private data: TreeData | null = null;
  private dirState = new Map<string, boolean>(); // mode:path -> open
  private readOpen = false;
  selected = 0;
  private raf = 0;

  constructor(
    parent: HTMLElement,
    private hooks: TreeHooks,
  ) {
    this.el = document.createElement("div");
    this.el.className = "tree";
    this.el.tabIndex = 0;
    this.spacer = document.createElement("div");
    this.spacer.className = "tree-spacer";
    this.layer = document.createElement("div");
    this.layer.className = "tree-layer";
    this.spacer.append(this.layer);
    this.el.append(this.spacer);
    parent.append(this.el);
    this.el.addEventListener("scroll", () => this.schedule(), { passive: true });
    this.el.addEventListener("keydown", (e) => this.onKey(e));
    this.el.addEventListener("focus", () => this.schedule());
    this.el.addEventListener("blur", () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.el);
  }

  setData(d: TreeData) {
    const prevKey = this.rows[this.selected]?.key;
    this.data = d;
    this.rows = this.buildRows();
    let idx = prevKey ? this.rows.findIndex((r) => r.key === prevKey) : -1;
    if (idx < 0 && d.current) idx = this.rows.findIndex((r) => r.kind === "file" && r.path === d.current);
    this.selected = Math.max(0, Math.min(idx < 0 ? this.selected : idx, this.rows.length - 1));
    this.schedule();
  }

  /** Visible file order (for next/prev). */
  visibleFiles(): string[] {
    return this.rows.filter((r): r is Extract<Row, { kind: "file" }> => r.kind === "file").map((r) => r.path);
  }

  reveal(path: string) {
    const i = this.rows.findIndex((r) => r.kind === "file" && r.path === path);
    if (i >= 0) {
      this.selected = i;
      this.scrollToSelected();
      this.schedule();
    }
  }

  focus() {
    this.el.focus();
    this.scrollToSelected();
    this.schedule();
  }

  private isOpen(path: string, dflt: boolean): boolean {
    const k = `${this.data!.mode}:${path}`;
    return this.dirState.has(k) ? this.dirState.get(k)! : dflt;
  }

  private setOpen(path: string, open: boolean) {
    this.dirState.set(`${this.data!.mode}:${path}`, open);
  }

  private emit(out: Row[], node: DirNode, depth: number, changed: Set<string>, entries: Map<string, FileEntry>, allOpen: boolean) {
    const dirs = [...node.dirs.values()].sort((a, b) => cmp(a.name, b.name));
    for (let d of dirs) {
      // Compact single-child folder chains (a/b/c).
      let name = d.name;
      while (d.files.length === 0 && d.dirs.size === 1) {
        const only = [...d.dirs.values()][0];
        name += "/" + only.name;
        d = only;
      }
      const mode = this.data!.mode;
      const dflt = allOpen || mode === "changed" || d.changed > 0;
      const open = allOpen ? true : this.isOpen(d.path, dflt);
      out.push({ kind: "dir", key: `d:${d.path}`, path: d.path, name, depth, open, count: d.changed });
      if (open) this.emit(out, d, depth + 1, changed, entries, allOpen);
    }
    const files = [...node.files].sort((a, b) => cmp(a.name, b.name));
    for (const f of files) {
      out.push({ kind: "file", key: `f:${f.path}`, path: f.path, name: f.name, depth, entry: entries.get(f.path) });
    }
  }

  private buildRows(): Row[] {
    const d = this.data!;
    const entries = new Map(d.files.map((f) => [f.path, f]));
    const changed = new Set(d.files.map((f) => f.path));
    const filt = (paths: string[]) => (d.filter ? paths.filter((p) => fuzzy(d.filter, p) !== null) : paths);
    const out: Row[] = [];
    const allOpen = !!d.filter;
    if (d.mode === "changed") {
      const unread = filt(d.files.filter((f) => !d.isRead(f.path)).map((f) => f.path));
      const read = filt(d.files.filter((f) => d.isRead(f.path)).map((f) => f.path));
      this.emit(out, buildTree(unread, changed), 0, changed, entries, allOpen);
      if (!unread.length) {
        const text = d.files.length ? "All files read ✓" : (d.empty ?? "No changes");
        out.push({ kind: "note", key: d.empty && !d.files.length ? "note:empty" : "note:allread", text });
      }
      if (read.length) {
        out.push({ kind: "header", key: "h:read", text: `READ (${read.length})`, open: this.readOpen || allOpen });
        if (this.readOpen || allOpen) this.emit(out, buildTree(read, changed), 0, changed, entries, allOpen);
      }
    } else {
      const all = new Set<string>(d.allFiles ?? []);
      for (const f of d.files) all.add(f.path);
      const paths = filt([...all].sort());
      this.emit(out, buildTree(paths, changed), 0, changed, entries, allOpen);
    }
    return out;
  }

  private schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.render();
    });
  }

  private render() {
    const d = this.data;
    if (!d) return;
    this.spacer.style.height = this.rows.length * ROW_H + "px";
    const top = this.el.scrollTop;
    const h = this.el.clientHeight || 600;
    const first = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
    const last = Math.min(this.rows.length, Math.ceil((top + h) / ROW_H) + OVERSCAN);
    this.layer.style.transform = `translateY(${first * ROW_H}px)`;
    this.layer.textContent = "";
    const counts = new Map<string, { n: number; user: boolean }>();
    for (const t of d.threads) {
      if (t.status !== "open") continue;
      const c = counts.get(t.file) ?? { n: 0, user: false };
      c.n++;
      if (t.waitingOn === "user") c.user = true;
      counts.set(t.file, c);
    }
    const focused = document.activeElement === this.el;
    for (let i = first; i < last; i++) {
      const r = this.rows[i];
      const row = document.createElement("div");
      row.className = "tree-row";
      if (i === this.selected && focused) row.classList.add("selected");
      row.style.height = ROW_H + "px";
      row.addEventListener("mousedown", (e) => {
        if ((e.target as HTMLElement).closest(".chk")) e.preventDefault();
      });
      row.addEventListener("click", (e) => this.click(i, e));
      if (r.kind === "dir") {
        row.classList.add("dir");
        row.style.paddingLeft = 8 + 12 * r.depth + "px";
        row.innerHTML = `<span class="twisty">${r.open ? "▾" : "▸"}</span><span class="name"></span>${
          r.count ? `<span class="dcount">${r.count}</span>` : ""
        }`;
        row.querySelector(".name")!.textContent = r.name;
      } else if (r.kind === "file") {
        const e = r.entry;
        const read = e ? d.isRead(r.path) : false;
        row.classList.add("file");
        if (!e) row.classList.add("unchanged");
        if (read) row.classList.add("read");
        if (e?.status === "D") row.classList.add("deleted");
        if (r.path === d.current) row.classList.add("current");
        row.style.paddingLeft = 8 + 12 * r.depth + "px";
        const c = counts.get(r.path);
        row.innerHTML =
          (e ? `<span class="chk">${read ? "☑" : "☐"}</span>` : `<span class="chk none"></span>`) +
          `<span class="name"></span>` +
          (c ? `<span class="badge${c.user ? " user" : ""}">💬${c.n}</span>` : "") +
          (e && !e.binary ? `<span class="stat"><span class="add">+${e.additions}</span> <span class="del">-${e.deletions}</span></span>` : "") +
          (e ? `<span class="st st-${e.status}">${e.status}</span>` : "");
        row.querySelector(".name")!.textContent = r.name;
        row.title = r.path + (e?.oldPath ? ` ← ${e.oldPath}` : "");
      } else if (r.kind === "header") {
        row.classList.add("header");
        row.innerHTML = `<span class="twisty">${r.open ? "▾" : "▸"}</span><span class="name">${r.text}</span>`;
      } else {
        row.classList.add("note");
        if (r.key === "note:empty") row.classList.add("dim");
        row.textContent = r.text;
      }
      this.layer.append(row);
    }
  }

  private click(i: number, e: MouseEvent) {
    this.selected = i;
    const r = this.rows[i];
    if (r.kind === "file" && (e.target as HTMLElement).closest(".chk") && r.entry) {
      this.hooks.toggleRead(r.path);
      return;
    }
    this.activate(i, true);
  }

  private activate(i: number, fromMouse = false) {
    const r = this.rows[i];
    if (!r) return;
    if (r.kind === "dir") {
      this.setOpen(r.path, !r.open);
      this.setData(this.data!);
    } else if (r.kind === "header") {
      this.readOpen = !this.readOpen;
      this.setData(this.data!);
    } else if (r.kind === "file") {
      this.hooks.open(r.path);
      if (!fromMouse) this.el.focus();
    }
    this.schedule();
  }

  private scrollToSelected() {
    const top = this.selected * ROW_H;
    if (top < this.el.scrollTop) this.el.scrollTop = top;
    else if (top + ROW_H > this.el.scrollTop + this.el.clientHeight) this.el.scrollTop = top + ROW_H - this.el.clientHeight;
  }

  private moveTo(i: number) {
    this.selected = Math.max(0, Math.min(this.rows.length - 1, i));
    this.scrollToSelected();
    this.schedule();
  }

  private parentIndex(i: number): number {
    const r = this.rows[i];
    if (!r || !("depth" in r) || r.depth === 0) return -1;
    for (let j = i - 1; j >= 0; j--) {
      const p = this.rows[j];
      if (p.kind === "dir" && p.depth < r.depth) return j;
    }
    return -1;
  }

  private onKey(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const r = this.rows[this.selected];
    let handled = true;
    switch (e.key) {
      case "j":
      case "ArrowDown":
        this.moveTo(this.selected + 1);
        break;
      case "k":
      case "ArrowUp":
        this.moveTo(this.selected - 1);
        break;
      case "PageDown":
        this.moveTo(this.selected + 20);
        break;
      case "PageUp":
        this.moveTo(this.selected - 20);
        break;
      case "g":
      case "Home":
        this.moveTo(0);
        break;
      case "G":
      case "End":
        this.moveTo(this.rows.length - 1);
        break;
      case "Enter":
      case "l":
      case "o":
      case "ArrowRight":
        if (r?.kind === "dir" && r.open && e.key !== "Enter" && e.key !== "o") this.moveTo(this.selected + 1);
        else this.activate(this.selected);
        break;
      case "h":
      case "ArrowLeft":
        if ((r?.kind === "dir" && r.open) || (r?.kind === "header" && r.open)) this.activate(this.selected);
        else {
          const p = this.parentIndex(this.selected);
          if (p >= 0) this.moveTo(p);
        }
        break;
      case " ":
      case "m":
      case "x":
        if (r?.kind === "file" && r.entry) this.hooks.toggleRead(r.path);
        break;
      case "/":
        this.hooks.focusFilter();
        break;
      case "Escape":
        this.hooks.focusEditor();
        break;
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
}
