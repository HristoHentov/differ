// Differ frontend entry: layout, state, keyboard, navigation, polling.
import { Vim } from "@replit/codemirror-vim";
import {
  api,
  isMac,
  onOpenTarget,
  pickFolder,
  setWindowTitle,
  type Contents,
  type Loc,
  type Review,
  type Target,
  type Thread,
} from "./api";
import { hooks as annotationHooks } from "./annotations";
import { KIND_ICON, Palette, fuzzy, type Item } from "./palette";
import { SearchPanel } from "./search";
import { FileTree, type TreeMode } from "./tree";
import { Viewer, type Layout, type OpenFile, type Side } from "./viewer";

// ---------- settings ----------

interface Settings {
  layout: Layout;
  collapse: boolean;
  vim: boolean;
  treeMode: TreeMode;
  sidebar: boolean;
  sidebarWidth: number;
}

const DEFAULTS: Settings = { layout: "split", collapse: true, vim: false, treeMode: "changed", sidebar: true, sidebarWidth: 320 };

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem("differ.settings");
    if (raw) return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    /* ignore */
  }
  return { ...DEFAULTS };
}

function saveSettings() {
  try {
    localStorage.setItem("differ.settings", JSON.stringify(state.settings));
  } catch {
    /* ignore */
  }
}

// ---------- state ----------

interface NavEntry {
  path: string;
  side: Side;
  line0: number;
  col: number;
}

const state = {
  target: { repo: "" } as Target,
  review: null as Review | null,
  repoFiles: null as string[] | null,
  marks: {} as Record<string, string>,
  threads: [] as Thread[],
  current: null as string | null,
  settings: loadSettings(),
  filter: "",
  sideTab: "files" as "files" | "search",
  focus: "editor" as "editor" | "tree" | "filter" | "search" | "comment" | "other",
  back: [] as NavEntry[],
  forward: [] as NavEntry[],
  error: "",
};

const contentCache = new Map<string, Contents>();

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Key label for this platform: ⌘ → Ctrl+ etc. off macOS. */
function k(s: string): string {
  if (isMac) return s;
  return s
    .replace(/⌘/g, "Ctrl+")
    .replace(/⌥/g, "Alt+")
    .replace(/⇧/g, "Shift+")
    .replace(/\^/g, "Ctrl+");
}

const repo = () => state.review?.repoRoot ?? state.target.repo;
const files = () => state.review?.files ?? [];
const entryOf = (p: string) => files().find((f) => f.path === p);
const isRead = (p: string) => {
  const e = entryOf(p);
  return !!e && state.marks[p] === e.hash;
};

// ---------- layout ----------

document.body.classList.toggle("mac", isMac);
const app = $("#app");
const top = $("#top");
const side = $("#side");
const grip = $("#grip");
const crumbbar = $("#crumbbar");
const viewerHost = $("#viewer");
const statusEl = $("#status");

statusEl.innerHTML = `<span class="st-msg"></span><span class="st-hints"></span><span class="st-info"></span>`;
const stMsg = statusEl.querySelector(".st-msg") as HTMLElement;
const stHints = statusEl.querySelector(".st-hints") as HTMLElement;
const stInfo = statusEl.querySelector(".st-info") as HTMLElement;

side.innerHTML = `
  <div class="tabs">
    <button class="tab" data-tab="files">Files <kbd>${k("⌘⇧E")}</kbd></button>
    <button class="tab" data-tab="search">Search <kbd>${k("⌘⇧F")}</kbd></button>
    <span class="spacer"></span>
    <button class="tab mode" data-tab="mode"></button>
  </div>
  <div class="panel files-panel">
    <input class="filter" placeholder="Filter files…  /" spellcheck="false" autocomplete="off"/>
  </div>
  <div class="panel search-host"></div>`;
const filesPanel = side.querySelector(".files-panel") as HTMLElement;
const searchHost = side.querySelector(".search-host") as HTMLElement;
const filterInput = side.querySelector(".filter") as HTMLInputElement;
const modeBtn = side.querySelector('[data-tab="mode"]') as HTMLButtonElement;
for (const b of side.querySelectorAll<HTMLButtonElement>(".tab")) {
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", () => {
    const t = b.dataset.tab;
    if (t === "mode") toggleTreeMode();
    else if (t === "files") showSideTab("files", true);
    else showSideTab("search", true);
  });
}

function applyLayout() {
  app.style.setProperty("--sidebar", state.settings.sidebarWidth + "px");
  app.classList.toggle("no-sidebar", !state.settings.sidebar);
  modeBtn.innerHTML = `${state.settings.treeMode === "changed" ? "Changed" : "All files"} <kbd>t</kbd>`;
  for (const b of side.querySelectorAll<HTMLButtonElement>(".tab[data-tab]")) {
    b.classList.toggle("active", b.dataset.tab === state.sideTab);
  }
  filesPanel.style.display = state.sideTab === "files" ? "flex" : "none";
  searchHost.style.display = state.sideTab === "search" ? "flex" : "none";
  viewer.refreshSticky();
}

