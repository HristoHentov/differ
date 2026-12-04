// Review threads rendered as CodeMirror block widgets after the anchored line.
import { EditorState, StateEffect, StateField, type Extension, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { getChunks, getOriginalDoc } from "@codemirror/merge";
import { api, isMac, type Thread } from "./api";

export interface Draft {
  side: "old" | "new";
  line: number; // 1-based
}

export interface AnnotationHooks {
  repo(): string;
  file(): string;
  changed(): void; // threads changed: re-poll
  toast(msg: string, claude?: boolean): void;
  focusEditor(): void;
}

export const hooks: AnnotationHooks = {
  repo: () => "",
  file: () => "",
  changed: () => {},
  toast: () => {},
  focusEditor: () => {},
};

// Draft text survives re-renders and polls.
const drafts = new Map<string, string>();
const expandedResolved = new Set<number>();
let focusedKey: string | null = null;

export const setThreads = StateEffect.define<Thread[]>();
export const setDraft = StateEffect.define<Draft | null>();

// ---------- tiny markdown ----------

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function inline(s: string): string {
  const parts = s.split(/(`[^`]+`)/g);
  return parts
    .map((p) => {
      if (p.startsWith("`") && p.endsWith("`") && p.length > 1) return `<code>${esc(p.slice(1, -1))}</code>`;
      let h = esc(p);
      h = h.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
      h = h.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>");
      h = h.replace(/(https?:\/\/[^\s<]+[^\s<.,;:)\]])/g, '<a href="$1" target="_blank" rel="noreferrer">$1</a>');
      return h;
    })
    .join("");
}

export function markdown(src: string): string {
  const out: string[] = [];
  const blocks = src.split(/```/);
  blocks.forEach((b, i) => {
    if (i % 2 === 1) {
      const nl = b.indexOf("\n");
      const code = nl >= 0 ? b.slice(nl + 1) : b;
      out.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    } else if (b.length) {
      out.push(inline(b).replace(/\n/g, "<br>"));
    }
  });
  return out.join("");
}

export function relTime(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const modEnter = isMac ? "⌘↵" : "Ctrl+↵";

// ---------- composer ----------

function composer(
  key: string,
  placeholder: string,
  submitLabel: string,
  onSubmit: (body: string) => Promise<void>,
  onCancel: (() => void) | null,
  autofocus: boolean,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "composer";
  const ta = document.createElement("textarea");
  ta.placeholder = placeholder;
  ta.rows = 1;
  ta.value = drafts.get(key) ?? "";
  const autosize = () => {
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight + 2, 320) + "px";
  };
  ta.addEventListener("input", () => {
    drafts.set(key, ta.value);
    autosize();
  });
  ta.addEventListener("focus", () => (focusedKey = key));
  ta.addEventListener("blur", () => {
    if (focusedKey === key) focusedKey = null;
  });
  const submit = async () => {
    const body = ta.value.trim();
    if (!body) return;
    ta.disabled = true;
    try {
      await onSubmit(body);
      drafts.delete(key);
      ta.value = "";
    } catch (e) {
      hooks.toast(String(e));
    } finally {
      ta.disabled = false;
    }
  };
  ta.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void submit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (onCancel) onCancel();
      else {
        ta.blur();
        hooks.focusEditor();
      }
    }
  });
  const row = document.createElement("div");
  row.className = "composer-row";
  row.innerHTML = `<span class="hint">${modEnter} send · Esc cancel</span>`;
  if (onCancel) {
    const c = document.createElement("button");
    c.className = "btn";
    c.textContent = "Cancel";
    c.onclick = () => onCancel();
    row.append(c);
  }
  const s = document.createElement("button");
  s.className = "btn primary";
  s.textContent = submitLabel;
  s.onclick = () => void submit();
  row.append(s);
  wrap.append(ta, row);
  requestAnimationFrame(() => {
    autosize();
    if (autofocus || focusedKey === key) ta.focus();
  });
  return wrap;
}

// ---------- widgets ----------

/** Block widgets must not use margins (CodeMirror measures offsetHeight): pad a wrapper instead. */
function wrap(card: HTMLElement): HTMLElement {
  const w = document.createElement("div");
  w.className = "thread-wrap";
  w.append(card);
  return w;
}

