//! Minimal LSP client: definition / references / implementation.

use anyhow::{anyhow, bail, Context, Result};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};

// ---------- config ----------

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerCfg {
    pub id: String,
    pub extensions: Vec<String>,
    pub command: Vec<String>,
    #[serde(default)]
    pub root_markers: Vec<String>,
    #[serde(default)]
    pub language_ids: HashMap<String, String>,
}

#[derive(Deserialize, Default)]
struct ConfigFile {
    #[serde(default)]
    servers: Vec<ServerCfg>,
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

fn defaults() -> Vec<ServerCfg> {
    let ts_ids: HashMap<String, String> = [
        ("ts", "typescript"),
        ("mts", "typescript"),
        ("cts", "typescript"),
        ("tsx", "typescriptreact"),
        ("js", "javascript"),
        ("mjs", "javascript"),
        ("cjs", "javascript"),
        ("jsx", "javascriptreact"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    vec![
        ServerCfg {
            id: "csharp".into(),
            extensions: s(&["cs"]),
            command: s(&["csharp-ls"]),
            root_markers: s(&["*.sln", "*.slnx"]),
            language_ids: [("cs".to_string(), "csharp".to_string())]
                .into_iter()
                .collect(),
        },
        ServerCfg {
            id: "typescript".into(),
            extensions: s(&["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"]),
            command: s(&["typescript-language-server", "--stdio"]),
            root_markers: s(&["tsconfig.json", "jsconfig.json", "package.json"]),
            language_ids: ts_ids,
        },
    ]
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// `~/.config/differ/languages.json`; user entries replace defaults with the same id.
pub fn config() -> Vec<ServerCfg> {
    let mut out = defaults();
    let p = home().join(".config").join("differ").join("languages.json");
    if let Ok(text) = std::fs::read_to_string(&p) {
        if let Ok(cfg) = serde_json::from_str::<ConfigFile>(&text) {
            for u in cfg.servers {
                out.retain(|d| d.id != u.id);
                out.push(u);
            }
        }
    }
    out
}

fn ext_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

/// Lower-case extensions that have a configured server (defaults + languages.json).
pub fn extensions() -> Vec<String> {
    let mut v: Vec<String> = config()
        .into_iter()
        .flat_map(|c| c.extensions)
        .map(|e| e.trim_start_matches('.').to_ascii_lowercase())
        .collect();
    v.sort();
    v.dedup();
    v
}

pub fn server_for(path: &Path) -> Option<ServerCfg> {
    let ext = ext_of(path);
    config()
        .into_iter()
        .find(|c| c.extensions.iter().any(|e| e.eq_ignore_ascii_case(&ext)))
}

fn dir_has_marker(dir: &Path, marker: &str) -> Option<PathBuf> {
    if let Some(suffix) = marker.strip_prefix('*') {
        let rd = std::fs::read_dir(dir).ok()?;
        let mut hits: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.to_string_lossy().ends_with(suffix))
            .collect();
        hits.sort();
        hits.into_iter().next()
    } else {
        let p = dir.join(marker);
        p.exists().then_some(p)
    }
}

/// Nearest ancestor of `file` (bounded by repo root) containing a marker, else repo root.
fn find_root(repo_root: &Path, file: &Path, markers: &[String]) -> PathBuf {
    let mut dir = file.parent();
    while let Some(d) = dir {
        if markers.iter().any(|m| dir_has_marker(d, m).is_some()) {
            return d.to_path_buf();
        }
        if d == repo_root || !d.starts_with(repo_root) {
            break;
        }
        dir = d.parent();
    }
    repo_root.to_path_buf()
}

// ---------- command resolution ----------

fn extra_dirs() -> Vec<PathBuf> {
    let h = home();
    let mut v = vec![
        h.join(".dotnet").join("tools"),
        h.join(".local").join("bin"),
        h.join(".npm-global").join("bin"),
        h.join(".volta").join("bin"),
        h.join(".bun").join("bin"),
    ];
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            v.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            v.push(PathBuf::from(pf).join("nodejs"));
        }
        v.push(h.join("scoop").join("shims"));
        v.push(h.join(".npm-global"));
    } else {
        v.push(PathBuf::from("/opt/homebrew/bin"));
        v.push(PathBuf::from("/usr/local/bin"));
        if let Ok(rd) = std::fs::read_dir(h.join(".nvm").join("versions").join("node")) {
            let mut nvm: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
            nvm.sort();
            nvm.reverse();
            v.extend(nvm);
        }
    }
    v
}

fn exe_candidates(name: &str) -> Vec<String> {
    if cfg!(windows) && Path::new(name).extension().is_none() {
        let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
        let mut v: Vec<String> = vec![".exe".into(), ".cmd".into(), ".bat".into()];
        for e in pathext.split(';').filter(|e| !e.is_empty()) {
            let e = e.to_ascii_lowercase();
            if !v.contains(&e) {
                v.push(e);
            }
        }
        v.into_iter().map(|e| format!("{name}{e}")).collect()
    } else {
        vec![name.to_string()]
    }
}

pub fn resolve_command(name: &str) -> Option<PathBuf> {
    let p = Path::new(name);
    if p.is_absolute() {
        return p.exists().then(|| p.to_path_buf());
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    dirs.extend(extra_dirs());
    for d in dirs {
        for c in exe_candidates(name) {
            let f = d.join(&c);
            if f.is_file() {
                return Some(f);
            }
        }
    }
    None
}

/// Child PATH: the server executable's own folder first, then inherited PATH, then well-known dirs.
fn child_path(exe: &Path) -> std::ffi::OsString {
    let mut v: Vec<PathBuf> = Vec::new();
    if let Some(d) = exe.parent() {
        v.push(d.to_path_buf());
    }
    if let Some(p) = std::env::var_os("PATH") {
        v.extend(std::env::split_paths(&p));
    }
    let h = home();
    v.push(h.join(".dotnet").join("tools"));
    v.push(h.join(".dotnet"));
    if cfg!(windows) {
        if let Some(pf) = std::env::var_os("ProgramFiles") {
            v.push(PathBuf::from(pf).join("nodejs"));
        }
    } else {
        v.push(PathBuf::from("/opt/homebrew/bin"));
        v.push(PathBuf::from("/usr/local/bin"));
    }
    std::env::join_paths(v).unwrap_or_default()
}

// ---------- URIs ----------

pub fn path_to_uri(p: &Path) -> String {
    let s = crate::git::slash(p);
    let mut out = String::from("file://");
    if !s.starts_with('/') {
        out.push('/');
    }
    for b in s.bytes() {
        let c = b as char;
        if c.is_ascii_alphanumeric() || "-._~/:".contains(c) {
            out.push(c);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn uri_to_path(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let bytes = rest.as_bytes();
    let mut dec = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("zz");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                dec.push(v);
                i += 3;
                continue;
            }
        }
        dec.push(bytes[i]);
        i += 1;
    }
    let mut s = String::from_utf8_lossy(&dec).into_owned();
    if cfg!(windows) {
        // "/C:/x" -> "C:/x"
        let b = s.as_bytes();
        if b.len() >= 3 && b[0] == b'/' && b[2] == b':' {
            s.remove(0);
        }
        s = s.replace('/', "\\");
    }
    Some(PathBuf::from(s))
}

fn rel_to(root: &Path, p: &Path) -> Option<String> {
    if cfg!(windows) {
        let r = crate::git::slash(root).to_lowercase();
        let ps = crate::git::slash(p);
        let pl = ps.to_lowercase();
        let r = r.trim_end_matches('/').to_string() + "/";
        if pl.starts_with(&r) {
            return Some(ps[r.len()..].to_string());
        }
        None
    } else {
        p.strip_prefix(root).ok().map(crate::git::slash)
    }
}

// ---------- server ----------

type Pending = Arc<Mutex<HashMap<i64, Sender<Value>>>>;

pub struct Server {
    child: Mutex<Child>,
    stdin: Mutex<ChildStdin>,
    pending: Pending,
    next_id: AtomicI64,
    started: Instant,
    alive: Arc<AtomicBool>,
    opened: Mutex<HashMap<PathBuf, (SystemTime, i64)>>,
    language_ids: HashMap<String, String>,
}

fn write_msg(w: &mut impl Write, v: &Value) -> Result<()> {
    let body = serde_json::to_vec(v)?;
    write!(w, "Content-Length: {}\r\n\r\n", body.len())?;
    w.write_all(&body)?;
    w.flush()?;
    Ok(())
}

fn read_msg(r: &mut impl BufRead) -> Result<Option<Value>> {
    let mut len: Option<usize> = None;
    loop {
        let mut line = String::new();
        if r.read_line(&mut line)? == 0 {
            return Ok(None);
        }
        let t = line.trim_end();
        if t.is_empty() {
            if len.is_some() {
                break;
            }
            continue;
        }
        if let Some((k, v)) = t.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().ok();
            }
        }
    }
    let mut buf = vec![0u8; len.unwrap_or(0)];
    r.read_exact(&mut buf)?;
    Ok(Some(serde_json::from_slice(&buf).unwrap_or(Value::Null)))
}