grip.addEventListener("mousedown", (e) => {
  e.preventDefault();
  const move = (ev: MouseEvent) => {
    state.settings.sidebarWidth = Math.max(180, Math.min(800, ev.clientX));
    app.style.setProperty("--sidebar", state.settings.sidebarWidth + "px");
  };
  const up = () => {
    window.removeEventListener("mousemove", move);
    window.removeEventListener("mouseup", up);
    saveSettings();
    viewer.refreshSticky();
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", up);
});

// ---------- status bar / toasts ----------

let msgTimer = 0;
function status(msg: string) {
  stMsg.textContent = msg;
  clearTimeout(msgTimer);
  msgTimer = window.setTimeout(() => (stMsg.textContent = ""), 4000);
}

function toast(msg: string, claude = false) {
  const t = document.createElement("div");
  t.className = "toast" + (claude ? " claude" : "");
  t.textContent = msg;
  $("#toasts").append(t);
  setTimeout(() => t.classList.add("fade"), 3000);
  setTimeout(() => t.remove(), 3500);
}

const kb = (s: string) => `<kbd>${esc(s)}</kbd>`;
function hints() {
  const v = state.settings.vim;
  const H = (pairs: [string, string][]) => pairs.map(([key, text]) => `${kb(key)} ${text}`).join(` <span class="sep">·</span> `);
  let html = "";
  switch (state.focus) {
    case "tree":
    case "filter":
      html = H([["j/k", "move"], ["↵", "open"], ["h/l", "fold"], ["␣", "mark read"], ["/", "filter"], ["Esc", "editor"]]);
      break;
    case "search":
      html = H([["↑↓", "results"], ["↵", "open"], ["F4", "next"], [k("⌥C"), "case"], [k("⌥R"), "regex"], [k("⌥A"), "whole repo"]]);
      break;
    case "comment":
      html = H([[k("⌘↵"), "send"], ["Esc", "cancel"]]);
      break;
    default:
      html = v
        ? H([["]c", "next change"], ["]f", "next file"], ["␣m", "mark read"], ["␣c", "comment"], ["gd", "definition"], ["gr", "usages"], ["␣p", "go to file"], ["␣?", "all shortcuts"]])
        : H([["n", "next change"], ["]", "next file"], ["m", "mark read"], ["c", "comment"], ["F12", "definition"], [k("⇧F12"), "usages"], [k("⌘P"), "go to file"], ["?", "all shortcuts"]]);
  }
  stHints.innerHTML = html;
}

function info() {
  const c = viewer.cursorInfo();
  const parts: string[] = [];
  if (c) parts.push(c.side, `Ln ${c.line}, Col ${c.col}`);
  parts.push(state.settings.layout === "split" ? "split" : "unified");
  if (state.settings.vim) parts.push("vim");
  stInfo.textContent = parts.join(" · ");
}

document.addEventListener("focusin", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".tree")) state.focus = "tree";
  else if (t === filterInput) state.focus = "filter";
  else if (t.closest(".search-panel")) state.focus = "search";
  else if (t.closest(".thread textarea, .composer textarea")) state.focus = "comment";
  else if (t.closest(".cm-editor")) state.focus = "editor";
  else state.focus = "other";
  hints();
});

// ---------- top bar ----------

function renderTop() {
  const r = state.review;
  const open = state.threads.filter((t) => t.status === "open");
  const forYou = open.filter((t) => t.waitingOn === "user").length;
  const waiting = open.filter((t) => t.waitingOn === "claude").length;
  const n = files().length;
  const read = files().filter((f) => isRead(f.path)).length;
  if (!r) {
    top.innerHTML = `<span class="repo">Differ</span><span class="err">${esc(state.error)}</span>`;
    return;
  }
  top.innerHTML = `
    <span class="repo" data-tauri-drag-region>${esc(r.repoName)}</span>
    <span class="branch" data-tauri-drag-region>${esc(r.branch)}</span>
    <button class="compare" title="Compare (${k("⌘K")})">${esc(r.baseLabel)} … ${esc(r.headLabel)} ▾</button>
    <span class="counts" data-tauri-drag-region>${n} files · ${read} read${
      forYou ? ` · <b class="claude">${forYou} ${forYou === 1 ? "reply" : "replies"} for you</b>` : ""
    }${waiting ? ` · ${waiting} waiting on Claude` : ""}</span>
    <span class="spacer" data-tauri-drag-region></span>
    <button class="btn ghost shortcuts">Shortcuts <kbd>?</kbd></button>`;
  const cmp = top.querySelector(".compare") as HTMLButtonElement;
  cmp.addEventListener("mousedown", (e) => e.preventDefault());
  cmp.addEventListener("click", () => comparePicker());
  const sc = top.querySelector(".shortcuts") as HTMLButtonElement;
  sc.addEventListener("mousedown", (e) => e.preventDefault());
  sc.addEventListener("click", () => showHelp());
}

// ---------- crumb bar ----------

const STATUS_NAME: Record<string, string> = { A: "added", D: "deleted", M: "modified", R: "renamed", U: "unchanged" };

function renderCrumb() {
  const p = state.current;
  if (!p) {
    crumbbar.innerHTML = "";
    return;
  }
  const e = entryOf(p);
  const st = e?.status ?? "U";
  const v = state.settings.vim;
  const read = isRead(p);
  const btn = (id: string, label: string, key: string) =>
    `<button class="act" data-act="${id}">${esc(label)} <kbd>${esc(key)}</kbd></button>`;
  let acts = "";
  if (e) acts += btn("markRead", read ? "Mark unread" : "Mark read", v ? "␣m" : "m");
  acts += btn("comment", "Comment", v ? "␣c" : "c");
  if (st === "M" || st === "R") {
    acts += btn("prevChange", "Prev change", v ? "[c" : "p");
    acts += btn("nextChange", "Next change", v ? "]c" : "n");
    acts += btn("toggleLayout", state.settings.layout === "split" ? "Unified" : "Side by side", v ? "␣s" : "s");
    acts += btn("toggleCollapse", state.settings.collapse ? "Expand all" : "Collapse", v ? "␣z" : "z");
  }
  acts += btn("nextFile", "Next file", v ? "]f" : "]");
  crumbbar.innerHTML = `
    <span class="crumb">
      <span class="pill st-${st}">${STATUS_NAME[st]}</span>
      <span class="path">${esc(p)}</span>
      ${e?.oldPath ? `<span class="old">← ${esc(e.oldPath)}</span>` : ""}
      ${read ? `<span class="pill read">read</span>` : ""}
    </span>
    <span class="actions">${acts}</span>`;
  for (const b of crumbbar.querySelectorAll<HTMLButtonElement>(".act")) {
    b.addEventListener("mousedown", (ev) => ev.preventDefault()); // don't steal editor focus
    b.addEventListener("click", () => cmd[b.dataset.act as keyof typeof cmd]?.());
  }
}

// ---------- tree ----------

