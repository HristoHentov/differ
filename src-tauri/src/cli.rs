//! Command-line interface.

use crate::git::{self, Target};
use crate::{db, lsp, mcp, serve, symbols};
use anyhow::{anyhow, bail, Context, Result};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

const USAGE: &str = "\
differ [open] [PATH] [--base R] [--head R] [--commit R] [--uncommitted]   open/retarget the window
differ files [PATH] [same flags]                    print \"base .. head (N files, time)\" then \"S +a -d path\"
differ annotations [--repo P] [--open|--all] [--json]   default: waiting on Claude
differ reply ID TEXT... [--resolve] [--as user|claude]
differ annotate FILE:LINE TEXT... [--old]
differ resolve ID
differ mcp | serve [PATH] [--port 1421] [--dist DIR] | gui --repo P [--base] [--head]";

const KNOWN: [&str; 12] = [
    "open",
    "files",
    "annotations",
    "reply",
    "annotate",
    "resolve",
    "mcp",
    "serve",
    "gui",
    "__symbols",
    "__nav",
    "help",
];

pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if launches_gui_only(&args) {
        console::release_if_owned();
    }
    match run(args) {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("differ: {e:#}");
            1
        }
    }
}

/// `differ`, `differ open ...` and `differ gui ...` only start (or retarget) the window.
fn launches_gui_only(args: &[String]) -> bool {
    match args.first().map(|s| s.as_str()) {
        None | Some("open") | Some("gui") => true,
        // `differ PATH` is `differ open PATH`.
        Some(a) => !a.starts_with('-') && !KNOWN.contains(&a),
    }
}

/// Windows: a console-subsystem program started from Explorer or the Start menu gets a console of its
/// own, which flashes up as an empty window. When that console is ours alone (no shell shares it), hide
/// and release it. In a terminal the shell shares the console, so output is unaffected.
mod console {
    #[cfg(windows)]
    pub fn release_if_owned() {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetConsoleProcessList(list: *mut u32, count: u32) -> u32;
            fn GetConsoleWindow() -> isize;
            fn FreeConsole() -> i32;
        }
        #[link(name = "user32")]
        extern "system" {
            fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        }
        const SW_HIDE: i32 = 0;
        unsafe {
            let mut pids = [0u32; 4];
            // 0 = no console (started detached, e.g. by the MCP client); 1 = only us.
            if GetConsoleProcessList(pids.as_mut_ptr(), pids.len() as u32) != 1 {
                return;
            }
            let hwnd = GetConsoleWindow();
            if hwnd != 0 {
                ShowWindow(hwnd, SW_HIDE);
            }
            FreeConsole();
        }
    }

    #[cfg(not(windows))]
    pub fn release_if_owned() {}

    /// Child processes inherit every inheritable handle, including our stdin/stdout/stderr
    /// pipes. A long-lived GUI holding the caller's stdout would keep `differ open | …` (and an
    /// MCP client reading our stdout) waiting forever. The GUI gets its own null handles anyway.
    #[cfg(windows)]
    pub fn keep_std_handles_private() {
        #[link(name = "kernel32")]
        extern "system" {
            fn GetStdHandle(which: u32) -> isize;
            fn SetHandleInformation(h: isize, mask: u32, flags: u32) -> i32;
        }
        const HANDLE_FLAG_INHERIT: u32 = 1;
        // STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE
        for which in [-10i32 as u32, -11i32 as u32, -12i32 as u32] {
            unsafe {
                let h = GetStdHandle(which);
                if h != 0 && h != -1 {
                    SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
                }
            }
        }
    }
}

#[derive(Default, Debug)]
struct Flags {
    positional: Vec<String>,
    base: Option<String>,
    head: Option<String>,
    commit: Option<String>,
    uncommitted: bool,
    repo: Option<String>,
    open: bool,
    all: bool,
    json: bool,
    resolve: bool,
    author: Option<String>,
    old: bool,
    port: Option<u16>,
    dist: Option<String>,
}

