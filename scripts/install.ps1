# Build and install Differ (Windows).
#   powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [-NoBuild]
# Installs %USERPROFILE%\.local\bin\differ.exe (CLI + GUI in one binary).
# Prerequisites: Rust (https://rustup.rs, MSVC toolchain), Node.js, WebView2 (preinstalled on Windows 11).
param([switch]$NoBuild)
$ErrorActionPreference = "Stop"

Set-Location (Join-Path $PSScriptRoot "..")
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id Rustlang.Rustup -e --accept-source-agreements --accept-package-agreements
    $env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"
    rustup default stable
  } else {
    throw "Rust is missing: install it from https://rustup.rs"
  }
}

if (-not $NoBuild) {
  npm ci
  if ($LASTEXITCODE -ne 0) { npm install; if ($LASTEXITCODE -ne 0) { throw "npm install failed" } }
  npx tauri build --no-bundle
  if ($LASTEXITCODE -ne 0) { throw "tauri build failed" }
}

$src = "src-tauri\target\release\differ.exe"
if (-not (Test-Path $src)) { throw "missing $src (build first)" }

Get-Process differ -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 300

$bin = Join-Path $env:USERPROFILE ".local\bin"
New-Item -ItemType Directory -Force -Path $bin | Out-Null
Copy-Item $src (Join-Path $bin "differ.exe") -Force
Write-Host "Installed: $bin\differ.exe"

# Start menu shortcut. It starts in the home folder (not a repo), so Differ opens on its
# "Open repository" screen. Minimized, so the console Windows creates for a console program
# never shows before Differ hides it.
$lnk = Join-Path ([Environment]::GetFolderPath("Programs")) "Differ.lnk"
$shell = New-Object -ComObject WScript.Shell
$sc = $shell.CreateShortcut($lnk)
$sc.TargetPath = Join-Path $bin "differ.exe"
$sc.WorkingDirectory = $env:USERPROFILE
$sc.IconLocation = "$(Join-Path $bin 'differ.exe'),0"
$sc.Description = "Differ: review local changes"
$sc.WindowStyle = 7
$sc.Save()
Write-Host "Start menu shortcut: $lnk"

$userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
if (-not ($userPath -split ";" | Where-Object { $_ -eq $bin })) {
  Write-Host "Tip: add $bin to your PATH to run 'differ' from any terminal."
}

if (Get-Command claude -ErrorAction SilentlyContinue) {
  claude mcp add --scope user differ -- "$bin\differ.exe" mcp
  if ($LASTEXITCODE -eq 0) { Write-Host "Registered the differ MCP server with Claude Code" }
}
