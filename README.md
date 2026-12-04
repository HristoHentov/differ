<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="112" alt="Differ logo" />

# Differ

### Review what your AI agent changed before you push it.

A fast, keyboard-first desktop diff reviewer with real code navigation<br/>
and review threads your coding agent can read and answer.

[![Windows](https://img.shields.io/badge/Windows-0078D6?style=flat-square&logo=windows&logoColor=white)](#-install)
[![macOS](https://img.shields.io/badge/macOS-000000?style=flat-square&logo=apple&logoColor=white)](#-install)
[![Linux](https://img.shields.io/badge/Linux-FCC624?style=flat-square&logo=linux&logoColor=black)](#-install)
[![Tauri 2](https://img.shields.io/badge/Tauri_2-24C8DB?style=flat-square&logo=tauri&logoColor=white)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-B7410E?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org)
[![MCP](https://img.shields.io/badge/MCP_server-built_in-8A2BE2?style=flat-square)](#-use-it-with-claude-code)
[![License: PolyForm NC](https://img.shields.io/badge/license-PolyForm_Noncommercial-555?style=flat-square)](LICENSE)

[**Features**](#-features) · [**Install**](#-install) · [**Usage**](#-usage) · [**Claude Code**](#-use-it-with-claude-code) · [**Development**](#-development)

<br/>

<img src="docs/screenshots/split-threads.png" alt="Differ showing a side-by-side diff with a review thread answered by Claude" width="100%" />

<sub>Side-by-side diff of an agent's change. One review thread has Claude's answer, the other is waiting on Claude.</sub>

</div>

---

## Why Differ?

Coding agents can change a dozen files in a minute. Reading that as `git diff` in a terminal, or in a pull request
you haven't opened yet, is slow and easy to rush. Differ gives you a dedicated review window for the change on your
disk right now:

- 🧭 **Real navigation, not just a diff.** Jump to definitions and usages across the whole repo, not only the lines
  that changed.
- 💬 **A conversation with the agent, on the line in question.** Leave a comment. The agent reads it, fixes the code,
  and replies in the same thread.
- ⌨️ **Built for flow.** `n` next change, `m` mark read, `]` next unread file. Your hands stay on the keyboard.
- 🔒 **Entirely local.** No account, no server, no upload. Review state lives in your repo's own `.git` folder.

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🔍 Diffs you can actually read
Split or unified view, "collapse unchanged" for long files, and syntax highlighting for TypeScript, JavaScript, C#,
Java, Kotlin, Python, Go, Rust and more. Compare the working tree (untracked files included), any two refs, a single
commit, or only uncommitted work. Renames are detected.

</td>
<td width="50%" valign="top">

<img src="docs/screenshots/unified.png" alt="Unified diff view" />

</td>
</tr>
<tr>
<td width="50%" valign="top">

<img src="docs/screenshots/symbols.png" alt="Go to symbol in repo" />

</td>
<td width="50%" valign="top">

### 🧭 Navigate like an IDE
**Go to definition, implementation and usages** with F12 or Ctrl/⌘-click. Differ uses a real language server when
one is installed (`typescript-language-server`, `csharp-ls`, or [your own](#-language-servers-lsp)). Without one it falls back to tree-sitter
symbols and text search, so navigation always works. It also has go to file, go to symbol in a file or the whole
repo, and back/forward history.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ⚡ Search everything, instantly
Search the changed files or the whole repo, with regex, case-sensitive and whole-word options. It uses ripgrep's
engine, so results come back in milliseconds.

</td>
<td width="50%" valign="top">

<img src="docs/screenshots/search.png" alt="Search panel with highlighted hits" />

</td>
</tr>
<tr>
<td width="50%" valign="top">

<img src="docs/screenshots/go-to-file.png" alt="Go to file palette" />

</td>
<td width="50%" valign="top">

### ⌨️ Keyboard first, vim optional
A fuzzy file switcher, a command palette, and a one-key shortcut for every action. Turn on **vim mode** for `gd`,
`gr`, `]c`, `<Space>p` and friends. Press `?` in the app to see every shortcut.

</td>
</tr>
<tr>
<td width="50%" valign="top">

### ✅ Track your progress
Mark files read and jump to the next unread one. Read files collapse into their own group. If the agent changes a
file again, its read mark resets, so you never miss a late edit. The enclosing class or function stays pinned at the
top as you scroll.

</td>
<td width="50%" valign="top">

<img src="docs/screenshots/shortcuts.png" alt="Keyboard shortcuts overlay" />

</td>
</tr>
</table>

### 🤖 Made for reviewing with an AI agent

```mermaid
sequenceDiagram
    participant You
    participant Differ
    participant Agent as Claude Code (MCP)
    Agent->>Differ: differ_open: show my change
    You->>Differ: comment on cart.ts:43 "Is tax after discount right?"
    Agent->>Differ: differ_annotations: what's waiting for me?
    Agent->>Agent: fixes the code
    Agent->>Differ: differ_reply #1 "Yes, EU VAT applies to the price paid…"
    Differ-->>You: 🔔 toast: Claude replied on cart.ts:43
```

- **Inline review threads.** Click a line number or press `c`. Threads stay anchored to their line and can be replied
  to, resolved and reopened.
- **Built-in MCP server.** Claude Code, or any MCP client, can open the viewer, list the comments waiting for it,
  reply, resolve, and leave comments of its own.
- **One window, always.** `differ open` from a terminal or the agent retargets the window that's already open
  instead of spawning another.
- **Claude Code mod** (optional). It adds a `/differ` command and a band above the prompt saying how many comments
  are waiting for Claude, and it sends those threads along with your next prompt.

## 📦 Install

Differ builds from source in a few minutes. You need **[Rust](https://rustup.rs)** (stable) and
**[Node.js](https://nodejs.org) 18+**, plus the platform pieces below.

```sh
git clone https://github.com/HristoHentov/differ.git
cd differ
```

<details open>
<summary><b>🪟 Windows</b></summary>
<br/>

Prerequisites:
- Rust with the **MSVC** toolchain (the rustup default).
- [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with the **Desktop
  development with C++** workload.
- WebView2 Runtime. It comes with Windows 11 and current Windows 10.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

This installs `%USERPROFILE%.localbindiffer.exe` and a **Differ** Start menu shortcut. Add that folder to your `PATH` to run `differ` anywhere. Launched outside a repository, Differ opens on an *Open repository* screen that lists your recent repos.

</details>

<details>
<summary><b>🍎 macOS</b></summary>
<br/>

Prerequisites:
- Xcode Command Line Tools (`xcode-select --install`).
- Rust and Node.js.

```sh
scripts/install.sh
```

This installs `~/Applications/Differ.app` and a `~/.local/bin/differ` symlink.

</details>

<details>
<summary><b>🐧 Linux</b></summary>
<br/>

Prerequisites: Rust, Node.js and the WebKitGTK development packages. On Debian or Ubuntu:

```sh
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev build-essential
scripts/install.sh
```

This installs `~/.local/bin/differ`.

</details>

> [!TIP]
> If the `claude` CLI is on your PATH, the install scripts also register Differ's MCP server with Claude Code. Pass
> `-NoBuild` (Windows) or `--no-build` (macOS, Linux) to reinstall the last build without recompiling.

## 🚀 Usage

```sh
differ                                 # this repo: working tree vs merge-base with the default branch
differ open ~/src/app --uncommitted    # only what isn't committed yet
differ open . --commit HEAD~1          # a single commit
differ open . --base main --head feature
differ files .                         # print changed files: "S +adds -dels path"
```

| Key | Action | Key | Action |
|:---:|---|:---:|---|
| `n` / `p` | next / previous change | `c` | comment on line |
| `]` / `[` | next / previous unread file | `a` | next open thread |
| `m` | mark read, go to next | `s` | split ⇔ unified |
| `F12` | go to definition | `Shift+F12` | find usages |
| `Ctrl+P` | go to file | `Ctrl+T` | go to symbol in repo |
| `Ctrl+Shift+F` | search | `?` | all shortcuts |

<sub>On macOS, use ⌘ instead of Ctrl and ⌥ instead of Alt.</sub>

<details>
<summary><b>Review threads from the command line</b></summary>
<br/>

```sh
differ annotations                     # threads waiting on the agent (--open, --all, --json)
differ annotate src/app.ts:42 "Is this null-safe?"
differ reply 7 "Fixed in the latest change" --resolve
differ resolve 7
```

</details>

## 🤖 Use it with Claude Code

Register the MCP server. The install scripts do this for you when `claude` is on your PATH.

```sh
claude mcp add --scope user differ -- ~/.local/bin/differ mcp
```

```powershell
claude mcp add --scope user differ -- "%USERPROFILE%\.local\bin\differ.exe" mcp   # Windows
```

Claude gets five tools: `differ_open`, `differ_annotations`, `differ_reply`, `differ_annotate` and
`differ_resolve`. To have it show diffs in Differ instead of printing them, add this to `~/.claude/CLAUDE.md`:

> When the user asks for a diff, open it in Differ (`differ_open`) instead of printing it.

The optional mod in [`claude-mod/`](claude-mod) adds `/differ` and the "comments waiting for Claude" band. Copy it
into a Claude Code session's dev-mods folder, or start Claude Code with `--plugin-dir claude-mod`.

## 🧠 Language servers (LSP)

Go to definition, usages and implementation use a [language server](https://microsoft.github.io/language-server-protocol/)
when one is installed. Without one, Differ falls back to tree-sitter symbols and text search. Two servers are built in;
install one and Differ finds it on your `PATH` or in the usual npm, dotnet, scoop and nvm folders:

| Language | Install |
|---|---|
| TypeScript / JavaScript | `npm i -g typescript-language-server typescript` |
| C# | `dotnet tool install -g csharp-ls` |

**Bring your own:** any server that speaks LSP over stdio can be added in `~/.config/differ/languages.json`
(`%USERPROFILE%\.config\differ\languages.json` on Windows). For example, Rust:

```json
{ "servers": [
  { "id": "rust", "extensions": ["rs"], "command": ["rust-analyzer"],
    "rootMarkers": ["Cargo.toml"], "languageIds": { "rs": "rust" } }
] }
```

- `command`: the program and its arguments (add `--stdio` if the server needs it).
- `rootMarkers`: files that mark a project root. Differ uses the nearest folder above the file, so monorepos get one
  server per package.
- `languageIds`: the LSP language id for each extension.
- Reusing a built-in `id` (`typescript`, `csharp`) replaces that server.

Restart Differ after editing the file.

## 🛠 Development

```sh
npm install
differ serve <repo> &      # HTTP backend on 127.0.0.1:1421
npx vite                   # the UI in a normal browser at http://localhost:1420
npx tauri dev              # the desktop app with hot reload
```

`scripts/fixture.sh` builds a small C# + TypeScript test repo (on Windows, run it with Git Bash). For UI automation
and screenshots, the app exposes `window.__differ = { viewer, cmd, openFile, nav, palette, tree, state }`.

<details>
<summary><b>How it's built</b></summary>
<br/>

| Layer | What |
|---|---|
| Desktop shell | [Tauri 2](https://tauri.app) (WebView2, WKWebView, WebKitGTK) |
| Backend | Rust: [git2](https://crates.io/crates/git2) diffs, [tree-sitter](https://tree-sitter.github.io) symbols, ripgrep's `grep` crates, SQLite, a minimal LSP client |
| Frontend | TypeScript + [CodeMirror 6](https://codemirror.net) (`@codemirror/merge`), no framework |
| Integrations | CLI, an MCP server over stdio, and a Claude Code mod, all from the same `differ` binary |

</details>

## 📄 License

Differ is released under the [PolyForm Noncommercial License 1.0.0](LICENSE).

- ✅ **Free** for personal projects, study, research, hobby work, and use by charities, schools and public
  institutions.
- 💼 **Commercial use requires a separate license.** To ask for one, open an issue.
- ⚠️ Provided as is, with no warranty and no liability.

<div align="center">
<br/>
<sub>Built for people who still read the diff.</sub>
</div>