fn parse(args: &[String]) -> Result<Flags> {
    let mut f = Flags::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = |name: &str| {
            it.next()
                .cloned()
                .ok_or_else(|| anyhow!("{name} needs a value"))
        };
        match a.as_str() {
            "--base" => f.base = Some(val("--base")?),
            "--head" => f.head = Some(val("--head")?),
            "--commit" => f.commit = Some(val("--commit")?),
            "--uncommitted" => f.uncommitted = true,
            "--repo" => f.repo = Some(val("--repo")?),
            "--open" => f.open = true,
            "--all" => f.all = true,
            "--json" => f.json = true,
            "--resolve" => f.resolve = true,
            "--as" => f.author = Some(val("--as")?),
            "--old" => f.old = true,
            "--port" => f.port = Some(val("--port")?.parse().context("--port")?),
            "--dist" => f.dist = Some(val("--dist")?),
            "-h" | "--help" => {
                println!("{USAGE}");
                std::process::exit(0);
            }
            s if s.starts_with("--") => bail!("unknown flag {s}\n{USAGE}"),
            _ => f.positional.push(a.clone()),
        }
    }
    Ok(f)
}

fn abs(p: &str, cwd: &Path) -> PathBuf {
    let pb = PathBuf::from(p);
    let full = if pb.is_absolute() { pb } else { cwd.join(pb) };
    git::clean_path(full.canonicalize().unwrap_or(full))
}

/// Build a target from PATH and --base/--head/--commit/--uncommitted.
fn target_from(f: &Flags, path: Option<&str>, cwd: &Path) -> Result<Target> {
    let p = abs(path.or(f.repo.as_deref()).unwrap_or("."), cwd);
    let root = git::repo_root(&p.to_string_lossy())?;
    let (mut base, mut head) = (f.base.clone(), f.head.clone());
    if let Some(c) = &f.commit {
        base = Some(format!("{c}^"));
        head = Some(c.clone());
    }
    if f.uncommitted {
        base = Some("HEAD".into());
        head = None;
    }
    Ok(Target {
        repo: git::slash(&root),
        base,
        head,
    })
}

/// Parse the argv a (second) GUI instance was started with.
pub fn target_from_gui_args(args: &[String], cwd: &str) -> Option<Target> {
    let rest: &[String] = if args
        .first()
        .map(|a| a == "gui" || a == "open")
        .unwrap_or(false)
    {
        &args[1..]
    } else {
        args
    };
    let f = parse(rest).ok()?;
    target_from(&f, f.positional.first().map(|s| s.as_str()), Path::new(cwd)).ok()
}

fn cwd() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn gui_args(t: &Target) -> Vec<String> {
    let mut v = vec!["gui".to_string()];
    if !t.repo.is_empty() {
        v.push("--repo".into());
        v.push(t.repo.clone());
    }
    if let Some(b) = &t.base {
        v.push("--base".into());
        v.push(b.clone());
    }
    if let Some(h) = &t.head {
        v.push("--head".into());
        v.push(h.clone());
    }
    v
}

/// Launch (or retarget, via the single-instance plugin) the GUI, detached from the caller.
pub fn open_window(t: &Target) -> Result<String> {
    let exe = git::clean_path(std::env::current_exe()?.canonicalize()?);
    let args = gui_args(t);
    let exe_s = exe.to_string_lossy().to_string();

    if cfg!(target_os = "macos") {
        if let Some(idx) = exe_s.find(".app/") {
            // Owned by launchd, not by the caller's shell.
            let bundle = &exe_s[..idx + 4];
            Command::new("/usr/bin/open")
                .arg("-n")
                .arg("-a")
                .arg(bundle)
                .arg("--args")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .context("/usr/bin/open")?;
            return Ok(describe(t));
        }
    }

    let mut cmd = Command::new(&exe);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        console::keep_std_handles_private();
    }
    cmd.spawn().context("launch Differ")?;
    Ok(describe(t))
}