impl Server {
    fn start(cfg: &ServerCfg, root: &Path) -> Result<Arc<Server>> {
        let name = cfg
            .command
            .first()
            .ok_or_else(|| anyhow!("empty command for {}", cfg.id))?;
        let exe = resolve_command(name)
            .ok_or_else(|| anyhow!("language server `{name}` not found on PATH"))?;
        let mut args: Vec<String> = cfg.command[1..].to_vec();
        if cfg.id == "csharp" && !args.iter().any(|a| a == "--solution" || a == "-s") {
            let sln = dir_has_marker(root, "*.sln").or_else(|| dir_has_marker(root, "*.slnx"));
            if let Some(sln) = sln {
                args.push("--solution".into());
                args.push(sln.to_string_lossy().to_string());
            }
        }
        let mut cmd = Command::new(&exe);
        cmd.args(&args)
            .current_dir(root)
            .env("PATH", child_path(&exe))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let dotnet = home().join(".dotnet");
        if std::env::var_os("DOTNET_ROOT").is_none()
            && (dotnet.join("dotnet").exists() || dotnet.join("dotnet.exe").exists())
        {
            cmd.env("DOTNET_ROOT", &dotnet);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .with_context(|| format!("spawn {}", exe.display()))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| anyhow!("no stdout"))?;

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let server = Arc::new(Server {
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            pending: pending.clone(),
            next_id: AtomicI64::new(1),
            started: Instant::now(),
            alive: alive.clone(),
            opened: Mutex::new(HashMap::new()),
            language_ids: cfg.language_ids.clone(),
        });

        // Reader thread: route responses by id; answer server->client requests.
        let weak = Arc::downgrade(&server);
        std::thread::spawn(move || {
            let mut r = BufReader::new(stdout);
            while let Ok(Some(msg)) = read_msg(&mut r) {
                let has_method = msg.get("method").is_some();
                match (msg.get("id").cloned(), has_method) {
                    (Some(id), false) => {
                        if let Some(id) = id.as_i64() {
                            if let Some(tx) = pending.lock().remove(&id) {
                                let _ = tx.send(msg);
                            }
                        }
                    }
                    (Some(id), true) => {
                        let method = msg["method"].as_str().unwrap_or("");
                        let result = if method == "workspace/configuration" {
                            let n = msg["params"]["items"]
                                .as_array()
                                .map(|a| a.len())
                                .unwrap_or(0);
                            Value::Array(vec![Value::Null; n])
                        } else {
                            Value::Null
                        };
                        if let Some(sv) = weak.upgrade() {
                            let _ = write_msg(
                                &mut *sv.stdin.lock(),
                                &json!({"jsonrpc":"2.0","id":id,"result":result}),
                            );
                        }
                    }
                    _ => {}
                }
            }
            alive.store(false, Ordering::SeqCst);
            pending.lock().clear();
        });

        let uri = path_to_uri(root);
        let name = root
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
        server.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": uri,
                "rootPath": root.to_string_lossy(),
                "workspaceFolders": [{"uri": uri, "name": name}],
                "capabilities": {
                    "textDocument": {
                        "synchronization": {"dynamicRegistration": false},
                        "definition": {"linkSupport": true},
                        "implementation": {"linkSupport": true},
                        "references": {}
                    },
                    "workspace": {"configuration": true, "workspaceFolders": true}
                }
            }),
            Duration::from_secs(90),
        )?;
        server.notify("initialized", json!({}))?;
        Ok(server)
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && matches!(self.child.lock().try_wait(), Ok(None))
    }

    fn notify(&self, method: &str, params: Value) -> Result<()> {
        write_msg(
            &mut *self.stdin.lock(),
            &json!({"jsonrpc":"2.0","method":method,"params":params}),
        )
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = channel();
        self.pending.lock().insert(id, tx);
        if let Err(e) = write_msg(
            &mut *self.stdin.lock(),
            &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
        ) {
            self.pending.lock().remove(&id);
            return Err(e);
        }
        let resp = rx.recv_timeout(timeout).map_err(|_| {
            self.pending.lock().remove(&id);
            anyhow!("language server timed out on {method}")
        })?;
        if let Some(err) = resp.get("error").filter(|e| !e.is_null()) {
            bail!("{method}: {}", err["message"].as_str().unwrap_or("error"));
        }
        Ok(resp.get("result").cloned().unwrap_or(Value::Null))
    }

    /// didOpen (version 1) or didChange (full text) when the mtime changed.
    fn sync(&self, file: &Path) -> Result<()> {
        let mtime = std::fs::metadata(file)?.modified()?;
        let mut opened = self.opened.lock();
        let uri = path_to_uri(file);
        match opened.get(file).copied() {
            Some((t, _)) if t == mtime => Ok(()),
            Some((_, v)) => {
                let text = String::from_utf8_lossy(&std::fs::read(file)?).into_owned();
                opened.insert(file.to_path_buf(), (mtime, v + 1));
                self.notify(
                    "textDocument/didChange",
                    json!({"textDocument":{"uri":uri,"version":v+1},"contentChanges":[{"text":text}]}),
                )
            }
            None => {
                let text = String::from_utf8_lossy(&std::fs::read(file)?).into_owned();
                let ext = ext_of(file);
                let lang = self.language_ids.get(&ext).cloned().unwrap_or(ext);
                opened.insert(file.to_path_buf(), (mtime, 1));
                self.notify(
                    "textDocument/didOpen",
                    json!({"textDocument":{"uri":uri,"languageId":lang,"version":1,"text":text}}),
                )
            }
        }
    }

    fn kill(&self) {
        let _ = self.child.lock().kill();
    }
}

