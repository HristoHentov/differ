//! `differ serve`: the Tauri commands over HTTP on 127.0.0.1 (POST /invoke/<cmd>),
//! so the UI can run in a normal browser for automated UI checks.

use crate::git::Target;
use anyhow::{Context, Result};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};

fn content_type(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn respond(s: &mut TcpStream, status: &str, ctype: &str, body: &[u8]) -> std::io::Result<()> {
    write!(
        s,
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n\
         Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
         Access-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    s.write_all(body)?;
    s.flush()
}

fn handle(mut stream: TcpStream, dist: Option<PathBuf>) -> Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    reader.read_line(&mut request_line)?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let mut len = 0usize;
    loop {
        let mut h = String::new();
        if reader.read_line(&mut h)? == 0 {
            break;
        }
        let h = h.trim_end();
        if h.is_empty() {
            break;
        }
        if let Some((k, v)) = h.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                len = v.trim().parse().unwrap_or(0);
            }
        }
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;

    if method == "OPTIONS" {
        respond(&mut stream, "204 No Content", "text/plain", b"")?;
        return Ok(());
    }
    let path = target.split('?').next().unwrap_or("/");
    if method == "POST" {
        if let Some(cmd) = path.strip_prefix("/invoke/") {
            let args: Value = if body.is_empty() {
                Value::Object(Default::default())
            } else {
                serde_json::from_slice(&body).unwrap_or(Value::Object(Default::default()))
            };
            match crate::dispatch(cmd, args) {
                Ok(v) => respond(
                    &mut stream,
                    "200 OK",
                    "application/json",
                    &serde_json::to_vec(&v)?,
                )?,
                Err(e) => respond(
                    &mut stream,
                    "500 Internal Server Error",
                    "text/plain; charset=utf-8",
                    format!("{e:#}").as_bytes(),
                )?,
            }
            return Ok(());
        }
    }
    if method == "GET" {
        if let Some(dist) = dist {
            let rel = path.trim_start_matches('/');
            let mut file = dist.join(if rel.is_empty() { "index.html" } else { rel });
            if rel.contains("..") || !file.is_file() {
                file = dist.join("index.html");
            }
            if let Ok(bytes) = std::fs::read(&file) {
                respond(&mut stream, "200 OK", content_type(&file), &bytes)?;
                return Ok(());
            }
        }
    }
    respond(&mut stream, "404 Not Found", "text/plain", b"not found")?;
    Ok(())
}

pub fn run(t: Target, port: u16, dist: Option<String>) -> Result<()> {
    crate::set_launch_target(t.clone());
    let listener =
        TcpListener::bind(("127.0.0.1", port)).with_context(|| format!("bind 127.0.0.1:{port}"))?;
    let dist = dist.map(PathBuf::from);
    eprintln!("differ serve: http://127.0.0.1:{port} for {}", t.repo);
    for stream in listener.incoming().flatten() {
        let d = dist.clone();
        std::thread::spawn(move || {
            let _ = handle(stream, d);
        });
    }
    Ok(())
}
