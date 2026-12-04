//! Recently opened repositories, in `<config dir>/dev.differ.app/recent.json`
//! (the same folder Tauri's `app_config_dir` resolves to, but usable from `differ serve` too).

use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const MAX: usize = 12;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub path: String,
    pub name: String,
    pub opened_at: i64,
}

fn file() -> Option<PathBuf> {
    Some(dirs::config_dir()?.join("dev.differ.app").join("recent.json"))
}

fn load() -> Vec<Recent> {
    file()
        .and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Most recent first; entries whose folder no longer exists are left out.
pub fn list() -> Vec<Recent> {
    load()
        .into_iter()
        .filter(|r| std::path::Path::new(&r.path).is_dir())
        .collect()
}

/// Move `repo` (any path inside a repository) to the top of the list.
pub fn remember(repo: &str) -> Result<Vec<Recent>> {
    let root = crate::git::slash(&crate::git::repo_root(repo)?);
    let name = root.rsplit('/').next().unwrap_or(&root).to_string();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let same = |a: &str| {
        if cfg!(windows) {
            a.eq_ignore_ascii_case(&root)
        } else {
            a == root
        }
    };
    let mut v: Vec<Recent> = load().into_iter().filter(|r| !same(&r.path)).collect();
    v.insert(0, Recent { path: root, name, opened_at: now });
    v.truncate(MAX);
    if let Some(f) = file() {
        if let Some(dir) = f.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::write(f, serde_json::to_string_pretty(&v)?)?;
    }
    Ok(v)
}
