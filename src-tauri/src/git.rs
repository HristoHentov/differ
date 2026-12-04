//! Git access: review targets, diffs, file contents, repo file listing.

use anyhow::{anyhow, Context, Result};
use git2::{Delta, DiffFindOptions, DiffOptions, ObjectType, Oid, Repository, Tree};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub repo: String,
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub head: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
    pub binary: bool,
    pub hash: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub repo_root: String,
    pub repo_name: String,
    pub branch: String,
    pub base_label: String,
    pub base_oid: String,
    pub head_label: String,
    pub files: Vec<FileEntry>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Contents {
    pub old: Option<String>,
    pub new: Option<String>,
    pub binary: bool,
}

/// Forward-slash path string (stable across platforms).
pub fn slash(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    if cfg!(windows) {
        s.replace('\\', "/")
    } else {
        s
    }
}

/// Strip the Windows verbatim prefix that `canonicalize` adds.
pub fn clean_path(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest.to_string());
        }
    }
    p
}

pub fn open_repo(path: &str) -> Result<Repository> {
    let p = if path.is_empty() { "." } else { path };
    Repository::discover(p).with_context(|| format!("not a git repository: {p}"))
}

pub fn workdir(repo: &Repository) -> Result<PathBuf> {
    repo.workdir()
        .map(|p| clean_path(p.to_path_buf()))
        .ok_or_else(|| anyhow!("bare repositories are not supported"))
}

pub fn repo_root(path: &str) -> Result<PathBuf> {
    let repo = open_repo(path)?;
    let wd = workdir(&repo)?;
    Ok(clean_path(wd.canonicalize().unwrap_or(wd)))
}

/// `<git common dir>/differ/` (shared by worktrees).
pub fn state_dir(path: &str) -> Result<PathBuf> {
    let repo = open_repo(path)?;
    let dir = clean_path(repo.commondir().to_path_buf()).join("differ");
    std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    Ok(dir)
}

fn has_commits(repo: &Repository) -> bool {
    repo.head()
        .ok()
        .and_then(|h| h.peel_to_commit().ok())
        .is_some()
}

/// Default branch name: origin/HEAD target, else the first existing well-known name, else HEAD.
pub fn default_branch(repo: &Repository) -> String {
    if let Ok(r) = repo.find_reference("refs/remotes/origin/HEAD") {
        if let Some(t) = r.symbolic_target() {
            if repo.find_reference(t).is_ok() {
                return t.trim_start_matches("refs/remotes/").to_string();
            }
        }
    }
    for name in [
        "origin/main",
        "origin/master",
        "origin/development",
        "origin/develop",
        "main",
        "master",
        "development",
        "develop",
    ] {
        if repo
            .revparse_single(name)
            .and_then(|o| o.peel_to_commit())
            .is_ok()
        {
            return name.to_string();
        }
    }
    "HEAD".to_string()
}

struct Resolved<'r> {
    base_tree: Option<Tree<'r>>,
    base_label: String,
    base_oid: String,
    head_tree: Option<Tree<'r>>, // None = working tree
    head_label: String,
}

fn resolve<'r>(repo: &'r Repository, t: &Target) -> Result<Resolved<'r>> {
    let head_commit = match &t.head {
        Some(h) => Some(
            repo.revparse_single(h)
                .and_then(|o| o.peel_to_commit())
                .with_context(|| format!("bad head ref: {h}"))?,
        ),
        None => None,
    };
    let head_tree = match &head_commit {
        Some(c) => Some(c.tree()?),
        None => None,
    };
    let head_label = t.head.clone().unwrap_or_else(|| "working tree".to_string());

    if !has_commits(repo) && t.base.is_none() {
        return Ok(Resolved {
            base_tree: None,
            base_label: "empty".into(),
            base_oid: Oid::zero().to_string(),
            head_tree,
            head_label,
        });
    }

    let (base_commit, base_label) = match &t.base {
        Some(b) => {
            let c = repo
                .revparse_single(b)
                .and_then(|o| o.peel_to_commit())
                .with_context(|| format!("bad base ref: {b}"))?;
            (c, b.clone())
        }
        None => {
            let name = default_branch(repo);
            let def = repo.revparse_single(&name)?.peel_to_commit()?;
            let tip = match &head_commit {
                Some(c) => c.id(),
                None => repo.head()?.peel_to_commit()?.id(),
            };
            let mb = repo.merge_base(tip, def.id()).unwrap_or(def.id());
            (repo.find_commit(mb)?, format!("merge-base({name})"))
        }
    };
    Ok(Resolved {
        base_oid: base_commit.id().to_string(),
        base_tree: Some(base_commit.tree()?),
        base_label,
        head_tree,
        head_label,
    })
}

fn current_branch(repo: &Repository) -> String {
    match repo.head() {
        Ok(h) if h.is_branch() => h.shorthand().unwrap_or("HEAD").to_string(),
        Ok(h) => h
            .target()
            .map(|o| o.to_string()[..7].to_string())
            .unwrap_or_else(|| "HEAD".into()),
        Err(_) => {
            // Unborn branch: read the symbolic HEAD target.
            repo.find_reference("HEAD")
                .ok()
                .and_then(|r| {
                    r.symbolic_target()
                        .map(|s| s.trim_start_matches("refs/heads/").to_string())
                })
                .unwrap_or_else(|| "HEAD".into())
        }
    }
}

