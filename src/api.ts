// Backend access: Tauri `invoke` inside the app, HTTP (`differ serve`) in a normal browser.

export interface Target {
  repo: string;
  base?: string | null;
  head?: string | null;
}

export type Status = "A" | "M" | "D" | "R";

export interface FileEntry {
  path: string;
  oldPath?: string;
  status: Status;
  additions: number;
  deletions: number;
  binary: boolean;
  hash: string;
}

export interface Review {
  repoRoot: string;
  repoName: string;
  branch: string;
  baseLabel: string;
  baseOid: string;
  headLabel: string;
  files: FileEntry[];
}

export interface Contents {
  old: string | null;
  new: string | null;
  binary: boolean;
}

export interface Hit {
  line: number;
  col: number;
  endCol: number;
  text: string;
}
export interface SearchResult {
  results: { path: string; hits: Hit[] }[];
  total: number;
  files: number;
  ms: number;
  truncated: boolean;
}

export interface Symbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  nameLine: number;
  nameCol: number;
  parent: number | null;
}

export interface WorkspaceSymbol {
  name: string;
  kind: string;
  path: string;
  line: number;
  col: number;
  container: string | null;
  score: number;
}

export interface Loc {
  path: string;
  inRepo: boolean;
  line: number;
  col: number;
  preview: string;
}

export interface Message {
  id: number;
  author: "user" | "claude";
  body: string;
  createdAt: number;
}

export interface Thread {
  id: number;
  file: string;
  side: "old" | "new";
  line: number;
  anchor: string;
  status: "open" | "resolved";
  waitingOn?: "claude" | "user";
  messages: Message[];
}

export const inTauri = "__TAURI_INTERNALS__" in window;

let tauriInvoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null = null;

export async function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  if (inTauri) {
    let inv = tauriInvoke;
    if (!inv) inv = tauriInvoke = (await import("@tauri-apps/api/core")).invoke as typeof inv & object;
    return (await inv(cmd, args)) as T;
  }
  const res = await fetch(`/invoke/${cmd}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(await res.text());
  return (await res.json()) as T;
}

export const api = {
  launchTarget: () => invoke<Target>("launch_target"),
  /** Switch this window to `target`; true if another window already showed it (and was brought forward). */
  claimTarget: (target: Target) => invoke<boolean>("claim_target", { target }),
  newWindow: () => invoke<null>("new_window"),
  review: (target: Target) => invoke<Review>("review", { target }),
  fileContents: (target: Target, path: string, oldPath: string | undefined, status: string) =>
    invoke<Contents>("file_contents", { target, path, oldPath, status }),
  repoFiles: (repo: string) => invoke<string[]>("repo_files", { repo }),
  readFile: (repo: string, path: string) => invoke<string>("read_file", { repo, path }),
  search: (repo: string, query: string, regex: boolean, kase: boolean, paths: string[] | null, word = false) =>
    invoke<SearchResult>("search", { repo, query, regex, case: kase, word, paths }),
  symbols: (repo: string, path: string, text?: string) => invoke<Symbol[]>("symbols", { repo, path, text }),
  workspaceSymbols: (repo: string, query: string) => invoke<WorkspaceSymbol[]>("workspace_symbols", { repo, query }),
  definitionsByName: (repo: string, name: string) => invoke<WorkspaceSymbol[]>("definitions_by_name", { repo, name }),
  lspNav: (repo: string, path: string, line: number, col: number, kind: string) =>
    invoke<Loc[]>("lsp_nav", { repo, path, line, col, kind }),
  lspWarm: (repo: string, path: string) => invoke<null>("lsp_warm", { repo, path }),
  lspExtensions: () => invoke<string[]>("lsp_extensions"),
  recentRepos: () => invoke<Recent[]>("recent_repos"),
  rememberRepo: (repo: string) => invoke<Recent[]>("remember_repo", { repo }),
  threads: (repo: string) => invoke<Thread[]>("threads", { repo, filter: "all" }),
  createThread: (repo: string, file: string, side: string, line: number, anchor: string, body: string) =>
    invoke<Thread>("create_thread", { repo, file, side, line, anchor, body }),
  reply: (repo: string, threadId: number, body: string) => invoke<Thread>("reply", { repo, threadId, body }),
  setThreadStatus: (repo: string, threadId: number, status: string) =>
    invoke<Thread>("set_thread_status", { repo, threadId, status }),
  deleteMessage: (repo: string, id: number) => invoke<null>("delete_message", { repo, id }),
  moveThread: (repo: string, threadId: number, line: number, anchor?: string) =>
    invoke<Thread>("move_thread", { repo, threadId, line, anchor }),
  readMarks: (repo: string) => invoke<Record<string, string>>("read_marks", { repo }),
  setRead: (repo: string, path: string, hash: string | null) => invoke<null>("set_read", { repo, path, hash }),
};

export interface Recent {
  path: string;
  name: string;
  openedAt: number;
}

/** Native folder picker in the app; a plain prompt in a browser (`differ serve`). */
export async function pickFolder(): Promise<string | null> {
  if (!inTauri) return window.prompt("Repository path")?.trim() || null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ directory: true, multiple: false, title: "Open repository" });
  return typeof picked === "string" ? picked : null;
}

export async function onOpenTarget(cb: (t: Target) => void): Promise<void> {
  if (!inTauri) return;
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  await getCurrentWebviewWindow().listen<Target>("open-target", (e) => cb(e.payload));
}

export async function setWindowTitle(title: string): Promise<void> {
  document.title = title;
  if (!inTauri) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(title);
  } catch {
    /* ignore */
  }
}

export const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
