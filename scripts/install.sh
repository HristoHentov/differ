#!/usr/bin/env bash
# Build and install Differ (macOS / Linux).
#   scripts/install.sh [--no-build]
# macOS: installs ~/Applications/Differ.app and symlinks ~/.local/bin/differ to the bundle binary.
# Linux: installs the release binary at ~/.local/bin/differ.
set -euo pipefail

# rustup from Homebrew is keg-only; don't edit shell rc files, prefix PATH here.
export PATH="/opt/homebrew/opt/rustup/bin:$HOME/.cargo/bin:$PATH"

cd "$(dirname "$0")/.."
BUILD=1
[[ "${1:-}" == "--no-build" ]] && BUILD=0

if ! command -v cargo >/dev/null 2>&1; then
  if [[ "$(uname)" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    brew install rustup && rustup default stable
  else
    echo "Rust is missing: install it from https://rustup.rs" >&2
    exit 1
  fi
fi

mkdir -p "$HOME/.local/bin"

if [[ "$(uname)" == "Darwin" ]]; then
  if [[ $BUILD == 1 ]]; then
    npm ci || npm install
    npx tauri build
  fi
  SRC="src-tauri/target/release/bundle/macos/Differ.app"
  DEST="$HOME/Applications/Differ.app"
  [[ -d "$SRC" ]] || { echo "missing $SRC (build first)" >&2; exit 1; }
  pkill -f "Differ.app/Contents/MacOS/differ gui" 2>/dev/null || true
  mkdir -p "$HOME/Applications"
  rm -rf "$DEST"
  cp -R "$SRC" "$DEST"
  ln -sf "$DEST/Contents/MacOS/differ" "$HOME/.local/bin/differ"
else
  if [[ $BUILD == 1 ]]; then
    npm ci || npm install
    npx tauri build --no-bundle
  fi
  SRC="src-tauri/target/release/differ"
  [[ -f "$SRC" ]] || { echo "missing $SRC (build first)" >&2; exit 1; }
  pkill -f "differ gui" 2>/dev/null || true
  install -m 755 "$SRC" "$HOME/.local/bin/differ"
fi

echo "Installed: $HOME/.local/bin/differ"
if command -v claude >/dev/null 2>&1; then
  claude mcp add --scope user differ -- "$HOME/.local/bin/differ" mcp 2>/dev/null \
    && echo "Registered the differ MCP server with Claude Code" \
    || echo "MCP server already registered (or claude mcp add failed)"
fi