const tree = new FileTree(filesPanel, {
  open: (p) => void openFile(p, { focus: false }),
  toggleRead: (p) => void toggleRead(p),
  focusEditor: () => viewer.focus(),
  focusFilter: () => filterInput.focus(),
});

filterInput.addEventListener("input", () => {
  state.filter = filterInput.value;
  updateTree();
});
filterInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    if (filterInput.value) {
      filterInput.value = "";
      state.filter = "";
      updateTree();
    }
    tree.focus();
  } else if (e.key === "ArrowDown" || e.key === "Enter") {
    e.preventDefault();
    tree.focus();
  }
});

function updateTree() {
  tree.setData({
    files: files(),
    allFiles: state.repoFiles,
    isRead,
    threads: state.threads,
    current: state.current,
    mode: state.settings.treeMode,
    filter: state.filter,
    empty: state.target.repo ? undefined : "No repository open",
  });
}

// Tree ordering (folders before files, alphabetical) for next/prev navigation.
function treeCmp(a: string, b: string): number {
  const A = a.split("/");
  const B = b.split("/");
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    if (A[i] === B[i]) continue;
    const aDir = i < A.length - 1;
    const bDir = i < B.length - 1;
    if (aDir !== bDir) return aDir ? -1 : 1;
    return A[i].localeCompare(B[i], undefined, { sensitivity: "base" });
  }
  return A.length - B.length;
}

// ---------- viewer ----------

const viewer = new Viewer(viewerHost, {
  lineNumberClick: (s, line) => viewer.openDraft(s, line),
  definitionClick: () => void nav("definition"),
  cursor: () => info(),
  symbols: (path, text) => api.symbols(repo(), path, text),
});
viewer.layout = state.settings.layout;
viewer.collapse = state.settings.collapse;
viewer.vimMode = state.settings.vim;

annotationHooks.repo = repo;
annotationHooks.file = () => state.current ?? "";
annotationHooks.changed = () => void pollThreads();
annotationHooks.toast = toast;
annotationHooks.focusEditor = () => viewer.focus();

function cacheKey(f: OpenFile) {
  return `${f.path}\u0000${f.hash}\u0000${state.review?.baseOid}\u0000${state.review?.headLabel}`;
}

async function getContents(f: OpenFile): Promise<Contents> {
  const key = cacheKey(f);
  const hit = contentCache.get(key);
  if (hit) {
    contentCache.delete(key);
    contentCache.set(key, hit);
    return hit;
  }
  let c: Contents;
  if (f.status === "U") c = { old: null, new: await api.readFile(repo(), f.path), binary: false };
  else c = await api.fileContents(state.target, f.path, f.oldPath, f.status);
  contentCache.set(key, c);
  while (contentCache.size > 200) contentCache.delete(contentCache.keys().next().value!);
  return c;
}

function openFileOf(path: string): OpenFile {
  const e = entryOf(path);
  if (e) return { path: e.path, oldPath: e.oldPath, status: e.status, binary: e.binary, hash: e.hash };
  return { path, status: "U", binary: false, hash: "" };
}

// Extensions with a language server: built-ins until the backend answers with languages.json applied.
let lspExt = new Set(["cs", "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"]);
void api.lspExtensions().then((v) => (lspExt = new Set(v))).catch(() => {});
const hasLsp = (path: string) => lspExt.has(path.slice(path.lastIndexOf(".") + 1).toLowerCase());

interface OpenOpts {
  line0?: number;
  col?: number;
  side?: Side;
  keepScroll?: boolean;
  focus?: boolean;
  pushHistory?: boolean;
}

async function openFile(path: string, opts: OpenOpts = {}) {
  if (opts.pushHistory) pushBack();
  const f = openFileOf(path);
  let c: Contents;
  try {
    c = await getContents(f);
  } catch (e) {
    status(String(e).replace(/^Error: /, ""));
    return;
  }
  const same = state.current === path;
  state.current = path;
  viewer.show(f, c, { keepScroll: opts.keepScroll ?? false });
  viewer.setThreads(state.threads.filter((t) => t.file === path));
  if (opts.line0 !== undefined) viewer.gotoLine(opts.side ?? "new", opts.line0, opts.col ?? 0);
  else if (opts.focus !== false) viewer.focus();
  if (!same) {
    renderCrumb();
    updateTree();
    tree.reveal(path);
    prefetch(path);
    if (hasLsp(path) && !state.target.head) void api.lspWarm(repo(), path).catch(() => {});
  } else renderCrumb();
  info();
}

function prefetch(path: string) {
  const order = [...files()].sort((a, b) => treeCmp(a.path, b.path));
  const i = order.findIndex((f) => f.path === path);
  for (const f of order.slice(i + 1, i + 3)) void getContents(openFileOf(f.path)).catch(() => {});
}

// ---------- read marks ----------

async function toggleRead(path: string) {
  const e = entryOf(path);
  if (!e) return;
  const read = isRead(path);
  await api.setRead(repo(), path, read ? null : e.hash);
  if (read) delete state.marks[path];
  else state.marks[path] = e.hash;
  updateTree();
  renderTop();
  renderCrumb();
}

function sortedChanged(): string[] {
  return files()
    .map((f) => f.path)
    .sort(treeCmp);
}

function nextFile(dir: 1 | -1, unreadOnly: boolean) {
  const all = sortedChanged();
  const list = unreadOnly ? all.filter((p) => !isRead(p) || p === state.current) : all;
  if (!list.length) {
    status("No more files");
    return;
  }
  const cur = state.current;
  let i = cur ? list.indexOf(cur) : -1;
  if (i < 0 && cur) {
    // Position relative to the current file in tree order.
    i = list.findIndex((p) => treeCmp(p, cur) > 0) - (dir > 0 ? 1 : 0);
  }
  for (let step = 1; step <= list.length; step++) {
    const p = list[(((i + dir * step) % list.length) + list.length) % list.length];
    if (p !== cur && (!unreadOnly || !isRead(p))) {
      void openFile(p);
      return;
    }
  }
  status(unreadOnly ? "All files read ✓" : "No more files");
}

