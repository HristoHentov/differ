//! `differ mcp`: newline-delimited JSON-RPC (MCP) on stdio.

use crate::cli;
use crate::db;
use crate::git::{self, Target};
use anyhow::{anyhow, Result};
use serde_json::{json, Value};
use std::io::{BufRead, Write};

const INSTRUCTIONS: &str = "Differ is the user's diff/review viewer. After making changes the user wants to review, call differ_open. When the user mentions review comments or annotations, call differ_annotations and answer each with differ_reply.";

fn path_prop() -> Value {
    json!({"type": "string", "description": "Repository path (default: the server's working directory)"})
}

fn tools() -> Value {
    json!([
        {
            "name": "differ_open",
            "description": "Open (or retarget) the Differ window on a repository so the user can review changes. Default compares the working tree against the merge-base with the default branch.",
            "inputSchema": {"type": "object", "properties": {
                "path": path_prop(),
                "base": {"type": "string", "description": "Base ref"},
                "head": {"type": "string", "description": "Head ref (default: working tree)"},
                "commit": {"type": "string", "description": "Review a single commit (base = commit^, head = commit)"},
                "uncommitted": {"type": "boolean", "description": "Only uncommitted changes (base = HEAD)"}
            }}
        },
        {
            "name": "differ_annotations",
            "description": "List the user's review threads as JSON.",
            "inputSchema": {"type": "object", "properties": {
                "path": path_prop(),
                "filter": {"type": "string", "enum": ["waiting_on_claude", "open", "all"], "description": "Default waiting_on_claude"}
            }}
        },
        {
            "name": "differ_reply",
            "description": "Reply to a review thread as Claude; optionally resolve it.",
            "inputSchema": {"type": "object", "required": ["thread_id", "body"], "properties": {
                "path": path_prop(),
                "thread_id": {"type": "integer"},
                "body": {"type": "string"},
                "resolve": {"type": "boolean"}
            }}
        },
        {
            "name": "differ_annotate",
            "description": "Leave a comment for the user on a line (1-based) of a file.",
            "inputSchema": {"type": "object", "required": ["file", "line", "body"], "properties": {
                "path": path_prop(),
                "file": {"type": "string", "description": "Repo-relative path"},
                "line": {"type": "integer"},
                "body": {"type": "string"},
                "side": {"type": "string", "enum": ["new", "old"]}
            }}
        },
        {
            "name": "differ_resolve",
            "description": "Mark a review thread resolved.",
            "inputSchema": {"type": "object", "required": ["thread_id"], "properties": {
                "path": path_prop(),
                "thread_id": {"type": "integer"}
            }}
        }
    ])
}

fn repo(args: &Value) -> Result<String> {
    let p = args
        .get("path")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|d| d.to_string_lossy().to_string())
                .unwrap_or_else(|_| ".".into())
        });
    Ok(git::slash(&git::repo_root(&p)?))
}

fn call_tool(name: &str, a: &Value) -> Result<String> {
    let str_arg = |k: &str| a.get(k).and_then(|v| v.as_str()).map(String::from);
    let int_arg = |k: &str| {
        a.get(k)
            .and_then(|v| {
                v.as_i64()
                    .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            })
            .ok_or_else(|| anyhow!("missing `{k}`"))
    };
    let r = repo(a)?;
    match name {
        "differ_open" => {
            let mut t = Target {
                repo: r,
                base: str_arg("base"),
                head: str_arg("head"),
            };
            if let Some(c) = str_arg("commit") {
                t.base = Some(format!("{c}^"));
                t.head = Some(c);
            }
            if a.get("uncommitted")
                .and_then(|v| v.as_bool())
                .unwrap_or(false)
            {
                t.base = Some("HEAD".into());
                t.head = None;
            }
            cli::open_window(&t)
        }
        "differ_annotations" => {
            let filter = str_arg("filter").unwrap_or_else(|| "waiting_on_claude".into());
            Ok(serde_json::to_string_pretty(&db::threads(&r, &filter)?)?)
        }
        "differ_reply" => {
            let resolve = a.get("resolve").and_then(|v| v.as_bool()).unwrap_or(false);
            let body = str_arg("body").ok_or_else(|| anyhow!("missing `body`"))?;
            let t = db::reply(&r, int_arg("thread_id")?, &body, "claude", resolve)?;
            Ok(format!("Replied to thread #{} ({})", t.id, t.status))
        }
        "differ_annotate" => {
            let file = str_arg("file")
                .ok_or_else(|| anyhow!("missing `file`"))?
                .replace('\\', "/");
            let line = int_arg("line")?;
            let body = str_arg("body").ok_or_else(|| anyhow!("missing `body`"))?;
            let side = str_arg("side").unwrap_or_else(|| "new".into());
            let anchor = cli::line_text(&r, &file, line, side == "old");
            let t = db::create_thread(&r, &file, &side, line, anchor.trim(), &body, "claude")?;
            Ok(format!("Created thread #{} on {}:{}", t.id, t.file, t.line))
        }
        "differ_resolve" => {
            let id = int_arg("thread_id")?;
            db::set_status(&r, id, "resolved")?;
            Ok(format!("Resolved thread #{id}"))
        }
        other => Err(anyhow!("unknown tool {other}")),
    }
}

fn handle(msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone(); // notifications get no response
    let method = msg.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => json!({
            "protocolVersion": params.get("protocolVersion").cloned().unwrap_or(json!("2025-06-18")),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "differ", "version": env!("CARGO_PKG_VERSION")},
            "instructions": INSTRUCTIONS
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "tools/call" => {
            let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            match call_tool(name, &args) {
                Ok(text) => json!({"content": [{"type": "text", "text": text}]}),
                Err(e) => {
                    json!({"content": [{"type": "text", "text": format!("{e:#}")}], "isError": true})
                }
            }
        }
        _ => {
            return Some(
                json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("method not found: {method}")}}),
            )
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn run() -> Result<()> {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(&line) {
            Ok(msg) => handle(&msg),
            Err(e) => Some(
                json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": e.to_string()}}),
            ),
        };
        if let Some(r) = resp {
            writeln!(out, "{}", serde_json::to_string(&r)?)?;
            out.flush()?;
        }
    }
    Ok(())
}