fn describe(t: &Target) -> String {
    if t.repo.is_empty() {
        return "Opened Differ (no repository: pick one in the window)".into();
    }
    format!(
        "Opened Differ on {} ({} .. {})",
        t.repo,
        t.base.as_deref().unwrap_or("merge-base"),
        t.head.as_deref().unwrap_or("working tree")
    )
}

fn print_threads(ts: &[db::Thread]) {
    if ts.is_empty() {
        println!("No threads.");
        return;
    }
    for t in ts {
        let state = match &t.waiting_on {
            Some(w) => format!("open, waiting on {w}"),
            None => t.status.clone(),
        };
        let side = if t.side == "old" { " (old)" } else { "" };
        println!("#{} {}:{}{} [{}]", t.id, t.file, t.line, side, state);
        if !t.anchor.is_empty() {
            println!("    > {}", t.anchor.trim());
        }
        for m in &t.messages {
            let who = if m.author == "claude" {
                "Claude"
            } else {
                "You"
            };
            for (i, l) in m.body.lines().enumerate() {
                if i == 0 {
                    println!("  {who}: {l}");
                } else {
                    println!("    {l}");
                }
            }
        }
        println!();
    }
}

fn repo_of(f: &Flags) -> Result<String> {
    let p = abs(f.repo.as_deref().unwrap_or("."), &cwd());
    Ok(git::slash(&git::repo_root(&p.to_string_lossy())?))
}

/// Current text of a line (1-based) for anchors.
pub fn line_text(repo: &str, file: &str, line: i64, old: bool) -> String {
    let text = if old {
        let t = Target {
            repo: repo.to_string(),
            base: None,
            head: None,
        };
        git::contents(&t, file, None, "M").ok().and_then(|c| c.old)
    } else {
        git::read_file(repo, file).ok()
    };
    text.and_then(|t| {
        t.split('\n')
            .nth((line - 1).max(0) as usize)
            .map(|s| s.trim_end_matches('\r').to_string())
    })
    .unwrap_or_default()
}