async function markReadAndNext() {
  const p = state.current;
  if (p && entryOf(p) && !isRead(p)) await toggleRead(p);
  nextFile(1, true);
}

// ---------- threads ----------

let lastThreadSig = "";
const seenClaude = new Set<number>();
let threadsLoaded = false;

async function pollThreads() {
  if (!repo()) return;
  let ts: Thread[];
  try {
    ts = await api.threads(repo());
  } catch {
    return;
  }
  for (const t of ts) {
    for (const m of t.messages) {
      if (m.author !== "claude" || seenClaude.has(m.id)) continue;
      seenClaude.add(m.id);
      if (threadsLoaded) toast(`Claude replied on ${t.file}:${t.line}`, true);
    }
  }
  threadsLoaded = true;
  const sig = JSON.stringify(ts);
  if (sig === lastThreadSig) return;
  lastThreadSig = sig;
  state.threads = ts;
  if (state.current) viewer.setThreads(ts.filter((t) => t.file === state.current));
  updateTree();
  renderTop();
}

function nextThread(dir: 1 | -1) {
  const open = state.threads
    .filter((t) => t.status === "open")
    .sort((a, b) => treeCmp(a.file, b.file) || a.line - b.line);
  if (!open.length) {
    status("No open threads");
    return;
  }
  const cur = state.current ?? "";
  const line = viewer.cursorInfo()?.line ?? 0;
  const key = (t: Thread) => [t.file, t.line] as const;
  const after = (t: Thread) => {
    const [f, l] = key(t);
    const c = treeCmp(f, cur);
    return c > 0 || (c === 0 && l > line);
  };
  const before = (t: Thread) => {
    const [f, l] = key(t);
    const c = treeCmp(f, cur);
    return c < 0 || (c === 0 && l < line);
  };
  const t = dir > 0 ? open.find(after) ?? open[0] : [...open].reverse().find(before) ?? open[open.length - 1];
  void openFile(t.file, { line0: t.line - 1, side: t.side, pushHistory: true });
}

// ---------- back / forward ----------

function here(): NavEntry | null {
  const c = viewer.cursorInfo();
  if (!state.current || !c) return null;
  return { path: state.current, side: c.side, line0: c.line - 1, col: c.col - 1 };
}

function pushBack() {
  const h = here();
  if (!h) return;
  state.back.push(h);
  if (state.back.length > 100) state.back.shift();
  state.forward = [];
}

function goHistory(dir: "back" | "forward") {
  const from = dir === "back" ? state.back : state.forward;
  const to = dir === "back" ? state.forward : state.back;
  const e = from.pop();
  if (!e) return;
  const h = here();
  if (h) {
    to.push(h);
    if (to.length > 100) to.shift();
  }
  void openFile(e.path, { line0: e.line0, col: e.col, side: e.side });
}

// ---------- code navigation ----------

type NavKind = "definition" | "implementation" | "references";
const KIND_TITLE: Record<NavKind, string> = { definition: "Definition", implementation: "Implementations", references: "Usages" };

function jumpTo(l: Loc) {
  if (!l.inRepo) {
    status(`Outside the repo: ${l.path}:${l.line + 1}`);
    return;
  }
  pushBack();
  void openFile(l.path, { line0: l.line, col: l.col, side: "new" });
}

async function nav(kind: NavKind) {
  const v = viewer.activeView();
  if (!v || !state.current) return;
  const sideOf = viewer.sideOf(v);
  const w = viewer.wordAt(v, v.state.selection.main.head);
  if (!w || !/\w/.test(w.word)) {
    status("No symbol under the cursor");
    return;
  }
  let locs: Loc[] = [];
  let source = "";
  let lspError = "";
  if (sideOf === "new" && !state.target.head && hasLsp(state.current)) {
    const timer = setTimeout(() => {
      stMsg.textContent = `Asking language server for ${kind}… (first request loads the project)`;
      clearTimeout(msgTimer);
    }, 300);
    try {
      locs = await api.lspNav(repo(), state.current, w.line0, w.col, kind);
      source = "language server";
    } catch (e) {
      lspError = String(e).replace(/^Error: /, "");
    } finally {
      clearTimeout(timer);
      if (stMsg.textContent?.startsWith("Asking language server")) stMsg.textContent = "";
    }
  }
  if (!locs.length) {
    if (kind === "references") {
      const word = w.word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      try {
        const r = await api.search(repo(), word, true, true, null, true);
        locs = r.results.flatMap((f) =>
          f.hits.map((h) => ({ path: f.path, inRepo: true, line: h.line - 1, col: h.col, preview: h.text.trim().slice(0, 200) })),
        );
        source = "text search";
      } catch {
        /* ignore */
      }
    } else {
      try {
        const defs = await api.definitionsByName(repo(), w.word);
        locs = defs.map((d) => ({ path: d.path, inRepo: true, line: d.line, col: d.col, preview: `${d.kind} ${d.name}` }));
        source = "tree-sitter";
      } catch {
        /* ignore */
      }
    }
  }
  if (!locs.length) {
    status(lspError || `No ${KIND_TITLE[kind].toLowerCase()} found for "${w.word}"`);
    return;
  }
  if (locs.length === 1) {
    jumpTo(locs[0]);
    return;
  }
  palette.open({
    title: `${KIND_TITLE[kind]} of "${w.word}" — ${locs.length} (${source})`,
    placeholder: "Filter…",
    items: locs.map((l) => ({
      icon: KIND_ICON.loc,
      label: `${l.path}:${l.line + 1}`,
      detail: l.preview,
      run: () => jumpTo(l),
    })),
  });
}

// ---------- palette ----------

const palette = new Palette();

async function ensureRepoFiles() {
  if (!state.repoFiles) state.repoFiles = await api.repoFiles(repo());
  return state.repoFiles;
}

