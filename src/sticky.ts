// Sticky scopes (like VS Code sticky scroll): an absolute overlay per editor.
import type { EditorView } from "@codemirror/view";
import type { Symbol } from "./api";

const MAX_ROWS = 5;
const SENTINEL = "\u0000init";

export class Sticky {
  private el: HTMLDivElement;
  private lastKey = SENTINEL; // not "" — or the empty overlay never hides
  private raf = 0;
  private symbols: Symbol[] = [];
  private onScroll = () => this.schedule();
  private ro: ResizeObserver;

  constructor(
    private host: HTMLElement, // non-scrolling viewer host
    private view: EditorView,
    private scroller: HTMLElement, // .cm-scroller, or .cm-mergeView in split view
    private jump: (view: EditorView, line0: number) => void,
  ) {
    this.el = document.createElement("div");
    this.el.className = "sticky";
    this.el.style.display = "none";
    host.append(this.el);
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
    this.ro = new ResizeObserver(() => this.schedule());
    this.ro.observe(view.dom);
  }

  setSymbols(s: Symbol[]) {
    this.symbols = s;
    this.lastKey = SENTINEL;
    this.schedule();
  }

  schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.update();
    });
  }

  private firstVisibleRow(extraPx: number): number {
    const v = this.view;
    const scTop = this.scroller.getBoundingClientRect().top;
    const y = scTop - v.documentTop + extraPx;
    if (y <= 0) return 0;
    const block = v.lineBlockAtHeight(y);
    return v.state.doc.lineAt(block.from).number - 1;
  }

  private scopesAt(row: number): number[] {
    const out: number[] = [];
    this.symbols.forEach((s, i) => {
      if (s.startLine <= row && s.endLine >= row && s.nameLine < row) out.push(i);
    });
    out.sort((a, b) => this.symbols[a].startLine - this.symbols[b].startLine || a - b);
    // Drop duplicates on the same name line.
    const seen = new Set<number>();
    const res = out.filter((i) => {
      const l = this.symbols[i].nameLine;
      if (seen.has(l)) return false;
      seen.add(l);
      return true;
    });
    return res.slice(-MAX_ROWS);
  }

  update() {
    const v = this.view;
    if (!this.symbols.length || !v.dom.isConnected) return this.render([]);
    const lh = v.defaultLineHeight;
    let scopes = this.scopesAt(this.firstVisibleRow(0));
    // Second pass: the overlay itself hides `rows` lines.
    if (scopes.length) scopes = this.scopesAt(this.firstVisibleRow(scopes.length * lh));
    this.render(scopes);
  }

  private render(scopes: number[]) {
    const key = scopes.join(",");
    const r = this.view.dom.getBoundingClientRect();
    const h = this.host.getBoundingClientRect();
    const sc = this.scroller.getBoundingClientRect();
    this.el.style.left = r.left - h.left + "px";
    this.el.style.width = r.width + "px";
    this.el.style.top = Math.max(r.top, sc.top) - h.top + "px";
    if (key === this.lastKey) return;
    this.lastKey = key;
    if (!scopes.length) {
      this.el.style.display = "none";
      this.el.textContent = "";
      return;
    }
    const v = this.view;
    const gutter = v.dom.querySelector(".cm-gutters") as HTMLElement | null;
    const gw = gutter ? gutter.getBoundingClientRect().width : 40;
    this.el.textContent = "";
    for (const i of scopes) {
      const s = this.symbols[i];
      if (s.nameLine + 1 > v.state.doc.lines) continue;
      const row = document.createElement("div");
      row.className = "sticky-row";
      row.style.height = v.defaultLineHeight + "px";
      const num = document.createElement("span");
      num.className = "sticky-num";
      num.style.width = gw + "px";
      num.textContent = String(s.nameLine + 1);
      const txt = document.createElement("span");
      txt.className = "sticky-text";
      txt.textContent = v.state.doc.line(s.nameLine + 1).text;
      row.append(num, txt);
      row.onmousedown = (e) => e.preventDefault();
      row.onclick = () => this.jump(v, s.nameLine);
      this.el.append(row);
    }
    this.el.style.display = this.el.childElementCount ? "block" : "none";
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.scroller.removeEventListener("scroll", this.onScroll);
    this.ro.disconnect();
    this.el.remove();
  }
}