fn run(args: Vec<String>) -> Result<()> {
    let sub = args.first().map(|s| s.as_str()).unwrap_or("open");
    let (sub, rest) = if KNOWN.contains(&sub) && !args.is_empty() {
        (sub, &args[1..])
    } else {
        ("open", &args[..])
    };

    match sub {
        "help" => println!("{USAGE}"),
        "open" => {
            let f = parse(rest)?;
            let bare = f.positional.is_empty()
                && f.base.is_none()
                && f.head.is_none()
                && f.commit.is_none()
                && !f.uncommitted
                && f.repo.is_none();
            let t = match target_from(&f, f.positional.first().map(|s| s.as_str()), &cwd()) {
                Ok(t) => t,
                // Bare `differ` outside a repository (e.g. from the Start menu): open the window
                // on its "Open repository…" screen instead of failing.
                Err(_) if bare => Target::default(),
                Err(e) => return Err(e),
            };
            println!("{}", open_window(&t)?);
        }
        "gui" => {
            let f = parse(rest)?;
            let t = target_from(&f, f.positional.first().map(|s| s.as_str()), &cwd())
                .unwrap_or_else(|_| Target {
                    repo: f.repo.clone().unwrap_or_default(),
                    base: f.base.clone(),
                    head: f.head.clone(),
                });
            crate::run_gui(t);
        }
        "files" => {
            let f = parse(rest)?;
            let t = target_from(&f, f.positional.first().map(|s| s.as_str()), &cwd())?;
            let start = Instant::now();
            let r = git::review(&t)?;
            println!(
                "{} .. {} ({} files, {}ms)",
                r.base_label,
                r.head_label,
                r.files.len(),
                start.elapsed().as_millis()
            );
            for e in &r.files {
                match &e.old_path {
                    Some(o) => println!(
                        "{} +{} -{} {} <- {}",
                        e.status, e.additions, e.deletions, e.path, o
                    ),
                    None => println!("{} +{} -{} {}", e.status, e.additions, e.deletions, e.path),
                }
            }
        }
        "annotations" => {
            let f = parse(rest)?;
            let repo = repo_of(&f)?;
            let filter = if f.all {
                "all"
            } else if f.open {
                "open"
            } else {
                "waiting_on_claude"
            };
            let ts = db::threads(&repo, filter)?;
            if f.json {
                println!("{}", serde_json::to_string_pretty(&ts)?);
            } else {
                print_threads(&ts);
            }
        }
        "reply" => {
            let f = parse(rest)?;
            let id: i64 = f
                .positional
                .first()
                .ok_or_else(|| anyhow!("reply ID TEXT..."))?
                .parse()?;
            let body = f.positional[1..].join(" ");
            if body.trim().is_empty() {
                bail!("reply needs TEXT");
            }
            let author = f.author.clone().unwrap_or_else(|| "claude".into());
            if author != "user" && author != "claude" {
                bail!("--as must be user or claude");
            }
            let t = db::reply(&repo_of(&f)?, id, &body, &author, f.resolve)?;
            println!("Replied to #{} ({})", t.id, t.status);
        }
        "annotate" => {
            let f = parse(rest)?;
            let loc = f
                .positional
                .first()
                .ok_or_else(|| anyhow!("annotate FILE:LINE TEXT..."))?;
            let (file, line) = loc
                .rsplit_once(':')
                .ok_or_else(|| anyhow!("expected FILE:LINE"))?;
            let line: i64 = line.parse().context("line")?;
            let body = f.positional[1..].join(" ");
            if body.trim().is_empty() {
                bail!("annotate needs TEXT");
            }
            let repo = repo_of(&f)?;
            let file = file.replace('\\', "/");
            let side = if f.old { "old" } else { "new" };
            let anchor = line_text(&repo, &file, line, f.old);
            let t = db::create_thread(&repo, &file, side, line, anchor.trim(), &body, "claude")?;
            println!("Created thread #{} on {}:{}", t.id, t.file, t.line);
        }
        "resolve" => {
            let f = parse(rest)?;
            let id: i64 = f
                .positional
                .first()
                .ok_or_else(|| anyhow!("resolve ID"))?
                .parse()?;
            db::set_status(&repo_of(&f)?, id, "resolved")?;
            println!("Resolved #{id}");
        }
        "mcp" => mcp::run()?,
        "serve" => {
            let f = parse(rest)?;
            let t = target_from(&f, f.positional.first().map(|s| s.as_str()), &cwd())?;
            serve::run(t, f.port.unwrap_or(1421), f.dist.clone())?;
        }
        "__symbols" => {
            let file = rest.first().ok_or_else(|| anyhow!("__symbols FILE"))?;
            let text = std::fs::read_to_string(file)?;
            let syms = symbols::parse_symbols(file, &text)?;
            println!("{}", serde_json::to_string_pretty(&syms)?);
        }
        "__nav" => {
            if rest.len() < 5 {
                bail!("__nav REPO FILE LINE0 COL KIND[,KIND...]");
            }
            let kinds: Vec<String> = rest[4].split(',').map(String::from).collect();
            let start = Instant::now();
            let locs = lsp::nav(
                &rest[0],
                &rest[1],
                rest[2].parse()?,
                rest[3].parse()?,
                &kinds,
            )?;
            println!("{}", serde_json::to_string_pretty(&locs)?);
            eprintln!(
                "{} result(s) in {}ms",
                locs.len(),
                start.elapsed().as_millis()
            );
            lsp::kill_all();
        }
        _ => unreachable!(),
    }
    Ok(())
}