function goToFile() {
  palette.open({
    placeholder: "Go to file…",
    provider: async (q) => {
      const changed = new Set(files().map((f) => f.path));
      const scored: [number, string][] = [];
      for (const p of changed) {
        const s = fuzzy(q, p);
        if (s !== null) scored.push([s + 25, p]);
      }
      if (q) {
        const all = await ensureRepoFiles().catch(() => [] as string[]);
        for (const p of all) {
          if (changed.has(p)) continue;
          const s = fuzzy(q, p);
          if (s !== null) scored.push([s, p]);
        }
      } else scored.sort((a, b) => treeCmp(a[1], b[1]));
      if (q) scored.sort((a, b) => b[0] - a[0]);
      return scored.slice(0, 200).map(([, p]) => {
        const e = entryOf(p);
        return {
          icon: KIND_ICON.file,
          label: p,
          hint: e ? e.status : "",
          run: () => void openFile(p, { pushHistory: true }),
        };
      });
    },
  });
}

async function symbolInFile() {
  const v = viewer.activeView();
  if (!v || !state.current) return;
  const sd = viewer.sideOf(v);
  const f = openFileOf(state.current);
  const path = sd === "old" ? f.oldPath ?? f.path : f.path;
  const syms = await api.symbols(repo(), path, v.state.doc.toString()).catch(() => []);
  const depth = (i: number) => {
    let d = 0;
    for (let p = syms[i].parent; p !== null && d < 20; p = syms[p].parent) d++;
    return d;
  };
  const items: Item[] = syms.map((s, i) => ({
    icon: KIND_ICON[s.kind] ?? "·",
    label: s.name,
    detail: `${s.kind} · ${s.nameLine + 1}`,
    indent: depth(i),
    run: () => {
      pushBack();
      viewer.gotoLine(sd, s.nameLine, s.nameCol);
    },
  }));
  palette.open({
    placeholder: syms.length ? "Symbol in file…" : "No symbols in this file",
    items,
    filter: (q, all) => {
      if (!q) return all; // indented outline
      const scored: [number, Item][] = [];
      for (const it of all) {
        const s = fuzzy(q, it.label);
        if (s !== null) scored.push([s, { ...it, indent: 0 }]);
      }
      return scored.sort((a, b) => b[0] - a[0]).map((x) => x[1]);
    },
  });
}

function symbolInRepo() {
  palette.open({
    placeholder: "Symbol in repo…",
    provider: async (q) => {
      if (!q) return [];
      const syms = await api.workspaceSymbols(repo(), q).catch(() => []);
      return syms.map((s) => ({
        icon: KIND_ICON[s.kind] ?? "·",
        label: s.name,
        detail: `${s.container ? s.container + " · " : ""}${s.path}:${s.line + 1}`,
        run: () => jumpTo({ path: s.path, inRepo: true, line: s.line, col: s.col, preview: "" }),
      }));
    },
  });
}

async function retarget(t: Target) {
  const next = { repo: repo(), base: t.base ?? null, head: t.head ?? null };
  if (await api.claimTarget(next).catch(() => false)) return status("Already open in another window");
  state.target = next;
  state.current = null;
  contentCache.clear();
  void loadReview();
}

function comparePicker() {
  palette.open({
    title: "Compare",
    placeholder: "Choose what to review…",
    items: [
      { icon: KIND_ICON.cmd, label: "Branch vs default branch", detail: "merge-base … working tree", run: () => retarget({ repo: repo() }) },
      { icon: KIND_ICON.cmd, label: "Uncommitted changes", detail: "HEAD … working tree", run: () => retarget({ repo: repo(), base: "HEAD" }) },
      { icon: KIND_ICON.cmd, label: "Last commit", detail: "HEAD^ … HEAD", run: () => retarget({ repo: repo(), base: "HEAD^", head: "HEAD" }) },
      {
        icon: KIND_ICON.cmd,
        label: "Custom…",
        detail: "base [head]",
        run: () =>
          palette.open({
            title: "Custom compare",
            placeholder: "base [head]",
            items: [],
            onEnterText: (text) => {
              const [base, head] = text.trim().split(/\s+/);
              if (base) retarget({ repo: repo(), base, head: head ?? null });
            },
          }),
      },
    ],
  });
}

// ---------- commands ----------

function showSideTab(tab: "files" | "search", focus: boolean) {
  state.sideTab = tab;
  if (!state.settings.sidebar) {
    state.settings.sidebar = true;
    saveSettings();
  }
  applyLayout();
  if (focus) {
    if (tab === "search") searchPanel.focus();
    else tree.focus();
  }
}

async function toggleTreeMode() {
  state.settings.treeMode = state.settings.treeMode === "changed" ? "all" : "changed";
  saveSettings();
  applyLayout();
  if (state.settings.treeMode === "all") await ensureRepoFiles().catch(() => {});
  updateTree();
}

