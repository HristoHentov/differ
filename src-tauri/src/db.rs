//! Review threads and read marks in SQLite at `<state dir>/differ.db`.
//! Opened per call so the GUI, CLI and MCP server can share it.

use anyhow::{anyhow, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: i64,
    pub author: String,
    pub body: String,
    pub created_at: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    pub id: i64,
    pub file: String,
    pub side: String,
    pub line: i64,
    pub anchor: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_on: Option<String>,
    pub messages: Vec<Message>,
}

pub fn open(repo: &str) -> Result<Connection> {
    let dir = crate::git::state_dir(repo)?;
    let conn = Connection::open(dir.join("differ.db"))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    let _: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS annotations(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id INTEGER,
            file TEXT,
            side TEXT DEFAULT 'new',
            line INTEGER,
            anchor TEXT DEFAULT '',
            author TEXT,
            body TEXT,
            status TEXT DEFAULT 'open',
            created_at INTEGER
         );
         CREATE INDEX IF NOT EXISTS annotations_thread ON annotations(thread_id);
         CREATE TABLE IF NOT EXISTS read_marks(path TEXT PRIMARY KEY, hash TEXT);",
    )?;
    Ok(conn)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// filter: "waiting_on_claude" | "open" | "all"
pub fn threads(repo: &str, filter: &str) -> Result<Vec<Thread>> {
    let conn = open(repo)?;
    let mut stmt = conn.prepare(
        "SELECT id, thread_id, file, side, line, anchor, author, body, status, created_at
         FROM annotations ORDER BY thread_id, id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, String>(3)?,
            r.get::<_, i64>(4)?,
            r.get::<_, String>(5)?,
            r.get::<_, String>(6)?,
            r.get::<_, String>(7)?,
            r.get::<_, String>(8)?,
            r.get::<_, i64>(9)?,
        ))
    })?;
    let mut map: BTreeMap<i64, Thread> = BTreeMap::new();
    for row in rows {
        let (id, tid, file, side, line, anchor, author, body, status, created) = row?;
        let t = map.entry(tid).or_insert_with(|| Thread {
            id: tid,
            file: file.clone(),
            side: side.clone(),
            line,
            anchor: anchor.clone(),
            status: status.clone(),
            waiting_on: None,
            messages: vec![],
        });
        if id == tid {
            t.file = file;
            t.side = side;
            t.line = line;
            t.anchor = anchor;
            t.status = status;
        }
        t.messages.push(Message {
            id,
            author,
            body,
            created_at: created,
        });
    }
    let mut out: Vec<Thread> = map
        .into_values()
        // Orphans (root deleted) are dropped.
        .filter(|t| t.messages.first().map(|m| m.id == t.id).unwrap_or(false))
        .map(|mut t| {
            if t.status == "open" {
                let last = t
                    .messages
                    .last()
                    .map(|m| m.author.as_str())
                    .unwrap_or("user");
                t.waiting_on = Some(if last == "user" { "claude" } else { "user" }.to_string());
            }
            t
        })
        .collect();
    match filter {
        "all" => {}
        "open" => out.retain(|t| t.status == "open"),
        _ => out.retain(|t| t.waiting_on.as_deref() == Some("claude")),
    }
    Ok(out)
}

pub fn thread(repo: &str, id: i64) -> Result<Thread> {
    threads(repo, "all")?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| anyhow!("no thread #{id}"))
}

pub fn create_thread(
    repo: &str,
    file: &str,
    side: &str,
    line: i64,
    anchor: &str,
    body: &str,
    author: &str,
) -> Result<Thread> {
    let conn = open(repo)?;
    conn.execute(
        "INSERT INTO annotations(thread_id, file, side, line, anchor, author, body, status, created_at)
         VALUES (0, ?1, ?2, ?3, ?4, ?5, ?6, 'open', ?7)",
        params![file, side, line, anchor, author, body, now_ms()],
    )?;
    let id = conn.last_insert_rowid();
    conn.execute(
        "UPDATE annotations SET thread_id = ?1 WHERE id = ?1",
        params![id],
    )?;
    drop(conn);
    thread(repo, id)
}

