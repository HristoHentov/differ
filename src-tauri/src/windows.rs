//! One window per review target. A request for a target that a window already shows
//! (same repository or worktree, same base and head as given) reuses that window.

use crate::git::{self, Target};
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

struct Registry {
    targets: HashMap<String, Target>,
    next: u32,
}

fn reg() -> &'static Mutex<Registry> {
    static R: OnceLock<Mutex<Registry>> = OnceLock::new();
    R.get_or_init(|| {
        Mutex::new(Registry {
            targets: HashMap::new(),
            next: 1,
        })
    })
}

fn opt(s: &Option<String>) -> Option<String> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from)
}

/// The target with its repository resolved to the worktree root (when it is a repository).
pub fn normalize(t: &Target) -> Target {
    let repo = if t.repo.is_empty() {
        String::new()
    } else {
        git::repo_root(&t.repo)
            .map(|p| git::slash(&p))
            .unwrap_or_else(|_| t.repo.clone())
    };
    Target {
        repo,
        base: opt(&t.base),
        head: opt(&t.head),
    }
}

/// Identity of a target: the inputs as given, not what they resolve to, so iterating
/// on a branch keeps landing in the same window.
fn key(t: &Target) -> String {
    let mut repo = t.repo.trim_end_matches('/').to_string();
    if cfg!(windows) || cfg!(target_os = "macos") {
        repo = repo.to_lowercase();
    }
    format!(
        "{repo}\n{}\n{}",
        opt(&t.base).unwrap_or_default(),
        opt(&t.head).unwrap_or_default()
    )
}

pub fn set(label: &str, t: Target) {
    reg().lock().targets.insert(label.to_string(), t);
}

pub fn get(label: &str) -> Target {
    reg().lock().targets.get(label).cloned().unwrap_or_default()
}

pub fn forget(label: &str) {
    reg().lock().targets.remove(label);
}

/// Another window already showing `t`.
fn find(t: &Target, except: Option<&str>) -> Option<String> {
    let k = key(t);
    reg()
        .lock()
        .targets
        .iter()
        .find(|(l, other)| Some(l.as_str()) != except && key(other) == k)
        .map(|(l, _)| l.clone())
}

fn focus(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Open `t`: bring forward the window that shows it (and refresh it), or open a new one.
pub fn open(app: &AppHandle, t: Target) {
    let t = normalize(&t);
    if let Some(label) = find(&t, None) {
        // An empty window just comes forward; a review window refreshes.
        if !t.repo.is_empty() {
            let _ = app.emit_to(label.as_str(), "open-target", t);
        }
        focus(app, &label);
        return;
    }
    let label = {
        let mut r = reg().lock();
        let l = format!("review-{}", r.next);
        r.next += 1;
        r.targets.insert(l.clone(), t);
        l
    };
    if let Err(e) = build(app, &label) {
        forget(&label);
        eprintln!("differ: could not open a window: {e}");
    }
}

fn build(app: &AppHandle, label: &str) -> tauri::Result<()> {
    let b = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title("Differ")
        .inner_size(1600.0, 1000.0)
        .min_inner_size(800.0, 500.0);
    #[cfg(target_os = "macos")]
    let b = b
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let w = b.build()?;
    let _ = w.set_focus();
    Ok(())
}

/// A window switching itself to `t`. If another window already shows it, that window is
/// brought forward instead and this returns true; otherwise this window now owns `t`.
pub fn claim(app: &AppHandle, label: &str, t: &Target) -> bool {
    let t = normalize(t);
    if !t.repo.is_empty() {
        if let Some(other) = find(&t, Some(label)) {
            let _ = app.emit_to(other.as_str(), "open-target", t);
            focus(app, &other);
            return true;
        }
    }
    set(label, t);
    false
}
