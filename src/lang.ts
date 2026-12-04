// Languages for highlighting, loaded lazily with dynamic imports.
import { StreamLanguage, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

type Loader = () => Promise<Extension>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const legacy = (p: Promise<StreamParser<any>>): Promise<Extension> => p.then((m) => StreamLanguage.define(m));

const loaders: Record<string, Loader> = {
  javascript: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  jsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
  typescript: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  tsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true, jsx: true })),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  markdown: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  csharp: () => legacy(import("@codemirror/legacy-modes/mode/clike").then((m) => m.csharp)),
  java: () => legacy(import("@codemirror/legacy-modes/mode/clike").then((m) => m.java)),
  kotlin: () => legacy(import("@codemirror/legacy-modes/mode/clike").then((m) => m.kotlin)),
  yaml: () => legacy(import("@codemirror/legacy-modes/mode/yaml").then((m) => m.yaml)),
  xml: () => legacy(import("@codemirror/legacy-modes/mode/xml").then((m) => m.xml)),
  html: () => legacy(import("@codemirror/legacy-modes/mode/xml").then((m) => m.html)),
  shell: () => legacy(import("@codemirror/legacy-modes/mode/shell").then((m) => m.shell)),
  sql: () => legacy(import("@codemirror/legacy-modes/mode/sql").then((m) => m.standardSQL)),
  css: () => legacy(import("@codemirror/legacy-modes/mode/css").then((m) => m.css)),
  scss: () => legacy(import("@codemirror/legacy-modes/mode/css").then((m) => m.sCSS)),
  less: () => legacy(import("@codemirror/legacy-modes/mode/css").then((m) => m.less)),
  python: () => legacy(import("@codemirror/legacy-modes/mode/python").then((m) => m.python)),
  go: () => legacy(import("@codemirror/legacy-modes/mode/go").then((m) => m.go)),
  rust: () => legacy(import("@codemirror/legacy-modes/mode/rust").then((m) => m.rust)),
  toml: () => legacy(import("@codemirror/legacy-modes/mode/toml").then((m) => m.toml)),
  powershell: () => legacy(import("@codemirror/legacy-modes/mode/powershell").then((m) => m.powerShell)),
  dockerfile: () => legacy(import("@codemirror/legacy-modes/mode/dockerfile").then((m) => m.dockerFile)),
};

const byExt: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  json: "json", jsonc: "json", json5: "json",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  cs: "csharp", csx: "csharp", java: "java", kt: "kotlin", kts: "kotlin",
  yaml: "yaml", yml: "yaml",
  xml: "xml", csproj: "xml", props: "xml", targets: "xml", config: "xml", resx: "xml", xaml: "xml", svg: "xml", nuspec: "xml",
  html: "html", htm: "html",
  sh: "shell", bash: "shell", zsh: "shell",
  sql: "sql",
  css: "css", scss: "scss", less: "less",
  py: "python", go: "go", rs: "rust",
  toml: "toml", sln: "toml", editorconfig: "toml", ini: "toml",
  ps1: "powershell", psm1: "powershell", psd1: "powershell",
  dockerfile: "dockerfile",
};

export function langName(path: string): string | null {
  const base = path.split("/").pop() ?? path;
  const lower = base.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) return "dockerfile";
  if (lower === ".editorconfig") return "toml";
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return null;
  return byExt[lower.slice(dot + 1)] ?? null;
}

const cache = new Map<string, Promise<Extension>>();

export function loadLanguage(path: string): Promise<Extension> | null {
  const name = langName(path);
  if (!name) return null;
  let p = cache.get(name);
  if (!p) {
    p = loaders[name]().catch(() => [] as Extension);
    cache.set(name, p);
  }
  return p;
}