/// Append a message; a reply re-opens a resolved thread unless `resolve` is set.
pub fn reply(
    repo: &str,
    thread_id: i64,
    body: &str,
    author: &str,
    resolve: bool,
) -> Result<Thread> {
    let conn = open(repo)?;
    let root: Option<(String, String, i64, String)> = conn
        .query_row(
            "SELECT file, side, line, anchor FROM annotations WHERE id = ?1 AND thread_id = ?1",
            params![thread_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let (file, side, line, anchor) = root.ok_or_else(|| anyhow!("no thread #{thread_id}"))?;
    conn.execute(
        "INSERT INTO annotations(thread_id, file, side, line, anchor, author, body, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'open', ?8)",
        params![thread_id, file, side, line, anchor, author, body, now_ms()],
    )?;
    let status = if resolve { "resolved" } else { "open" };
    conn.execute(
        "UPDATE annotations SET status = ?2 WHERE id = ?1",
        params![thread_id, status],
    )?;
    drop(conn);
    thread(repo, thread_id)
}

pub fn set_status(repo: &str, thread_id: i64, status: &str) -> Result<Thread> {
    if status != "open" && status != "resolved" {
        return Err(anyhow!("status must be open or resolved"));
    }
    let conn = open(repo)?;
    let n = conn.execute(
        "UPDATE annotations SET status = ?2 WHERE id = ?1 AND thread_id = ?1",
        params![thread_id, status],
    )?;
    if n == 0 {
        return Err(anyhow!("no thread #{thread_id}"));
    }
    drop(conn);
    thread(repo, thread_id)
}

/// Delete one message; deleting a root deletes its whole thread.
pub fn delete_message(repo: &str, id: i64) -> Result<()> {
    let conn = open(repo)?;
    let tid: Option<i64> = conn
        .query_row(
            "SELECT thread_id FROM annotations WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    match tid {
        Some(t) if t == id => {
            conn.execute("DELETE FROM annotations WHERE thread_id = ?1", params![id])?;
        }
        Some(_) => {
            conn.execute("DELETE FROM annotations WHERE id = ?1", params![id])?;
        }
        None => return Err(anyhow!("no message #{id}")),
    }
    Ok(())
}

pub fn move_thread(repo: &str, thread_id: i64, line: i64, anchor: Option<&str>) -> Result<Thread> {
    let conn = open(repo)?;
    match anchor {
        Some(a) => conn.execute(
            "UPDATE annotations SET line = ?2, anchor = ?3 WHERE thread_id = ?1",
            params![thread_id, line, a],
        )?,
        None => conn.execute(
            "UPDATE annotations SET line = ?2 WHERE thread_id = ?1",
            params![thread_id, line],
        )?,
    };
    drop(conn);
    thread(repo, thread_id)
}

pub fn read_marks(repo: &str) -> Result<BTreeMap<String, String>> {
    let conn = open(repo)?;
    let mut stmt = conn.prepare("SELECT path, hash FROM read_marks")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut m = BTreeMap::new();
    for r in rows {
        let (p, h) = r?;
        m.insert(p, h);
    }
    Ok(m)
}

/// hash = None clears the mark.
pub fn set_read(repo: &str, path: &str, hash: Option<&str>) -> Result<()> {
    let conn = open(repo)?;
    match hash {
        Some(h) => conn.execute(
            "INSERT INTO read_marks(path, hash) VALUES (?1, ?2)
             ON CONFLICT(path) DO UPDATE SET hash = excluded.hash",
            params![path, h],
        )?,
        None => conn.execute("DELETE FROM read_marks WHERE path = ?1", params![path])?,
    };
    Ok(())
}