class ThreadWidget extends WidgetType {
  constructor(
    readonly t: Thread,
    readonly lineChanged: boolean,
    readonly sig: string,
  ) {
    super();
  }
  eq(o: ThreadWidget) {
    return o.sig === this.sig;
  }
  ignoreEvent() {
    return true;
  }
  toDOM(): HTMLElement {
    const t = this.t;
    const resolved = t.status === "resolved";
    const card = document.createElement("div");
    card.className = "thread";
    card.dataset.thread = String(t.id);
    if (resolved) card.classList.add("resolved");
    if (t.waitingOn === "user") card.classList.add("waiting-user");
    const collapsed = resolved && !expandedResolved.has(t.id);

    const head = document.createElement("div");
    head.className = "thread-head";
    const state = resolved ? "Resolved" : t.waitingOn === "user" ? "Your turn" : "Waiting for Claude";
    head.innerHTML =
      `<span class="state ${resolved ? "s-resolved" : t.waitingOn === "user" ? "s-user" : "s-claude"}">${state}</span>` +
      (this.lineChanged ? `<span class="line-changed">line changed</span>` : "") +
      `<span class="tid">#${t.id}</span><span class="spacer"></span>`;
    const rb = document.createElement("button");
    rb.className = "btn ghost";
    rb.textContent = resolved ? "Reopen" : "Resolve";
    rb.onclick = async (e) => {
      e.stopPropagation();
      await api.setThreadStatus(hooks.repo(), t.id, resolved ? "open" : "resolved");
      hooks.changed();
    };
    const db = document.createElement("button");
    db.className = "btn ghost";
    db.textContent = "Delete";
    let armed = false;
    db.onclick = async (e) => {
      e.stopPropagation();
      if (!armed) {
        armed = true;
        db.textContent = "Confirm delete?";
        db.classList.add("danger");
        setTimeout(() => {
          armed = false;
          db.textContent = "Delete";
          db.classList.remove("danger");
        }, 3000);
        return;
      }
      await api.deleteMessage(hooks.repo(), t.id);
      hooks.changed();
    };
    head.append(rb, db);
    if (resolved) {
      head.classList.add("clickable");
      head.onclick = () => {
        if (expandedResolved.has(t.id)) expandedResolved.delete(t.id);
        else expandedResolved.add(t.id);
        hooks.changed();
      };
    }
    card.append(head);
    if (collapsed) return wrap(card);

    for (const m of t.messages) {
      const el = document.createElement("div");
      el.className = `msg msg-${m.author}`;
      el.innerHTML =
        `<div class="msg-meta"><b>${m.author === "claude" ? "Claude" : "You"}</b> · <span title="${new Date(m.createdAt).toLocaleString()}">${relTime(m.createdAt)}</span></div>` +
        `<div class="md">${markdown(m.body)}</div>`;
      card.append(el);
    }
    card.append(
      composer(
        `thread:${t.id}`,
        "Reply…",
        "Reply",
        async (body) => {
          await api.reply(hooks.repo(), t.id, body);
          hooks.changed();
        },
        null,
        false,
      ),
    );
    return wrap(card);
  }
}

class DraftWidget extends WidgetType {
  constructor(readonly d: Draft) {
    super();
  }
  eq(o: DraftWidget) {
    return o.d.side === this.d.side && o.d.line === this.d.line;
  }
  ignoreEvent() {
    return true;
  }
  toDOM(view: EditorView): HTMLElement {
    const d = this.d;
    const card = document.createElement("div");
    card.className = "thread draft";
    const key = `new:${hooks.file()}:${d.side}:${d.line}`;
    const cancel = () => {
      drafts.delete(key);
      view.dispatch({ effects: setDraft.of(null) });
      hooks.focusEditor();
    };
    card.append(
      composer(
        key,
        "Leave a comment for Claude…",
        "Comment",
        async (body) => {
          const anchor = lineText(view.state.doc, d.line).trim();
          await api.createThread(hooks.repo(), hooks.file(), d.side, d.line, anchor, body);
          view.dispatch({ effects: setDraft.of(null) });
          hooks.changed();
          hooks.focusEditor();
        },
        cancel,
        true,
      ),
    );
    return wrap(card);
  }
}

// ---------- placement ----------

function lineText(doc: Text, line: number): string {
  if (line < 1 || line > doc.lines) return "";
  return doc.line(line).text;
}

