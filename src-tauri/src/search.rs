//! ripgrep-engine search over changed files or the whole repo.

use anyhow::Result;
use grep_matcher::Matcher;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{sinks::UTF8, BinaryDetection, SearcherBuilder};
use rayon::prelude::*;
use serde::Serialize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

const MAX_HITS: usize = 2000;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub line: u64,
    pub col: usize,
    pub end_col: usize,
    pub text: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct FileHits {
    pub path: String,
    pub hits: Vec<Hit>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SearchResult {
    pub results: Vec<FileHits>,
    pub total: usize,
    pub files: usize,
    pub ms: u128,
    pub truncated: bool,
}

pub fn utf16_col(s: &str, byte: usize) -> usize {
    let b = byte.min(s.len());
    let mut b2 = b;
    while b2 > 0 && !s.is_char_boundary(b2) {
        b2 -= 1;
    }
    s[..b2].encode_utf16().count()
}

pub fn search(
    repo: &str,
    query: &str,
    regex: bool,
    case: bool,
    whole_word: bool,
    paths: Option<Vec<String>>,
) -> Result<SearchResult> {
    let start = Instant::now();
    if query.is_empty() {
        return Ok(SearchResult {
            results: vec![],
            total: 0,
            files: 0,
            ms: 0,
            truncated: false,
        });
    }
    let root = crate::git::repo_root(repo)?;
    let files = match paths {
        Some(p) => p,
        None => crate::git::repo_files(repo)?,
    };
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!case)
        .fixed_strings(!regex)
        .word(whole_word)
        .build(query)?;
    let count = AtomicUsize::new(0);

    let mut results: Vec<FileHits> = files
        .par_iter()
        .filter_map(|rel| {
            if count.load(Ordering::Relaxed) >= MAX_HITS {
                return None;
            }
            let full = root.join(rel);
            let mut searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(b'\x00'))
                .line_number(true)
                .build();
            let mut hits = Vec::new();
            let _ = searcher.search_path(
                &matcher,
                &full,
                UTF8(|lnum, line| {
                    let line = line.trim_end_matches(['\n', '\r']);
                    let _ = matcher.find_iter(line.as_bytes(), |m| {
                        if count.fetch_add(1, Ordering::Relaxed) >= MAX_HITS {
                            return false;
                        }
                        hits.push(Hit {
                            line: lnum,
                            col: utf16_col(line, m.start()),
                            end_col: utf16_col(line, m.end()),
                            text: line.to_string(),
                        });
                        true
                    });
                    Ok(count.load(Ordering::Relaxed) < MAX_HITS)
                }),
            );
            if hits.is_empty() {
                None
            } else {
                Some(FileHits {
                    path: rel.clone(),
                    hits,
                })
            }
        })
        .collect();
    results.sort_by(|a, b| a.path.cmp(&b.path));
    let total: usize = results.iter().map(|r| r.hits.len()).sum();
    Ok(SearchResult {
        files: results.len(),
        total,
        truncated: count.load(Ordering::Relaxed) >= MAX_HITS,
        results,
        ms: start.elapsed().as_millis(),
    })
}