type Key = (PathBuf, String);

fn servers() -> &'static Mutex<HashMap<Key, Arc<Server>>> {
    static S: OnceLock<Mutex<HashMap<Key, Arc<Server>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn key_locks() -> &'static Mutex<HashMap<Key, Arc<Mutex<()>>>> {
    static L: OnceLock<Mutex<HashMap<Key, Arc<Mutex<()>>>>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(HashMap::new()))
}

/// One server per (root, id); start serialized by a per-key lock; restarted if dead.
fn get_server(repo_root: &Path, file: &Path) -> Result<Arc<Server>> {
    let cfg = server_for(file)
        .ok_or_else(|| anyhow!("no language server configured for {}", file.display()))?;
    let root = find_root(repo_root, file, &cfg.root_markers);
    let key: Key = (root.clone(), cfg.id.clone());
    let lock = key_locks().lock().entry(key.clone()).or_default().clone();
    let _g = lock.lock();
    if let Some(s) = servers().lock().get(&key).cloned() {
        if s.is_alive() {
            return Ok(s);
        }
        s.kill();
    }
    let s = Server::start(&cfg, &root)?;
    servers().lock().insert(key, s.clone());
    Ok(s)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct Loc {
    pub path: String,
    pub in_repo: bool,
    pub line: u64,
    pub col: u64,
    pub preview: String,
}

fn preview_line(p: &Path, line: u64) -> String {
    std::fs::read(p)
        .ok()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .and_then(|t| {
            t.split('\n')
                .nth(line as usize)
                .map(|l| l.trim().chars().take(200).collect())
        })
        .unwrap_or_default()
}

fn normalize(repo_root: &Path, v: &Value) -> Vec<Loc> {
    let items: Vec<Value> = match v {
        Value::Array(a) => a.clone(),
        Value::Null => vec![],
        o => vec![o.clone()],
    };
    let mut out = Vec::new();
    for it in items {
        let (uri, range) = if let Some(u) = it.get("targetUri") {
            (
                u.as_str(),
                it.get("targetSelectionRange")
                    .or_else(|| it.get("targetRange")),
            )
        } else {
            (it.get("uri").and_then(|u| u.as_str()), it.get("range"))
        };
        let (Some(uri), Some(range)) = (uri, range) else {
            continue;
        };
        let Some(p) = uri_to_path(uri) else { continue };
        let line = range["start"]["line"].as_u64().unwrap_or(0);
        let col = range["start"]["character"].as_u64().unwrap_or(0);
        let rel = rel_to(repo_root, &p);
        out.push(Loc {
            in_repo: rel.is_some(),
            path: rel.unwrap_or_else(|| crate::git::slash(&p)),
            line,
            col,
            preview: preview_line(&p, line),
        });
    }
    out
}

/// kind ∈ definition | references | implementation
pub fn nav(
    repo: &str,
    path: &str,
    line0: u64,
    col_utf16: u64,
    kinds: &[String],
) -> Result<Vec<Loc>> {
    let root = crate::git::repo_root(repo)?;
    let file = root.join(path);
    let server = get_server(&root, &file)?;
    let mut all = Vec::new();
    for kind in kinds {
        let method = match kind.as_str() {
            "definition" => "textDocument/definition",
            "references" => "textDocument/references",
            "implementation" => "textDocument/implementation",
            k => bail!("unknown nav kind {k}"),
        };
        let mut params = json!({
            "textDocument": {"uri": path_to_uri(&file)},
            "position": {"line": line0, "character": col_utf16}
        });
        if kind == "references" {
            params["context"] = json!({"includeDeclaration": false});
        }
        let mut attempt = 0;
        loop {
            server.sync(&file)?;
            let age = server.started.elapsed();
            let timeout = if age < Duration::from_secs(120) {
                90
            } else {
                30
            };
            let res = server.request(method, params.clone(), Duration::from_secs(timeout))?;
            let locs = normalize(&root, &res);
            // csharp-ls answers empty while it is still loading the solution.
            if locs.is_empty() && server.started.elapsed() < Duration::from_secs(90) && attempt < 4
            {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(1500));
                continue;
            }
            all.extend(locs);
            break;
        }
    }
    all.sort();
    all.dedup();
    Ok(all)
}

/// Start the server for this file in a background thread.
pub fn warm(repo: &str, path: &str) {
    let repo = repo.to_string();
    let path = path.to_string();
    std::thread::spawn(move || {
        if let Ok(root) = crate::git::repo_root(&repo) {
            let file = root.join(&path);
            if let Ok(s) = get_server(&root, &file) {
                let _ = s.sync(&file);
            }
        }
    });
}

pub fn kill_all() {
    for (_, s) in servers().lock().drain() {
        s.kill();
    }
}
