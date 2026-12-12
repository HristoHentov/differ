//! Differ core + Tauri app.

pub mod cli;
pub mod db;
pub mod git;
pub mod lsp;
pub mod mcp;
pub mod recent;
pub mod search;
pub mod serve;
pub mod symbols;
pub mod windows;

use anyhow::{anyhow, Result};
use git::Target;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::sync::OnceLock;

// ---------- launch target ----------

fn launch_cell() -> &'static Mutex<Target> {
    static T: OnceLock<Mutex<Target>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(Target::default()))
}

pub fn set_launch_target(t: Target) {
    *launch_cell().lock() = t;
}

// ---------- shared command dispatcher (Tauri + HTTP serve) ----------

fn s<'a>(a: &'a Value, k: &str) -> Result<&'a str> {
    a.get(k)
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("missing string argument `{k}`"))
}
fn os(a: &Value, k: &str) -> Option<String> {
    a.get(k).and_then(|v| v.as_str()).map(|s| s.to_string())
}
fn i(a: &Value, k: &str) -> Result<i64> {
    a.get(k)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| anyhow!("missing integer argument `{k}`"))
}
fn b(a: &Value, k: &str) -> bool {
    a.get(k).and_then(|v| v.as_bool()).unwrap_or(false)
}
fn target(a: &Value) -> Result<Target> {
    Ok(serde_json::from_value(
        a.get("target")
            .cloned()
            .ok_or_else(|| anyhow!("missing `target`"))?,
    )?)
}

pub fn dispatch(cmd: &str, a: Value) -> Result<Value> {
    Ok(match cmd {
        "launch_target" => serde_json::to_value(launch_cell().lock().clone())?,
        // `differ serve` has one page and no windows to share targets with.
        "claim_target" => json!(false),
        "new_window" => Value::Null,
        "review" => serde_json::to_value(git::review(&target(&a)?)?)?,
        "file_contents" => serde_json::to_value(git::contents(
            &target(&a)?,
            s(&a, "path")?,
            os(&a, "oldPath").as_deref(),
            os(&a, "status").as_deref().unwrap_or("M"),
        )?)?,
        "repo_files" => serde_json::to_value(git::repo_files(s(&a, "repo")?)?)?,
        "read_file" => Value::String(git::read_file(s(&a, "repo")?, s(&a, "path")?)?),
        "search" => {
            let paths: Option<Vec<String>> = match a.get("paths") {
                Some(Value::Array(v)) => Some(
                    v.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect(),
                ),
                _ => None,
            };
            serde_json::to_value(search::search(
                s(&a, "repo")?,
                s(&a, "query")?,
                b(&a, "regex"),
                b(&a, "case"),
                b(&a, "word"),
                paths,
            )?)?
        }
        "symbols" => serde_json::to_value(symbols::symbols(
            s(&a, "repo")?,
            s(&a, "path")?,
            os(&a, "text"),
        )?)?,
        "workspace_symbols" => serde_json::to_value(symbols::workspace_symbols(
            s(&a, "repo")?,
            os(&a, "query").as_deref().unwrap_or(""),
        )?)?,
        "definitions_by_name" => serde_json::to_value(symbols::definitions_by_name(
            s(&a, "repo")?,
            s(&a, "name")?,
        )?)?,
        "lsp_nav" => {
            let kinds: Vec<String> = match a.get("kind") {
                Some(Value::Array(v)) => v
                    .iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect(),
                Some(Value::String(k)) => k.split(',').map(String::from).collect(),
                _ => vec!["definition".into()],
            };
            serde_json::to_value(lsp::nav(
                s(&a, "repo")?,
                s(&a, "path")?,
                i(&a, "line")? as u64,
                i(&a, "col")? as u64,
                &kinds,
            )?)?
        }
        "lsp_extensions" => serde_json::to_value(lsp::extensions())?,
        "recent_repos" => serde_json::to_value(recent::list())?,
        "remember_repo" => serde_json::to_value(recent::remember(s(&a, "repo")?)?)?,
        "lsp_warm" => {
            lsp::warm(s(&a, "repo")?, s(&a, "path")?);
            Value::Null
        }
        "threads" => serde_json::to_value(db::threads(
            s(&a, "repo")?,
            os(&a, "filter").as_deref().unwrap_or("all"),
        )?)?,
        "create_thread" => serde_json::to_value(db::create_thread(
            s(&a, "repo")?,
            s(&a, "file")?,
            os(&a, "side").as_deref().unwrap_or("new"),
            i(&a, "line")?,
            os(&a, "anchor").as_deref().unwrap_or(""),
            s(&a, "body")?,
            "user",
        )?)?,
        "reply" => serde_json::to_value(db::reply(
            s(&a, "repo")?,
            i(&a, "threadId")?,
            s(&a, "body")?,
            "user",
            b(&a, "resolve"),
        )?)?,
        "set_thread_status" => serde_json::to_value(db::set_status(
            s(&a, "repo")?,
            i(&a, "threadId")?,
            s(&a, "status")?,
        )?)?,
        "delete_message" => {
            db::delete_message(s(&a, "repo")?, i(&a, "id")?)?;
            Value::Null
        }
        "move_thread" => serde_json::to_value(db::move_thread(
            s(&a, "repo")?,
            i(&a, "threadId")?,
            i(&a, "line")?,
            os(&a, "anchor").as_deref(),
        )?)?,
        "read_marks" => serde_json::to_value(db::read_marks(s(&a, "repo")?)?)?,
        "set_read" => {
            db::set_read(s(&a, "repo")?, s(&a, "path")?, os(&a, "hash").as_deref())?;
            Value::Null
        }
        other => return Err(anyhow!("unknown command `{other}`")),
    })
}