pub fn review(t: &Target) -> Result<Review> {
    let repo = open_repo(&t.repo)?;
    let wd = workdir(&repo)?;
    let r = resolve(&repo, t)?;

    let mut opts = DiffOptions::new();
    opts.include_untracked(true)
        .recurse_untracked_dirs(true)
        .show_untracked_content(true)
        .ignore_submodules(true)
        .context_lines(0);

    let mut diff = match &r.head_tree {
        // NOT diff_tree_to_workdir_with_index: with an empty/partial index it reports everything as deleted.
        None => repo.diff_tree_to_workdir(r.base_tree.as_ref(), Some(&mut opts))?,
        Some(ht) => repo.diff_tree_to_tree(r.base_tree.as_ref(), Some(ht), Some(&mut opts))?,
    };
    let mut find = DiffFindOptions::new();
    find.renames(true).for_untracked(true);
    diff.find_similar(Some(&mut find))?;

    let mut files = Vec::new();
    for (i, delta) in diff.deltas().enumerate() {
        let status = match delta.status() {
            Delta::Added | Delta::Untracked => "A",
            Delta::Deleted => "D",
            Delta::Renamed => "R",
            Delta::Modified | Delta::Typechange | Delta::Copied | Delta::Conflicted => "M",
            _ => continue,
        };
        let new_path = delta.new_file().path().map(slash);
        let old_path = delta.old_file().path().map(slash);
        let path = if status == "D" {
            old_path.clone()
        } else {
            new_path.clone()
        }
        .unwrap_or_default();

        let mut binary = delta.flags().is_binary();
        let (mut adds, mut dels) = (0, 0);
        match git2::Patch::from_diff(&diff, i) {
            Ok(Some(p)) => {
                if let Ok((_, a, d)) = p.line_stats() {
                    adds = a;
                    dels = d;
                }
                if p.delta().flags().is_binary() {
                    binary = true;
                }
            }
            _ => binary = true,
        }
        if binary {
            adds = 0;
            dels = 0;
        }

        let side = if status == "D" {
            delta.old_file()
        } else {
            delta.new_file()
        };
        let mut oid = side.id();
        if oid.is_zero() && status != "D" {
            let full = wd.join(&path);
            if let Ok(h) = Oid::hash_file(ObjectType::Blob, &full) {
                oid = h;
            }
        }
        files.push(FileEntry {
            path,
            old_path: if status == "R" { old_path } else { None },
            status: status.to_string(),
            additions: adds,
            deletions: dels,
            binary,
            hash: oid.to_string(),
        });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));

    let root = clean_path(wd.canonicalize().unwrap_or(wd.clone()));
    Ok(Review {
        repo_name: root
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
        repo_root: slash(&root),
        branch: current_branch(&repo),
        base_label: r.base_label,
        base_oid: r.base_oid,
        head_label: r.head_label,
        files,
    })
}

fn blob_at(repo: &Repository, tree: Option<&Tree>, path: &str) -> Option<Vec<u8>> {
    let tree = tree?;
    let entry = tree.get_path(Path::new(path)).ok()?;
    let obj = entry.to_object(repo).ok()?;
    obj.as_blob().map(|b| b.content().to_vec())
}

fn is_binary(b: &[u8]) -> bool {
    b[..b.len().min(8000)].contains(&0)
}

pub fn contents(t: &Target, path: &str, old_path: Option<&str>, status: &str) -> Result<Contents> {
    let repo = open_repo(&t.repo)?;
    let wd = workdir(&repo)?;
    let r = resolve(&repo, t)?;
    let old = if status == "A" {
        None
    } else {
        blob_at(&repo, r.base_tree.as_ref(), old_path.unwrap_or(path))
    };
    let new = if status == "D" {
        None
    } else {
        match &r.head_tree {
            Some(ht) => blob_at(&repo, Some(ht), path),
            None => std::fs::read(wd.join(path)).ok(),
        }
    };
    let binary = old.as_deref().map(is_binary).unwrap_or(false)
        || new.as_deref().map(is_binary).unwrap_or(false);
    if binary {
        return Ok(Contents {
            old: None,
            new: None,
            binary: true,
        });
    }
    let s = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
    Ok(Contents {
        old: old.map(s),
        new: new.map(s),
        binary: false,
    })
}

/// Every file in the workdir (respecting ignore files), repo-relative, sorted. Cap 200 000.
pub fn repo_files(repo_path: &str) -> Result<Vec<String>> {
    let root = repo_root(repo_path)?;
    let mut out = Vec::new();
    let walker = ignore::WalkBuilder::new(&root)
        .hidden(false)
        .filter_entry(|e| e.file_name() != ".git")
        .build();
    for ent in walker.flatten() {
        if ent.file_type().map(|t| t.is_file()).unwrap_or(false) {
            if let Ok(rel) = ent.path().strip_prefix(&root) {
                out.push(slash(rel));
                if out.len() >= 200_000 {
                    break;
                }
            }
        }
    }
    out.sort();
    Ok(out)
}

/// Read a file from the workdir (relative path) or an absolute path.
pub fn read_file(repo_path: &str, path: &str) -> Result<String> {
    let p = Path::new(path);
    let full = if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_root(repo_path)?.join(p)
    };
    let b = std::fs::read(&full).with_context(|| format!("read {}", full.display()))?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

/// Hash of a workdir file as a blob oid (used for read marks of files outside the diff).
#[allow(dead_code)]
pub fn hash_workdir_file(repo_path: &str, path: &str) -> Option<String> {
    let full = repo_root(repo_path).ok()?.join(path);
    Oid::hash_file(ObjectType::Blob, full)
        .ok()
        .map(|o| o.to_string())
}