const cmd = {
  goToFile,
  symbolInFile: () => void symbolInFile(),
  symbolInRepo,
  definition: () => void nav("definition"),
  implementation: () => void nav("implementation"),
  usages: () => void nav("references"),
  back: () => goHistory("back"),
  forward: () => goHistory("forward"),
  nextUnread: () => nextFile(1, true),
  prevUnread: () => nextFile(-1, true),
  nextFile: () => nextFile(1, false),
  nextChange: () => {
    if (!viewer.nextChange(1)) status("No changes");
  },
  prevChange: () => {
    if (!viewer.nextChange(-1)) status("No changes");
  },
  markRead: () => {
    if (state.current && isRead(state.current)) void toggleRead(state.current);
    else void markReadAndNext();
  },
  comment: () => {
    const c = viewer.cursorInfo();
    if (c) viewer.openDraft(c.side, c.line);
  },
  nextThread: () => nextThread(1),
  prevThread: () => nextThread(-1),
  toggleLayout: () => {
    state.settings.layout = state.settings.layout === "split" ? "unified" : "split";
    viewer.layout = state.settings.layout;
    saveSettings();
    viewer.rebuild();
    viewer.setThreads(state.threads.filter((t) => t.file === state.current));
    renderCrumb();
    info();
  },
  toggleCollapse: () => {
    state.settings.collapse = !state.settings.collapse;
    viewer.collapse = state.settings.collapse;
    saveSettings();
    viewer.rebuild();
    viewer.setThreads(state.threads.filter((t) => t.file === state.current));
    renderCrumb();
  },
  toggleTreeMode: () => void toggleTreeMode(),
  search: () => showSideTab("search", true),
  nextHit: () => searchPanel.next(1),
  prevHit: () => searchPanel.next(-1),
  filesPanel: () => showSideTab("files", true),
  focusTree: () => showSideTab("files", true),
  focusEditor: () => viewer.focus(),
  toggleSidebar: () => {
    state.settings.sidebar = !state.settings.sidebar;
    saveSettings();
    applyLayout();
  },
  compare: comparePicker,
  openRepo: () => void chooseRepo(),
  newWindow: () => void api.newWindow().catch((e) => status(String(e))),
  refresh: () => void refresh(true),
  toggleVim: () => {
    state.settings.vim = !state.settings.vim;
    viewer.vimMode = state.settings.vim;
    saveSettings();
    viewer.rebuild();
    viewer.setThreads(state.threads.filter((t) => t.file === state.current));
    renderCrumb();
    hints();
    info();
    status(state.settings.vim ? "Vim mode on" : "Vim mode off");
  },
  commands: () => commandPalette(),
  help: () => showHelp(),
};
type CmdName = keyof typeof cmd;

// Action table: label, default keys, vim keys (also the ? help table and the command palette).
const ACTIONS: [string, CmdName[], string, string][] = [
  ["Go to file / symbol in file / symbol in repo", ["goToFile", "symbolInFile", "symbolInRepo"], "⌘P / ⌘⇧O / ⌘T", "␣p / ␣o / ␣t"],
  ["Definition / implementation / usages", ["definition", "implementation", "usages"], "F12 (⌘click) / ⌘F12 / ⇧F12", "gd / gi / gr"],
  ["Back / forward", ["back", "forward"], "^- (⌥←) / ^⇧- (⌥→)", "^o / ^i"],
  ["Next / prev unread file", ["nextUnread", "prevUnread"], "] / [", "]f / [f"],
  ["Next / prev change", ["nextChange", "prevChange"], "n / p", "]c / [c"],
  ["Mark read and go next", ["markRead"], "m", "␣m"],
  ["Comment on line", ["comment"], "c / click line number", "␣c"],
  ["Next / prev open thread", ["nextThread", "prevThread"], "a / ⇧A", "]t / [t"],
  ["Split ⇔ unified · collapse", ["toggleLayout", "toggleCollapse"], "s · z", "␣s · ␣z"],
  ["Changed ⇔ all files", ["toggleTreeMode"], "t", "␣e"],
  ["Search changes · next/prev hit", ["search", "nextHit", "prevHit"], "⌘⇧F or / · F4/⇧F4", "␣/"],
  ["Files panel · focus tree · focus editor", ["filesPanel", "focusTree", "focusEditor"], "⌘⇧E · ⌘1 · ⌘2/Esc", "␣1"],
  ["Open repository · new window", ["openRepo", "newWindow"], "⌘O · ⌘⇧N", "⌘O · ⌘⇧N"],
  ["Sidebar · compare · refresh · vim · commands · help", ["toggleSidebar", "compare", "refresh", "toggleVim", "commands", "help"], "⌘B · ⌘K · ⌘R · ⌘⇧V · ⌘⇧P · ?", "␣␣ · ␣?"],
];

const CMD_LABEL: Record<CmdName, string> = {
  goToFile: "Go to file",
  symbolInFile: "Go to symbol in file",
  symbolInRepo: "Go to symbol in repo",
  definition: "Go to definition",
  implementation: "Go to implementation",
  usages: "Find usages",
  back: "Back",
  forward: "Forward",
  nextUnread: "Next unread file",
  prevUnread: "Previous unread file",
  nextFile: "Next file",
  nextChange: "Next change",
  prevChange: "Previous change",
  markRead: "Mark read and go next",
  comment: "Comment on line",
  nextThread: "Next open thread",
  prevThread: "Previous open thread",
  toggleLayout: "Toggle split / unified",
  toggleCollapse: "Toggle collapse unchanged",
  toggleTreeMode: "Toggle changed / all files",
  search: "Search changes",
  nextHit: "Next search hit",
  prevHit: "Previous search hit",
  filesPanel: "Show files panel",
  focusTree: "Focus file tree",
  focusEditor: "Focus editor",
  toggleSidebar: "Toggle sidebar",
  compare: "Compare…",
  openRepo: "Open repository…",
  newWindow: "New window",
  refresh: "Refresh",
  toggleVim: "Toggle vim mode",
  commands: "Commands",
  help: "Keyboard shortcuts",
};

function keyFor(name: CmdName): string {
  for (const [, names, def, vimKeys] of ACTIONS) {
    const i = names.indexOf(name);
    if (i < 0) continue;
    const src = state.settings.vim ? vimKeys : def;
    const parts = src.split(/ \/ | · /);
    return k(parts.length === names.length ? parts[i] : src);
  }
  return "";
}

function commandPalette() {
  palette.open({
    placeholder: "Command…",
    items: (Object.keys(CMD_LABEL) as CmdName[])
      .filter((n) => n !== "commands")
      .map((n) => ({ icon: KIND_ICON.cmd, label: CMD_LABEL[n], hint: keyFor(n), run: () => void cmd[n]() })),
  });
}