/** Re-anchor: stored line if its trimmed text equals the anchor, else nearest identical line, else keep + mark changed. */
export function reanchor(doc: Text, line: number, anchor: string): { line: number; changed: boolean } {
  const l = Math.min(Math.max(1, line), doc.lines);
  const a = anchor.trim();
  if (!a) return { line: l, changed: false };
  if (lineText(doc, l).trim() === a) return { line: l, changed: false };
  for (let d = 1; d < doc.lines; d++) {
    if (l - d >= 1 && lineText(doc, l - d).trim() === a) return { line: l - d, changed: false };
    if (l + d <= doc.lines && lineText(doc, l + d).trim() === a) return { line: l + d, changed: false };
    if (l - d < 1 && l + d > doc.lines) break;
  }
  return { line: l, changed: true };
}

/** Unified view: map an old-side line to the new-side line where its chunk is drawn. */
function oldLineToUnified(state: EditorState, oldLine: number): number {
  const orig = getOriginalDoc(state);
  const chunks = getChunks(state)?.chunks ?? [];
  const posA = orig.line(Math.min(Math.max(1, oldLine), orig.lines)).from;
  let offset = 0;
  for (const c of chunks) {
    if (posA < c.fromA) break;
    if (posA <= Math.max(c.fromA, c.toA - 1)) {
      const at = Math.min(Math.max(c.fromB, c.toB - 1), state.doc.length);
      return state.doc.lineAt(Math.max(0, at)).number;
    }
    offset = c.toB - c.toA;
  }
  const posB = Math.min(Math.max(0, posA + offset), state.doc.length);
  return state.doc.lineAt(posB).number;
}

interface FieldValue {
  threads: Thread[];
  draft: Draft | null;
  deco: DecorationSet;
}

function build(state: EditorState, side: "old" | "new", unified: boolean, threads: Thread[], draft: Draft | null) {
  const items: { pos: number; w: WidgetType; order: number }[] = [];
  const lines = new Set<number>();
  const doc = state.doc;
  for (const t of threads) {
    let line: number;
    let changed = false;
    if (t.side === side) {
      const r = reanchor(doc, t.line, t.anchor);
      line = r.line;
      changed = r.changed;
    } else if (unified && t.side === "old") {
      try {
        const orig = getOriginalDoc(state);
        const r = reanchor(orig, t.line, t.anchor);
        changed = r.changed;
        line = oldLineToUnified(state, r.line);
      } catch {
        continue;
      }
    } else continue;
    const sig = JSON.stringify(t) + changed + expandedResolved.has(t.id);
    items.push({ pos: doc.line(line).to, w: new ThreadWidget(t, changed, sig), order: t.id });
    lines.add(line);
  }
  if (draft && (draft.side === side || unified) && draft.line <= doc.lines) {
    const line = draft.side === side ? draft.line : unified ? oldLineToUnifiedSafe(state, draft.line) : draft.line;
    items.push({ pos: doc.line(line).to, w: new DraftWidget(draft), order: Number.MAX_SAFE_INTEGER });
  }
  items.sort((a, b) => a.pos - b.pos || a.order - b.order);
  const ranges = items.map((i) => Decoration.widget({ widget: i.w, block: true, side: 1 }).range(i.pos));
  for (const l of lines) ranges.push(commentedLine.range(doc.line(l).from));
  return Decoration.set(ranges, true);
}

const commentedLine = Decoration.line({ class: "cm-commented" });

function oldLineToUnifiedSafe(state: EditorState, line: number) {
  try {
    return oldLineToUnified(state, line);
  } catch {
    return Math.min(line, state.doc.lines);
  }
}

/** Thread field for one editor; `side` is the side of its document. */
export function threadField(side: "old" | "new", unified: boolean): Extension {
  const field = StateField.define<FieldValue>({
    create: () => ({ threads: [], draft: null, deco: Decoration.none }),
    update(v, tr) {
      let { threads, draft } = v;
      let dirty = tr.docChanged;
      for (const e of tr.effects) {
        if (e.is(setThreads)) {
          threads = e.value;
          dirty = true;
        } else if (e.is(setDraft)) {
          draft = e.value;
          dirty = true;
        }
      }
      // Unified view: chunks are computed after the first update.
      if (!dirty && unified && tr.startState.field(field, false) && getChunks(tr.state)?.chunks !== getChunks(tr.startState)?.chunks) dirty = true;
      if (!dirty) return v;
      return { threads, draft, deco: build(tr.state, side, unified, threads, draft) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
  return [
    field,
    EditorView.baseTheme({
      ".cm-commented": { boxShadow: "inset 3px 0 0 #986ee2" },
    }),
  ];
}
