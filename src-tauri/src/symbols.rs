//! tree-sitter symbol extraction, a per-repo workspace index and the fuzzy scorer.

use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::SystemTime;
use tree_sitter::{Language, Node, Parser};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Symbol {
    pub name: String,
    pub kind: String,
    /// 0-based rows.
    pub start_line: usize,
    pub end_line: usize,
    pub name_line: usize,
    /// UTF-16 column of the name.
    pub name_col: usize,
    pub parent: Option<usize>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbol {
    pub name: String,
    pub kind: String,
    pub path: String,
    pub line: usize,
    pub col: usize,
    pub container: Option<String>,
    pub score: f64,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    CSharp,
    TypeScript,
    Tsx,
    JavaScript,
}

/// Adding a language = grammar crate + one table entry here and in `kind_of`.
pub fn lang_for(path: &str) -> Option<Lang> {
    let ext = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "cs" | "csx" => Lang::CSharp,
        "ts" | "mts" | "cts" => Lang::TypeScript,
        "tsx" => Lang::Tsx,
        "js" | "jsx" | "mjs" | "cjs" => Lang::JavaScript,
        _ => return None,
    })
}

fn language(l: Lang) -> Language {
    match l {
        Lang::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
        Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
    }
}

fn is_fn_value(n: Option<Node>) -> bool {
    matches!(
        n.map(|n| n.kind()),
        Some("arrow_function" | "function_expression" | "function" | "generator_function")
    )
}

/// Node kind → symbol kind.
fn kind_of(lang: Lang, n: &Node) -> Option<&'static str> {
    let k = n.kind();
    if lang == Lang::CSharp {
        return Some(match k {
            "namespace_declaration" | "file_scoped_namespace_declaration" => "namespace",
            "class_declaration" => "class",
            "struct_declaration" => "struct",
            "record_declaration" | "record_struct_declaration" => "record",
            "interface_declaration" => "interface",
            "enum_declaration" => "enum",
            "delegate_declaration" => "type",
            "method_declaration"
            | "destructor_declaration"
            | "operator_declaration"
            | "conversion_operator_declaration" => "method",
            "constructor_declaration" => "constructor",
            "property_declaration" | "indexer_declaration" => "property",
            "event_declaration" => "event",
            "local_function_statement" => "function",
            _ => return None,
        });
    }
    Some(match k {
        "internal_module" | "module" => "namespace",
        "class_declaration" | "abstract_class_declaration" | "class" => "class",
        "interface_declaration" => "interface",
        "enum_declaration" => "enum",
        "type_alias_declaration" => "type",
        "function_declaration" | "generator_function_declaration" | "function_signature" => {
            "function"
        }
        "method_definition" | "method_signature" | "abstract_method_signature" => "method",
        "variable_declarator" if is_fn_value(n.child_by_field_name("value")) => "function",
        "public_field_definition" | "field_definition"
            if is_fn_value(n.child_by_field_name("value")) =>
        {
            "method"
        }
        _ => return None,
    })
}

fn name_node<'a>(n: &Node<'a>) -> Option<Node<'a>> {
    n.child_by_field_name("name")
        .or_else(|| n.child_by_field_name("property"))
        .or_else(|| n.child_by_field_name("operator"))
        .or_else(|| n.child_by_field_name("type"))
}

fn walk(
    lang: Lang,
    src: &str,
    lines: &[&str],
    node: Node,
    parent: Option<usize>,
    out: &mut Vec<Symbol>,
) {
    let mut next_parent = parent;
    if let Some(kind) = kind_of(lang, &node) {
        let nn = name_node(&node);
        let name = match (node.kind(), nn) {
            ("indexer_declaration", _) => Some("this[]".to_string()),
            ("operator_declaration" | "conversion_operator_declaration", Some(n)) => {
                Some(format!("operator {}", &src[n.byte_range()]))
            }
            (_, Some(n)) => Some(src[n.byte_range()].to_string()),
            _ => None,
        };
        if let Some(name) = name {
            let anchor = nn.unwrap_or(node);
            let p = anchor.start_position();
            let line = lines.get(p.row).copied().unwrap_or("");
            out.push(Symbol {
                name,
                kind: kind.to_string(),
                start_line: node.start_position().row,
                // A file-scoped namespace covers the rest of the file.
                end_line: if node.kind() == "file_scoped_namespace_declaration" {
                    lines.len().saturating_sub(1)
                } else {
                    node.end_position().row
                },
                name_line: p.row,
                name_col: crate::search::utf16_col(line, p.column),
                parent,
            });
            next_parent = Some(out.len() - 1);
        }
    }
    let mut cur = node.walk();
    let mut p = next_parent;
    for child in node.children(&mut cur) {
        let before = out.len();
        walk(lang, src, lines, child, p, out);
        // Later siblings of a file-scoped namespace are inside it.
        if child.kind() == "file_scoped_namespace_declaration" && out.len() > before {
            p = Some(before);
        }
    }
}