// ---------- Tauri commands (all async + spawn_blocking) ----------

async fn call(cmd: &'static str, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || dispatch(cmd, args))
        .await
        .map_err(|e| format!("{e}"))?
        .map_err(|e| format!("{e:#}"))
}

fn obj(pairs: Vec<(&str, Option<Value>)>) -> Value {
    let mut m = Map::new();
    for (k, v) in pairs {
        if let Some(v) = v {
            m.insert(k.to_string(), v);
        }
    }
    Value::Object(m)
}

#[tauri::command]
fn launch_target(window: tauri::WebviewWindow) -> Target {
    windows::get(window.label())
}
/// This window is switching to `target`; true if another window already showed it (and was focused).
#[tauri::command]
async fn claim_target(app: tauri::AppHandle, window: tauri::WebviewWindow, target: Target) -> bool {
    windows::claim(&app, window.label(), &target)
}
#[tauri::command]
async fn new_window(app: tauri::AppHandle) {
    windows::open(&app, Target::default());
}
#[tauri::command]
async fn review(target: Value) -> Result<Value, String> {
    call("review", json!({ "target": target })).await
}
#[tauri::command]
async fn file_contents(
    target: Value,
    path: Value,
    old_path: Option<Value>,
    status: Option<Value>,
) -> Result<Value, String> {
    call(
        "file_contents",
        obj(vec![
            ("target", Some(target)),
            ("path", Some(path)),
            ("oldPath", old_path),
            ("status", status),
        ]),
    )
    .await
}
#[tauri::command]
async fn repo_files(repo: Value) -> Result<Value, String> {
    call("repo_files", json!({ "repo": repo })).await
}
#[tauri::command]
async fn read_file(repo: Value, path: Value) -> Result<Value, String> {
    call("read_file", json!({ "repo": repo, "path": path })).await
}
#[tauri::command]
async fn search(
    repo: Value,
    query: Value,
    regex: Option<Value>,
    case: Option<Value>,
    word: Option<Value>,
    paths: Option<Value>,
) -> Result<Value, String> {
    call(
        "search",
        obj(vec![
            ("repo", Some(repo)),
            ("query", Some(query)),
            ("regex", regex),
            ("case", case),
            ("word", word),
            ("paths", paths),
        ]),
    )
    .await
}
#[tauri::command]
async fn symbols(repo: Value, path: Value, text: Option<Value>) -> Result<Value, String> {
    call(
        "symbols",
        obj(vec![
            ("repo", Some(repo)),
            ("path", Some(path)),
            ("text", text),
        ]),
    )
    .await
}
#[tauri::command]
async fn workspace_symbols(repo: Value, query: Option<Value>) -> Result<Value, String> {
    call(
        "workspace_symbols",
        obj(vec![("repo", Some(repo)), ("query", query)]),
    )
    .await
}
#[tauri::command]
async fn definitions_by_name(repo: Value, name: Value) -> Result<Value, String> {
    call("definitions_by_name", json!({ "repo": repo, "name": name })).await
}
#[tauri::command]
async fn lsp_nav(
    repo: Value,
    path: Value,
    line: Value,
    col: Value,
    kind: Value,
) -> Result<Value, String> {
    call(
        "lsp_nav",
        json!({ "repo": repo, "path": path, "line": line, "col": col, "kind": kind }),
    )
    .await
}
#[tauri::command]
async fn recent_repos() -> Result<Value, String> {
    call("recent_repos", json!({})).await
}
#[tauri::command]
async fn remember_repo(repo: Value) -> Result<Value, String> {
    call("remember_repo", json!({ "repo": repo })).await
}
#[tauri::command]
async fn lsp_extensions() -> Result<Value, String> {
    call("lsp_extensions", json!({})).await
}
#[tauri::command]
async fn lsp_warm(repo: Value, path: Value) -> Result<Value, String> {
    call("lsp_warm", json!({ "repo": repo, "path": path })).await
}
#[tauri::command]
async fn threads(repo: Value, filter: Option<Value>) -> Result<Value, String> {
    call(
        "threads",
        obj(vec![("repo", Some(repo)), ("filter", filter)]),
    )
    .await
}
#[tauri::command]
async fn create_thread(
    repo: Value,
    file: Value,
    side: Option<Value>,
    line: Value,
    anchor: Option<Value>,
    body: Value,
) -> Result<Value, String> {
    call(
        "create_thread",
        obj(vec![
            ("repo", Some(repo)),
            ("file", Some(file)),
            ("side", side),
            ("line", Some(line)),
            ("anchor", anchor),
            ("body", Some(body)),
        ]),
    )
    .await
}
#[tauri::command]
async fn reply(
    repo: Value,
    thread_id: Value,
    body: Value,
    resolve: Option<Value>,
) -> Result<Value, String> {
    call(
        "reply",
        obj(vec![
            ("repo", Some(repo)),
            ("threadId", Some(thread_id)),
            ("body", Some(body)),
            ("resolve", resolve),
        ]),
    )
    .await
}
#[tauri::command]
async fn set_thread_status(repo: Value, thread_id: Value, status: Value) -> Result<Value, String> {
    call(
        "set_thread_status",
        json!({ "repo": repo, "threadId": thread_id, "status": status }),
    )
    .await
}
#[tauri::command]
async fn delete_message(repo: Value, id: Value) -> Result<Value, String> {
    call("delete_message", json!({ "repo": repo, "id": id })).await
}
#[tauri::command]
async fn move_thread(
    repo: Value,
    thread_id: Value,
    line: Value,
    anchor: Option<Value>,
) -> Result<Value, String> {
    call(
        "move_thread",
        obj(vec![
            ("repo", Some(repo)),
            ("threadId", Some(thread_id)),
            ("line", Some(line)),
            ("anchor", anchor),
        ]),
    )
    .await
}
#[tauri::command]
async fn read_marks(repo: Value) -> Result<Value, String> {
    call("read_marks", json!({ "repo": repo })).await
}
#[tauri::command]
async fn set_read(repo: Value, path: Value, hash: Option<Value>) -> Result<Value, String> {
    call(
        "set_read",
        obj(vec![
            ("repo", Some(repo)),
            ("path", Some(path)),
            ("hash", hash),
        ]),
    )
    .await
}

// ---------- GUI ----------

pub fn run_gui(t: Target) {
    windows::set("main", windows::normalize(&t));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // A second `differ open` lands here: reuse the window showing that target, or open one.
            let args: Vec<String> = argv.into_iter().skip(1).collect();
            let t = cli::target_from_gui_args(&args, &cwd).unwrap_or_default();
            let app = app.clone();
            tauri::async_runtime::spawn(async move { windows::open(&app, t) });
        }))
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::Destroyed = e {
                windows::forget(w.label());
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            launch_target,
            claim_target,
            new_window,
            review,
            file_contents,
            repo_files,
            read_file,
            search,
            symbols,
            workspace_symbols,
            definitions_by_name,
            lsp_nav,
            lsp_extensions,
            recent_repos,
            remember_repo,
            lsp_warm,
            threads,
            create_thread,
            reply,
            set_thread_status,
            delete_message,
            move_thread,
            read_marks,
            set_read
        ])
        .build(tauri::generate_context!())
        .expect("error while building Differ");
    app.run(|_handle, event| {
        if let tauri::RunEvent::Exit = event {
            lsp::kill_all();
        }
    });
}
