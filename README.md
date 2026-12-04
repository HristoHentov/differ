# Differ

**A fast, keyboard-first desktop diff reviewer for code your AI agent wrote.**

Your coding agent just touched a dozen files. Before you commit or push, open the change in Differ. You get a real
editor-grade diff, code navigation that works across the whole repo, and review comments the agent can read and
answer. It's all local: no account, no server, no upload.

Differ is a [Tauri 2](https://tauri.app) app (Rust backend, CodeMirror 6 frontend). One small binary is the desktop
app, a CLI and an [MCP](https://modelcontextprotocol.io) server. It runs on Windows, macOS and Linux.

## Features

### Reviewing
- **Split or unified diffs** with "collapse unchanged" for modified and renamed files, and a single editor for added
  and deleted ones. Syntax highlighting covers TypeScript/JavaScript, C#, Java, Kotlin, Python, Go, Rust and more.
- **Any comparison.** The default is the working tree (including untracked files) against the merge-base with the
  default branch. You can also pick any `--base`/`--head`, a single `--commit`, or `--uncommitted` changes only.
  Renames are detected.
- **Read tracking.** Mark a file read and jump to the next unread one. If the file changes again, its mark resets.
- **Sticky scopes.** The enclosing class or function stays pinned at the top while you scroll, like VS Code's
  sticky scroll.
- **Changed or all files.** Use the virtualized file tree to switch between the diff and the whole repository.

### Navigating
- **Go to definition, implementation and usages** (F12, Ctrl/⌘-click, Shift+F12). Differ uses a language server when
  one is installed (`typescript-language-server`, `csharp-ls`, or any you configure). Otherwise it falls back to
  tree-sitter symbols and text search, so navigation still works without one.
- **Go to file, symbol in file, symbol in repo** (Ctrl/⌘+P, Ctrl/⌘+Shift+O, Ctrl/⌘+T), plus back and forward history.
- **Search** over the changed files or the whole repo, with regex, case and whole-word options. It's powered by
  ripgrep's engine.
- **Command palette** (Ctrl/⌘+Shift+P) and an optional **vim mode** with `gd`, `gr`, `]c`, `<Space>p` and friends.
  Press `?` in the app to see every shortcut.

### Reviewing with an AI agent
- **Inline review threads.** Click a line number (or press `c`) to leave a comment. Threads stay anchored to their
  line and can be replied to, resolved and reopened.
- **The agent answers in the same threads.** Through the MCP server (or the CLI), Claude Code or any other MCP client
  can list the comments waiting for it, reply, resolve, and leave comments of its own. A toast in the app tells you
  when it replies.
- **One window.** `differ open` from a terminal or the agent's `differ_open` call retargets the window that's already
  open instead of spawning another.
- **Claude Code mod** (optional). It adds a `/differ` command, a band above the prompt showing how many comments are
  waiting for Claude, and sends those threads along with your next prompt.

Review state (threads, read marks) lives in SQLite inside the repo's own git directory
(`<git common dir>/differ/differ.db`). It never touches your working tree and is shared across worktrees.

## Install

Differ is built from source. You need **Rust** (stable) and **Node.js 18+**, plus the platform pieces below. Each
install script builds a release binary and puts it in `~/.local/bin`. If the `claude` CLI is on your PATH, the script
also registers the MCP server with Claude Code.

```sh
git clone https://github.com/HristoHentov/differ.git
cd differ
```

### Windows

Prerequisites:
- [Rust](https://rustup.rs) with the MSVC toolchain.
- Visual Studio Build Tools with the **Desktop development with C++** workload.
- WebView2 Runtime. It comes with Windows 11 and current Windows 10.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

This installs `%USERPROFILE%\.local\bin\differ.exe`. Add that folder to your PATH to run `differ` from any terminal.

### macOS

Prerequisites:
- Xcode Command Line Tools (`xcode-select --install`).
- Rust and Node.js.

```sh
scripts/install.sh
```

This installs `~/Applications/Differ.app` and a `~/.local/bin/differ` symlink.

### Linux

Prerequisites: Rust, Node.js and the WebKitGTK development packages. On Debian or Ubuntu:

```sh
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev build-essential
scripts/install.sh
```

This installs `~/.local/bin/differ`.

Pass `-NoBuild` (Windows) or `--no-build` (macOS, Linux) to reinstall the last build without recompiling.

## Usage

```sh
differ                          # open the current repo: working tree vs merge-base with the default branch
differ open ~/src/app --uncommitted
differ open . --commit HEAD~1   # review one commit
differ open . --base main --head feature
differ files .                  # print the changed files: "S +adds -dels path"
```

Inside the app: `n`/`p` next and previous change, `]`/`[` next and previous unread file, `m` mark read, `c` comment,
`s` split or unified, `?` all shortcuts. On Windows and Linux, ⌘ is Ctrl and ⌥ is Alt.

### Review threads from the CLI

```sh
differ annotations                 # threads waiting on the agent (--open, --all, --json)
differ annotate src/app.ts:42 "Is this null-safe?"
differ reply 7 "Fixed in the latest change" --resolve
differ resolve 7
```

## Use with Claude Code

Register the MCP server. The install scripts do this for you when `claude` is on your PATH.

```sh
claude mcp add --scope user differ -- ~/.local/bin/differ mcp
# Windows:
claude mcp add --scope user differ -- "%USERPROFILE%\.local\bin\differ.exe" mcp
```

This gives Claude the tools `differ_open`, `differ_annotations`, `differ_reply`, `differ_annotate` and
`differ_resolve`. To have Claude open diffs in Differ instead of printing them, add this to `~/.claude/CLAUDE.md`:

> When the user asks for a diff, open it in Differ (`differ_open`) instead of printing it.

The optional mod in [`claude-mod/`](claude-mod) adds `/differ` and the "comments waiting for Claude" band. Copy it into
a Claude Code session's dev-mods folder, or start Claude Code with `--plugin-dir claude-mod`.

## Language servers

Differ looks for language servers on your PATH and in the usual npm, dotnet and scoop locations:

```sh
npm install -g typescript-language-server typescript   # TypeScript / JavaScript
dotnet tool install -g csharp-ls                        # C#
```

To add or override servers, edit `~/.config/differ/languages.json`:

```json
{ "servers": [{ "id": "typescript", "extensions": ["ts"], "command": ["typescript-language-server", "--stdio"],
  "rootMarkers": ["tsconfig.json"], "languageIds": { "ts": "typescript" } }] }
```

## Development

```sh
npm install
differ serve <repo> &      # HTTP backend on 127.0.0.1:1421
npx vite                   # UI in a normal browser at http://localhost:1420 (proxies /invoke)
npx tauri dev              # the desktop app with hot reload
```

`scripts/fixture.sh` builds a small C# + TypeScript test repo with a feature branch. On Windows, run it with Git Bash.
For UI automation, the app exposes `window.__differ = { viewer, cmd, openFile, nav, palette, tree, state }`.

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Differ is free to use, modify and share for any noncommercial purpose:
personal projects, study, research, hobby work, and use by charities, schools and public institutions. **Commercial
use requires a separate license.** To ask for one, open an issue. The software comes as is, with no warranty and no
liability.