pub fn parse_symbols(path: &str, text: &str) -> Result<Vec<Symbol>> {
    let lang = lang_for(path).ok_or_else(|| anyhow!("no grammar for {path}"))?;
    let mut parser = Parser::new();
    parser.set_language(&language(lang))?;
    let tree = parser
        .parse(text, None)
        .ok_or_else(|| anyhow!("parse failed"))?;
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out = Vec::new();
    walk(lang, text, &lines, tree.root_node(), None, &mut out);
    Ok(out)
}

/// Symbols of a file: given text, else read from the repo.
pub fn symbols(repo: &str, path: &str, text: Option<String>) -> Result<Vec<Symbol>> {
    if lang_for(path).is_none() {
        return Ok(vec![]);
    }
    let text = match text {
        Some(t) => t,
        None => crate::git::read_file(repo, path)?,
    };
    parse_symbols(path, &text)
}

// ---------- workspace index ----------

type FileIndex = HashMap<String, (SystemTime, Vec<Symbol>)>;

fn cache() -> &'static Mutex<HashMap<PathBuf, FileIndex>> {
    static C: OnceLock<Mutex<HashMap<PathBuf, FileIndex>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Re-parse only changed files (path + mtime key), skip files > 2 MB.
fn index(repo: &str) -> Result<(PathBuf, FileIndex)> {
    let root = crate::git::repo_root(repo)?;
    let files: Vec<String> = crate::git::repo_files(repo)?
        .into_iter()
        .filter(|f| lang_for(f).is_some())
        .collect();
    let old = cache().lock().remove(&root).unwrap_or_default();
    let fresh: Vec<(String, (SystemTime, Vec<Symbol>))> = files
        .par_iter()
        .filter_map(|rel| {
            let full = root.join(rel);
            let meta = std::fs::metadata(&full).ok()?;
            if meta.len() > 2 * 1024 * 1024 {
                return None;
            }
            let mtime = meta.modified().ok()?;
            if let Some((t, syms)) = old.get(rel) {
                if *t == mtime {
                    return Some((rel.clone(), (mtime, syms.clone())));
                }
            }
            let bytes = std::fs::read(&full).ok()?;
            let text = String::from_utf8_lossy(&bytes);
            let syms = parse_symbols(rel, &text).ok()?;
            Some((rel.clone(), (mtime, syms)))
        })
        .collect();
    let idx: FileIndex = fresh.into_iter().collect();
    cache().lock().insert(root.clone(), idx.clone());
    Ok((root, idx))
}

fn flatten(idx: &FileIndex) -> Vec<WorkspaceSymbol> {
    let mut out = Vec::new();
    for (path, (_, syms)) in idx {
        for s in syms {
            out.push(WorkspaceSymbol {
                name: s.name.clone(),
                kind: s.kind.clone(),
                path: path.clone(),
                line: s.name_line,
                col: s.name_col,
                container: s.parent.and_then(|p| syms.get(p)).map(|p| p.name.clone()),
                score: 0.0,
            });
        }
    }
    out
}

pub fn workspace_symbols(repo: &str, query: &str) -> Result<Vec<WorkspaceSymbol>> {
    let (_, idx) = index(repo)?;
    let mut all: Vec<WorkspaceSymbol> = flatten(&idx)
        .into_iter()
        .filter_map(|mut s| {
            let sc = fuzzy(query, &s.name)?;
            s.score = sc;
            Some(s)
        })
        .collect();
    all.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.path.cmp(&b.path))
            .then_with(|| a.line.cmp(&b.line))
    });
    all.truncate(200);
    Ok(all)
}

/// Exact-name matches (tier-1 fallback for definition/implementation).
pub fn definitions_by_name(repo: &str, name: &str) -> Result<Vec<WorkspaceSymbol>> {
    let (_, idx) = index(repo)?;
    let mut v: Vec<WorkspaceSymbol> = flatten(&idx)
        .into_iter()
        .filter(|s| s.name == name)
        .collect();
    v.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
    Ok(v)
}

/// Subsequence scorer: +10/char, +2 exact case, +30 at index 0, +15 contiguous,
/// +10 word start (after `_ . / -` or uppercase), +100 exact match, minus length.
pub fn fuzzy(query: &str, cand: &str) -> Option<f64> {
    if query.is_empty() {
        return Some(-(cand.chars().count() as f64));
    }
    let q: Vec<char> = query.chars().collect();
    let c: Vec<char> = cand.chars().collect();
    let mut score = 0.0;
    let mut qi = 0;
    let mut last: Option<usize> = None;
    for (i, ch) in c.iter().enumerate() {
        if qi >= q.len() {
            break;
        }
        if ch.to_lowercase().eq(q[qi].to_lowercase()) {
            score += 10.0;
            if *ch == q[qi] {
                score += 2.0;
            }
            if i == 0 {
                score += 30.0;
            }
            if last.map(|l| l + 1 == i).unwrap_or(false) {
                score += 15.0;
            }
            if i > 0 && (matches!(c[i - 1], '_' | '.' | '/' | '-') || ch.is_uppercase()) {
                score += 10.0;
            }
            last = Some(i);
            qi += 1;
        }
    }
    if qi < q.len() {
        return None;
    }
    if cand.eq_ignore_ascii_case(query) {
        score += 100.0;
    }
    Some(score - c.len() as f64)
}
