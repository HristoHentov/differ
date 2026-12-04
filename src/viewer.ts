// The diff viewer: single editor for added/deleted/unchanged files, MergeView (split) or
// unifiedMergeView for modified/renamed ones.
import { Compartment, EditorSelection, EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap } from "@codemirror/commands";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { MergeView, getChunks, goToNextChunk, goToPreviousChunk, unifiedMergeView } from "@codemirror/merge";
import { vim } from "@replit/codemirror-vim";
import type { Contents, Symbol, Thread } from "./api";
import { setDraft, setThreads, threadField } from "./annotations";
import { loadLanguage } from "./lang";
import { Sticky } from "./sticky";
import { editorTheme, highlight } from "./theme";

export type Side = "old" | "new";
export type Layout = "split" | "unified";

export interface OpenFile {
  path: string;
  oldPath?: string;
  status: "A" | "M" | "D" | "R" | "U";
  binary: boolean;
  hash: string;
}

export interface ViewerHooks {
  lineNumberClick(side: Side, line: number): void;
  definitionClick(side: Side, view: EditorView, pos: number): void;
  cursor(): void;
  symbols(path: string, text: string): Promise<Symbol[]>;
}

// ---------- flash field ----------

const flashEffect = StateEffect.define<number | null>();
const flashDeco = Decoration.line({ class: "cm-flash" });
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(v, tr) {
    v = v.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(flashEffect)) v = e.value === null ? Decoration.none : Decoration.set([flashDeco.range(e.value)]);
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export class Viewer {
  file: OpenFile | null = null;
  contents: Contents | null = null;
  layout: Layout = "split";
  collapse = true;
  vimMode = false;
  merge: MergeView | null = null;
  views: Partial<Record<Side, EditorView>> = {};
  active: Side = "new";
  private stickies: Sticky[] = [];
  private symbols: Partial<Record<Side, Symbol[]>> = {};
  private threads: Thread[] = [];
  private langs: Compartment[] = [];
  private token = 0;

  constructor(
    readonly host: HTMLElement,
    private hooks: ViewerHooks,
  ) {}

  // ---------- building ----------

  private extensions(side: Side, unified: boolean, tint: "" | "add" | "del"): Extension[] {
    const lang = new Compartment();
    this.langs.push(lang);
    const ext: Extension[] = [];
    if (this.vimMode) ext.push(vim({ status: true }));
    ext.push(
      lineNumbers({
        domEventHandlers: {
          mousedown: (view, block, event) => {
            const ev = event as MouseEvent;
            if (ev.button !== 0) return false;
            ev.preventDefault();
            const line = view.state.doc.lineAt(block.from).number;
            this.hooks.lineNumberClick(side, line);
            return true;
          },
        },
      }),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      EditorState.readOnly.of(true),
      EditorState.tabSize.of(4),
      EditorView.lineWrapping,
      search({ top: true }),
      highlightSelectionMatches(),
      keymap.of([...searchKeymap, ...defaultKeymap]),
      editorTheme,
      highlight,
      lang.of([]),
      threadField(side, unified),
      flashField,
      EditorView.domEventHandlers({
        mousedown: (e, view) => {
          if ((e.metaKey || e.ctrlKey) && e.button === 0) {
            const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
            if (pos != null) {
              e.preventDefault();
              view.dispatch({ selection: EditorSelection.cursor(pos) });
              this.hooks.definitionClick(side, view, pos);
              return true;
            }
          }
          return false;
        },
        focus: () => {
          this.active = side;
          this.hooks.cursor();
          return false;
        },
      }),
      EditorView.updateListener.of((u) => {
        if (u.selectionSet || u.focusChanged) this.hooks.cursor();
      }),
    );
    if (tint) ext.push(EditorView.editorAttributes.of({ class: `tint-${tint}` }));
    return ext;
  }

  private clear() {
    for (const s of this.stickies) s.destroy();
    this.stickies = [];
    if (this.merge) this.merge.destroy();
    else for (const v of Object.values(this.views)) v?.destroy();
    this.merge = null;
    this.views = {};
    this.langs = [];
    this.host.textContent = "";
  }

  private scrollers(): HTMLElement[] {
    if (this.merge) return [this.merge.dom];
    return Object.values(this.views).map((v) => v!.scrollDOM);
  }

  /** Show a file. keepScroll: preserve the scroll position (reload of the same file). */
  show(file: OpenFile, contents: Contents, opts: { keepScroll?: boolean } = {}) {
    const same = this.file?.path === file.path;
    const scroll = opts.keepScroll && same ? this.scrollers().map((s) => s.scrollTop) : null;
    const hadFocus = this.host.contains(document.activeElement);
    const sel = opts.keepScroll && same ? this.activeView()?.state.selection.main.head : undefined;
    this.file = file;
    this.contents = contents;
    this.build();
    if (scroll) {
      this.scrollers().forEach((s, i) => (s.scrollTop = scroll[i] ?? 0));
      if (sel !== undefined) {
        const v = this.activeView();
        if (v) v.dispatch({ selection: EditorSelection.cursor(Math.min(sel, v.state.doc.length)) });
      }
    } else {
      this.jumpToFirstChange();
    }
    if (hadFocus) this.focus();
  }

  rebuild() {
    if (!this.file || !this.contents) return;
    const scroll = this.scrollers().map((s) => s.scrollTop);
    this.build();
    this.scrollers().forEach((s, i) => (s.scrollTop = scroll[i] ?? 0));
  }

  private build() {
    this.clear();
    const token = ++this.token;
    const file = this.file!;
    const c = this.contents!;
    const root = document.createElement("div");
    root.className = "viewer-root";
    this.host.append(root);

    if (c.binary || file.binary) {
      root.innerHTML = `<div class="viewer-empty">Binary file — not shown</div>`;
      return;
    }

    const modified = file.status === "M" || file.status === "R";
    if (!modified) {
      const doc = (file.status === "D" ? c.old : c.new) ?? "";
      const side: Side = file.status === "D" ? "old" : "new";
      const tint = file.status === "A" ? "add" : file.status === "D" ? "del" : "";
      const view = new EditorView({
        parent: root,
        state: EditorState.create({ doc, extensions: this.extensions(side, false, tint) }),
      });
      root.classList.add("single");
      this.views = { [side]: view };
      this.active = side;
    } else if (this.layout === "split") {
      this.merge = new MergeView({
        parent: root,
        a: { doc: c.old ?? "", extensions: this.extensions("old", false, "") },
        b: { doc: c.new ?? "", extensions: this.extensions("new", false, "") },
        highlightChanges: true,
        gutter: true,
        collapseUnchanged: this.collapse ? { margin: 4, minSize: 10 } : undefined,
        diffConfig: { scanLimit: 5000 },
      });
      root.classList.add("split");
      this.views = { old: this.merge.a, new: this.merge.b };
      this.active = "new";
    } else {
      const ext = this.extensions("new", true, "");
      ext.push(
        unifiedMergeView({
          original: c.old ?? "",
          mergeControls: false,
          highlightChanges: true,
          gutter: true,
          syntaxHighlightDeletions: true,
          collapseUnchanged: this.collapse ? { margin: 4, minSize: 10 } : undefined,
          diffConfig: { scanLimit: 5000 },
        }),
      );
      const view = new EditorView({ parent: root, state: EditorState.create({ doc: c.new ?? "", extensions: ext }) });
      root.classList.add("single");
      this.views = { new: view };
      this.active = "new";
    }

    // Threads
    this.pushThreads();

    // Language (lazy)
    const lp = loadLanguage(file.path);
    if (lp)
      void lp.then((l) => {
        if (token !== this.token) return;
        Object.values(this.views).forEach((v, idx) => {
          const comp = this.langs[idx];
          if (v && comp) v.dispatch({ effects: comp.reconfigure(l) });
        });
      });

    // Sticky scopes
    for (const [side, view] of Object.entries(this.views) as [Side, EditorView][]) {
      const scroller = this.merge ? this.merge.dom : view.scrollDOM;
      const st = new Sticky(this.host, view, scroller, (v, line0) => this.gotoLineInView(v, line0, 0));
      this.stickies.push(st);
      const text = view.state.doc.toString();
      const cached = this.symbols[side];
      if (cached && this.symbolsKey[side] === file.path + "\u0000" + text.length) st.setSymbols(cached);
      void this.hooks
        .symbols(side === "old" ? file.oldPath ?? file.path : file.path, text)
        .then((syms) => {
          if (token !== this.token) return;
          this.symbols[side] = syms;
          this.symbolsKey[side] = file.path + "\u0000" + text.length;
          st.setSymbols(syms);
        })
        .catch(() => {});
    }
  }
  private symbolsKey: Partial<Record<Side, string>> = {};

  // ---------- threads ----------

  setThreads(threads: Thread[]) {
    this.threads = threads;
    this.pushThreads();
  }

  private pushThreads() {
    for (const v of Object.values(this.views)) v?.dispatch({ effects: setThreads.of(this.threads) });
  }

  openDraft(side: Side, line: number) {
    const target = this.views[side] ?? this.views.new;
    if (!target) return;
    for (const v of Object.values(this.views)) if (v !== target) v?.dispatch({ effects: setDraft.of(null) });
    const docLine = side === "old" && !this.views.old ? line : Math.min(line, target.state.doc.lines);
    target.dispatch({
      effects: [
        setDraft.of({ side, line: docLine }),
        EditorView.scrollIntoView(target.state.doc.line(Math.min(docLine, target.state.doc.lines)).from, { y: "center" }),
      ],
    });
  }

  // ---------- navigation ----------

  activeView(): EditorView | null {
    return this.views[this.active] ?? this.views.new ?? this.views.old ?? null;
  }

  activeSide(): Side {
    return this.views[this.active] ? this.active : this.views.new ? "new" : "old";
  }

  focus() {
    this.activeView()?.focus();
  }

  hasChanges(): boolean {
    return !!this.file && (this.file.status === "M" || this.file.status === "R") && !this.contents?.binary;
  }

  /** dir = 1 next, -1 previous. */
  nextChange(dir: 1 | -1): boolean {
    const v = this.merge ? this.merge.b : this.views.new;
    if (!v || !this.hasChanges()) return false;
    const ok = dir > 0 ? goToNextChunk(v) : goToPreviousChunk(v);
    if (ok) {
      this.active = "new";
      const line = v.state.doc.lineAt(v.state.selection.main.head);
      v.dispatch({ effects: [EditorView.scrollIntoView(line.from, { y: "center" })] });
      this.flash(v, line.from);
    }
    return ok;
  }

  private jumpToFirstChange() {
    const v = this.merge ? this.merge.b : this.views.new;
    if (!v || !this.hasChanges()) {
      const any = this.activeView();
      if (any) any.scrollDOM.scrollTop = 0;
      return;
    }
    const chunks = this.merge ? this.merge.chunks : getChunks(v.state)?.chunks;
    if (!chunks || !chunks.length) return;
    const pos = Math.min(chunks[0].fromB, v.state.doc.length);
    v.dispatch({
      selection: EditorSelection.cursor(pos),
      effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 80 }),
    });
  }

  private flash(v: EditorView, pos: number) {
    const from = v.state.doc.lineAt(pos).from;
    v.dispatch({ effects: flashEffect.of(from) });
    setTimeout(() => {
      if (v.dom.isConnected) v.dispatch({ effects: flashEffect.of(null) });
    }, 900);
  }

  gotoLineInView(v: EditorView, line0: number, col: number) {
    const ln = v.state.doc.line(Math.min(Math.max(1, line0 + 1), v.state.doc.lines));
    const pos = Math.min(ln.from + col, ln.to);
    v.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    this.flash(v, pos);
    v.focus();
  }

  /** 0-based line / UTF-16 col. */
  gotoLine(side: Side, line0: number, col = 0) {
    const v = this.views[side] ?? this.activeView();
    if (!v) return;
    this.active = this.views[side] ? side : this.activeSide();
    this.gotoLineInView(v, line0, col);
  }

  cursorInfo(): { side: Side; line: number; col: number } | null {
    const v = this.activeView();
    if (!v) return null;
    const head = v.state.selection.main.head;
    const line = v.state.doc.lineAt(head);
    return { side: this.activeSide(), line: line.number, col: head - line.from + 1 };
  }

  /** Line (0-based) + UTF-16 col + word under the cursor of a view. */
  wordAt(v: EditorView, pos: number): { word: string; line0: number; col: number } | null {
    const r = v.state.wordAt(pos);
    const line = v.state.doc.lineAt(pos);
    if (!r) return null;
    return { word: v.state.sliceDoc(r.from, r.to), line0: line.number - 1, col: pos - line.from };
  }

  sideOf(v: EditorView): Side {
    return this.views.old === v ? "old" : "new";
  }

  refreshSticky() {
    for (const s of this.stickies) s.schedule();
  }
}