let helpEl: HTMLDivElement | null = null;
function showHelp() {
  if (helpEl) {
    closeHelp();
    return;
  }
  const restore = document.activeElement as HTMLElement | null;
  helpEl = document.createElement("div");
  helpEl.className = "palette-backdrop help-backdrop";
  const rows = ACTIONS.map(([label, , def, v]) => `<tr><td>${esc(label)}</td><td><kbd>${esc(k(def))}</kbd></td><td><kbd>${esc(v)}</kbd></td></tr>`).join("");
  helpEl.innerHTML = `<div class="palette help"><div class="palette-title">Keyboard shortcuts</div>
    <table><thead><tr><th>Action</th><th>Default</th><th>Vim</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="palette-foot">Esc close</div></div>`;
  helpEl.tabIndex = -1;
  document.body.append(helpEl);
  helpEl.focus();
  const close = () => {
    closeHelp();
    restore?.focus();
  };
  helpEl.addEventListener("mousedown", (e) => {
    if (e.target === helpEl) close();
  });
  helpEl.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape" || e.key === "?") {
      e.preventDefault();
      close();
    }
  });
}
function closeHelp() {
  helpEl?.remove();
  helpEl = null;
}

// ---------- search panel ----------

const searchPanel = new SearchPanel(searchHost, {
  repo,
  changedPaths: () => files().filter((f) => f.status !== "D" && !f.binary).map((f) => f.path),
  open: (p, line0, col, focus) => {
    void openFile(p, { line0, col, side: "new", focus }).then(() => {
      if (!focus) searchPanel.input.focus();
    });
  },
  focusEditor: () => viewer.focus(),
});

// ---------- keyboard ----------

const mod = (e: KeyboardEvent) => (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);

function isTyping(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el) return false;
  if (palette.contains(el) || helpEl?.contains(el)) return true;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  // CodeMirror's content DOM is contenteditable but read-only here: NOT typing.
  if (el.isContentEditable && !el.closest(".cm-editor")) return true;
  return false;
}

function run(name: CmdName, e: KeyboardEvent) {
  e.preventDefault();
  e.stopPropagation();
  cmd[name]();
}

// Capture phase: modifier combos, F-keys, back/forward.
window.addEventListener(
  "keydown",
  (e) => {
    if (palette.isOpen || helpEl) return;
    const key = e.key.toLowerCase();
    const shift = e.shiftKey;
    // Back / forward: ^- / ^⇧-  and ⌥← / ⌥→
    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.code === "Minus" || key === "-" || key === "_")) return run(shift ? "forward" : "back", e);
    if (e.altKey && !e.metaKey && !e.ctrlKey && key === "arrowleft") return run("back", e);
    if (e.altKey && !e.metaKey && !e.ctrlKey && key === "arrowright") return run("forward", e);
    if (key === "f12") {
      if (mod(e)) return run("implementation", e);
      if (shift) return run("usages", e);
      return run("definition", e);
    }
    if (key === "f4") return run(shift ? "prevHit" : "nextHit", e);
    if (!mod(e) || e.altKey) return;
    if (shift) {
      if (key === "o") return run("symbolInFile", e);
      if (key === "f") return run("search", e);
      if (key === "e") return run("filesPanel", e);
      if (key === "v") return run("toggleVim", e);
      if (key === "p") return run("commands", e);
      if (key === "n") return run("newWindow", e);
      return;
    }
    if (key === "p") return run("goToFile", e);
    if (key === "t") return run("symbolInRepo", e);
    if (key === "b") return run("toggleSidebar", e);
    if (key === "k") return run("compare", e);
    if (key === "r") return run("refresh", e);
    if (e.code === "Digit1") return run("focusTree", e);
    if (e.code === "Digit2") return run("focusEditor", e);
  },
  true,
);

// Bubble phase: single keys, skipped while typing (and inside the editor in vim mode).
window.addEventListener("keydown", (e) => {
  if (e.defaultPrevented || palette.isOpen || helpEl) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTyping(e.target)) return;
  const inEditor = !!(e.target as HTMLElement | null)?.closest?.(".cm-editor");
  if (state.settings.vim && inEditor) return;
  if ((e.target as HTMLElement | null)?.closest?.(".tree")) return; // the tree handles its own keys
  const map: Record<string, CmdName> = {
    "]": "nextUnread",
    "[": "prevUnread",
    n: "nextChange",
    p: "prevChange",
    m: "markRead",
    c: "comment",
    a: "nextThread",
    A: "prevThread",
    s: "toggleLayout",
    z: "toggleCollapse",
    t: "toggleTreeMode",
    "/": "search",
    "?": "help",
  };
  if (e.key === "Escape" && !inEditor) return run("focusEditor", e);
  const name = map[e.key];
  if (name) run(name, e);
});

// Vim column: register actions in normal mode.
function registerVim() {
  const m: [string, CmdName][] = [
    ["<Space>p", "goToFile"],
    ["<Space>o", "symbolInFile"],
    ["<Space>t", "symbolInRepo"],
    ["gd", "definition"],
    ["gi", "implementation"],
    ["gr", "usages"],
    ["<C-o>", "back"],
    ["<C-i>", "forward"],
    ["]f", "nextUnread"],
    ["[f", "prevUnread"],
    ["]c", "nextChange"],
    ["[c", "prevChange"],
    ["<Space>m", "markRead"],
    ["<Space>c", "comment"],
    ["]t", "nextThread"],
    ["[t", "prevThread"],
    ["<Space>s", "toggleLayout"],
    ["<Space>z", "toggleCollapse"],
    ["<Space>e", "toggleTreeMode"],
    ["<Space>/", "search"],
    ["<Space>1", "focusTree"],
    ["<Space><Space>", "commands"],
    ["<Space>?", "help"],
  ];
  for (const [keys, name] of m) {
    const action = `differ_${name}`;
    Vim.defineAction(action, () => cmd[name]());
    Vim.mapCommand(keys, "action", action, {}, { context: "normal" });
  }
}
registerVim();

// ---------- loading / refresh ----------

async function loadReview() {
  try {
    state.review = await api.review(state.target);
    state.error = "";
  } catch (e) {
    state.review = null;
    state.error = String(e).replace(/^Error: /, "");
    renderTop();
    viewerHost.innerHTML = `<div class="viewer-empty">${esc(state.error || "No repository")}</div>`;
    return;
  }
  const r = state.review;
  state.target.repo = r.repoRoot;
  // Windows on the same repo with different inputs need telling apart.
  const range = state.target.base || state.target.head ? ` · ${r.baseLabel} … ${r.headLabel}` : "";
  void setWindowTitle(`${r.repoName}${range} — Differ`);
  void api.rememberRepo(r.repoRoot).catch(() => {});
  try {
    state.marks = await api.readMarks(r.repoRoot);
  } catch {
    state.marks = {};
  }
  state.repoFiles = null;
  if (state.settings.treeMode === "all") await ensureRepoFiles().catch(() => {});
  await pollThreads();
  renderTop();
  updateTree();
  const cur = state.current;
  if (cur && (entryOf(cur) || state.settings.treeMode === "all")) {
    await openFile(cur, { keepScroll: true, focus: false });
  } else {
    const order = sortedChanged();
    const first = order.find((p) => !isRead(p)) ?? order[0];
    if (first) await openFile(first);
    else {
      state.current = null;
      renderCrumb();
      viewerHost.innerHTML = `<div class="viewer-empty">No changes between ${esc(r.baseLabel)} and ${esc(r.headLabel)}</div>`;
    }
  }
}

async function refresh(manual = false) {
  if (!state.review) {
    if (manual) await loadReview();
    return;
  }
  const prevHash = state.current ? entryOf(state.current)?.hash : undefined;
  try {
    state.review = await api.review(state.target);
    state.marks = await api.readMarks(repo());
  } catch (e) {
    status(String(e).replace(/^Error: /, ""));
    return;
  }
  if (state.settings.treeMode === "all" && manual) state.repoFiles = await api.repoFiles(repo()).catch(() => state.repoFiles);
  renderTop();
  updateTree();
  renderCrumb();
  const cur = state.current;
  if (cur) {
    const h = entryOf(cur)?.hash;
    if (h !== prevHash || manual) await openFile(cur, { keepScroll: true, focus: false });
  }
  if (manual) status("Refreshed");
}

window.addEventListener("focus", () => void refresh());
setInterval(() => {
  if (document.hasFocus()) void refresh();
}, 10_000);
setInterval(() => void pollThreads(), 2_500);

const sameTarget = (a: Target, b: Target) =>
  a.repo.toLowerCase() === b.repo.toLowerCase() && (a.base ?? "") === (b.base ?? "") && (a.head ?? "") === (b.head ?? "");

// `differ open` / differ_open for this window's target (refresh in place) or a new one.
onOpenTarget((t) => {
  if (!t.repo) return void showWelcome();
  if (state.review && sameTarget(t, state.target)) return void refresh(true);
  state.target = t;
  state.current = null;
  contentCache.clear();
  void loadReview().then(() => {
    if (!state.review) void showWelcome(state.error);
  });
}).catch(() => {});

// UI automation hook.
(window as unknown as { __differ: unknown }).__differ = {
  viewer,
  cmd,
  openFile,
  nav,
  palette,
  tree,
  state,
  openRepo: (path: string) => openRepo(path),
  showWelcome: (error?: string) => showWelcome(error),
};

// ---------- welcome / open repository ----------

/** Retarget the window to a repository (any folder inside one). */
async function openRepo(path: string) {
  const next = { repo: path, base: null, head: null };
  if (await api.claimTarget(next).catch(() => false)) return status("Already open in another window");
  state.target = next;
  state.current = null;
  contentCache.clear();
  await loadReview();
  if (!state.review) await showWelcome(`Not a git repository: ${path}`);
}

async function chooseRepo() {
  const path = await pickFolder().catch((e) => {
    status(String(e));
    return null;
  });
  if (path) await openRepo(path);
}

async function showWelcome(error = "") {
  state.target = { repo: "", base: null, head: null };
  void api.claimTarget(state.target).catch(() => {});
  state.review = null;
  state.current = null;
  state.threads = [];
  state.repoFiles = null;
  void setWindowTitle("Differ");
  renderTop();
  updateTree();
  renderCrumb();
  const recents = await api.recentRepos().catch(() => []);
  const ago = (ms: number) => {
    const m = Math.round((Date.now() - ms) / 60_000);
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    if (m < 60 * 24) return `${Math.round(m / 60)}h ago`;
    return `${Math.round(m / 1440)}d ago`;
  };
  viewerHost.innerHTML = `<div class="welcome">
    <div class="welcome-title">Differ</div>
    <div class="welcome-sub">Review what changed in a git repository.</div>
    ${error ? `<div class="welcome-error">${esc(error)}</div>` : ""}
    <button class="welcome-open" id="welcome-open">Open repository… <kbd>${isMac ? "⌘" : "Ctrl+"}O</kbd></button>
    ${
      recents.length
        ? `<div class="welcome-head">Recent</div><div class="welcome-recents">${recents
            .map(
              (r, i) => `<button class="welcome-recent" data-i="${i}">
                <span class="welcome-name">${esc(r.name)}</span>
                <span class="welcome-path">${esc(r.path)}</span>
                <span class="welcome-when">${ago(r.openedAt)}</span></button>`,
            )
            .join("")}</div>`
        : ""
    }
  </div>`;
  viewerHost.querySelector("#welcome-open")?.addEventListener("click", () => void chooseRepo());
  viewerHost.querySelectorAll<HTMLButtonElement>(".welcome-recent").forEach((b) =>
    b.addEventListener("click", () => void openRepo(recents[Number(b.dataset.i)].path)),
  );
}

// Ctrl/⌘+O switches repository from anywhere, except inside a vim-mode editor where Ctrl+O is "back".
window.addEventListener("keydown", (e) => {
  const inVimEditor = state.settings.vim && !isMac && !!(e.target as HTMLElement | null)?.closest?.(".cm-editor");
  if ((isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "o" && !inVimEditor) {
    e.preventDefault();
    void chooseRepo();
  }
});

async function init() {
  applyLayout();
  hints();
  info();
  renderTop();
  try {
    state.target = await api.launchTarget();
  } catch (e) {
    state.error = String(e);
  }
  if (!state.target.repo) {
    await showWelcome();
    return;
  }
  await loadReview();
  if (!state.review) await showWelcome(state.error);
}

void init();
