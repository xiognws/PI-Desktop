//! Project-wide content search.
//!
//! The walk is `ignore`-driven with the standard filters on, so a repository
//! behaves the way `git ls-files` would: `.gitignore` is honoured and `.git`
//! itself is skipped. Every file is scanned in one pass — read, split into
//! lines, collect hits, then build each match's context window from the same
//! in-memory line slice. There is no index and no second read.
//!
//! Caps keep a single reply bounded: at most [`SearchOptions::max_files`]
//! matching files, [`SearchOptions::max_matches`] matching lines in total, and
//! no single line longer than [`crate::project_search::query::MAX_LINE_BYTES`]
//! is passed through whole. A file larger than
//! [`SearchOptions::max_file_bytes`] is skipped outright, and a NUL byte in
//! the first few kilobytes marks the file binary.

use anyhow::Result;
use serde::Serialize;
use std::fs;
use std::path::Path;

use super::query::{PathMatcher, QueryMode, SearchQuery, MAX_LINE_BYTES};

/// How much of a file is examined when deciding "binary or text".
const BINARY_PROBE_BYTES: usize = 8192;

/// Tuning for one search run.
#[derive(Debug, Clone)]
pub struct SearchOptions {
    /// Globs a file must match to be searched. Empty means "any file".
    pub include: Vec<String>,
    /// Globs that exclude a file, applied after `include`.
    pub exclude: Vec<String>,
    /// Match case-sensitively instead of folding.
    pub case_sensitive: bool,
    /// Only accept hits whose surrounding bytes are not word bytes.
    pub whole_word: bool,
    /// Literal substring or regular expression.
    pub mode: QueryMode,
    /// Lines of context kept on each side of a hit.
    pub context_lines: usize,
    /// Stop after this many matching files.
    pub max_files: usize,
    /// Stop after this many matching lines in total.
    pub max_matches: usize,
    /// Skip files larger than this many bytes.
    pub max_file_bytes: u64,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            include: Vec::new(),
            exclude: Vec::new(),
            case_sensitive: false,
            whole_word: false,
            mode: QueryMode::Text,
            context_lines: 2,
            max_files: 5_000,
            max_matches: 10_000,
            max_file_bytes: 8 * 1024 * 1024,
        }
    }
}

/// One run's worth of results.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    /// Matching files, in walk order.
    pub files: Vec<FileMatch>,
    /// Matching lines across all files.
    pub match_count: usize,
    /// Text files actually read (excluded and binary files are not counted).
    pub files_scanned: usize,
    /// True when a cap stopped the walk early; the results are partial.
    pub truncated: bool,
}

/// Hits inside one file.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMatch {
    /// Path relative to the search root, always `/`-separated.
    pub path: String,
    /// The same file as a host-absolute path, for opening from the UI.
    pub absolute_path: String,
    /// Hit lines, ascending.
    pub matches: Vec<LineMatch>,
}

/// One matching line plus its context.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LineMatch {
    /// 1-based line number.
    pub line_number: u64,
    /// The line as searched (trailing CR removed, possibly truncated).
    pub line_text: String,
    /// Byte ranges of the hits inside `line_text`.
    pub ranges: Vec<MatchRange>,
    /// Up to `context_lines` lines before the hit, oldest first.
    pub context_before: Vec<String>,
    /// Up to `context_lines` lines after the hit, in file order.
    pub context_after: Vec<String>,
}

/// A byte range inside [`LineMatch::line_text`].
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MatchRange {
    pub start: usize,
    pub end: usize,
}

/// Search every eligible file under `root`.
///
/// An empty (or whitespace-only) pattern returns an empty result rather than
/// matching every line, which is what a still-typing user would otherwise get.
pub fn search_project(root: &Path, pattern: &str, options: &SearchOptions) -> Result<SearchResult> {
    let mut result = SearchResult {
        files: Vec::new(),
        match_count: 0,
        files_scanned: 0,
        truncated: false,
    };
    if pattern.trim().is_empty() {
        return Ok(result);
    }
    let query = SearchQuery::new(
        pattern,
        options.mode,
        options.case_sensitive,
        options.whole_word,
    )?;
    let matcher = PathMatcher::new(&options.include, &options.exclude)?;

    let walker = ignore::WalkBuilder::new(root)
        .standard_filters(true)
        // Honour `.gitignore` even outside a git checkout: a user who writes
        // one there means it, and a search that silently ignores it surprises.
        .require_git(false)
        .build();

    for entry in walker {
        if result.match_count >= options.max_matches || result.files.len() >= options.max_files {
            result.truncated = true;
            break;
        }
        let Ok(entry) = entry else { continue };
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let rel = relative_slash_path(root, path);
        if !matcher.is_match(&rel) {
            continue;
        }
        let budget = options.max_matches - result.match_count;
        let Some(found) = scan_file(path, &rel, &query, options, budget)? else {
            continue;
        };
        result.files_scanned += 1;
        result.match_count += found.matches.len();
        // Using the whole budget means this file may hold hits that were not
        // collected, so the result is partial even when the walk ends here.
        if found.matches.len() >= budget {
            result.truncated = true;
        }
        result.files.push(found);
    }
    Ok(result)
}

/// Scan one file. `None` means "not text", "too large" or "no hits".
fn scan_file(
    path: &Path,
    rel: &str,
    query: &SearchQuery,
    options: &SearchOptions,
    budget: usize,
) -> Result<Option<FileMatch>> {
    if budget == 0 {
        return Ok(None);
    }
    let Ok(meta) = fs::metadata(path) else {
        return Ok(None);
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > options.max_file_bytes {
        return Ok(None);
    }
    let Ok(bytes) = fs::read(path) else {
        return Ok(None);
    };
    if looks_binary(&bytes) {
        return Ok(None);
    }
    let Ok(text) = String::from_utf8(bytes) else {
        return Ok(None);
    };

    // `split('\n')` keeps a trailing empty element for a file that ends with a
    // newline; dropping it keeps line numbering honest.
    let mut lines: Vec<&str> = text.split('\n').collect();
    if matches!(lines.last(), Some(l) if l.is_empty()) {
        lines.pop();
    }
    let lines: Vec<&str> = lines
        .iter()
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();

    let mut hits: Vec<(usize, Vec<MatchRange>)> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        if line.is_empty() {
            continue;
        }
        let bounded = clamp_line(line);
        let ranges = query.find_in_line(bounded);
        if ranges.is_empty() {
            continue;
        }
        hits.push((
            idx,
            ranges
                .into_iter()
                .map(|(start, end)| MatchRange { start, end })
                .collect(),
        ));
        if hits.len() >= budget {
            break;
        }
    }
    if hits.is_empty() {
        return Ok(None);
    }

    let ctx = options.context_lines;
    let matches = hits
        .into_iter()
        .map(|(idx, ranges)| {
            let start = idx.saturating_sub(ctx);
            let end = (idx + ctx + 1).min(lines.len());
            LineMatch {
                line_number: idx as u64 + 1,
                line_text: clamp_line(lines[idx]).to_string(),
                ranges,
                context_before: lines[start..idx].iter().map(|l| l.to_string()).collect(),
                context_after: lines[idx + 1..end]
                    .iter()
                    .map(|l| l.to_string())
                    .collect(),
            }
        })
        .collect();

    Ok(Some(FileMatch {
        path: rel.to_string(),
        absolute_path: path.to_string_lossy().replace('\\', "/"),
        matches,
    }))
}

/// Truncate at a char boundary so a minified single-line file cannot blow up
/// the reply, while keeping the slice valid UTF-8.
fn clamp_line(line: &str) -> &str {
    if line.len() <= MAX_LINE_BYTES {
        return line;
    }
    let mut end = MAX_LINE_BYTES;
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    &line[..end]
}

fn looks_binary(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(BINARY_PROBE_BYTES)];
    probe.contains(&0)
}

/// Project-relative, `/`-separated. Falls back to the full path when `root`
/// cannot be stripped (a symlinked entry, for instance).
fn relative_slash_path(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    rel.to_string_lossy().replace('\\', "/")
}

/// Convenience wrapper used by tests and simple callers.
#[cfg(test)]
fn write_fixture(dir: &Path, name: &str, body: &str) {
    let path = dir.join(name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, body).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn opts() -> SearchOptions {
        SearchOptions {
            context_lines: 1,
            max_files: 100,
            max_matches: 100,
            ..Default::default()
        }
    }

    #[test]
    fn finds_hits_with_context() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "a.txt", "one\ntwo hit\nthree\n");
        let res = search_project(dir.path(), "hit", &opts()).unwrap();
        assert_eq!(res.match_count, 1);
        let file = &res.files[0];
        assert_eq!(file.path, "a.txt");
        assert_eq!(file.matches[0].line_number, 2);
        assert_eq!(file.matches[0].context_before, vec!["one".to_string()]);
        assert_eq!(file.matches[0].context_after, vec!["three".to_string()]);
    }

    #[test]
    fn empty_pattern_returns_nothing() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "a.txt", "anything\n");
        let res = search_project(dir.path(), "   ", &opts()).unwrap();
        assert_eq!(res.match_count, 0);
        assert!(res.files.is_empty());
    }

    #[test]
    fn binary_files_are_skipped() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "bin.dat", "hit\0hit\n");
        let res = search_project(dir.path(), "hit", &opts()).unwrap();
        assert_eq!(res.match_count, 0);
    }

    #[test]
    fn include_and_exclude_globs_apply() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "src/a.rs", "hit\n");
        write_fixture(dir.path(), "docs/b.md", "hit\n");
        let mut o = opts();
        o.include = vec!["**/*.rs".into()];
        let res = search_project(dir.path(), "hit", &o).unwrap();
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.files[0].path, "src/a.rs");

        let mut o = opts();
        o.exclude = vec!["docs/**".into()];
        let res = search_project(dir.path(), "hit", &o).unwrap();
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.files[0].path, "src/a.rs");
    }

    #[test]
    fn max_matches_truncates() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "a.txt", "hit\nhit\nhit\nhit\n");
        let mut o = opts();
        o.max_matches = 2;
        let res = search_project(dir.path(), "hit", &o).unwrap();
        assert_eq!(res.match_count, 2);
        assert!(res.truncated);
    }

    #[test]
    fn crlf_lines_are_matched_without_cr() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "a.txt", "alpha\r\nhit\r\nomega\r\n");
        let res = search_project(dir.path(), "hit", &opts()).unwrap();
        assert_eq!(res.match_count, 1);
        assert_eq!(res.files[0].matches[0].line_text, "hit");
    }

    #[test]
    fn regex_mode_matches_patterns() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), "a.rs", "fn alpha() {}\nfn beta() {}\n");
        let mut o = opts();
        o.mode = QueryMode::Regex;
        let res = search_project(dir.path(), r"fn\s+beta", &o).unwrap();
        assert_eq!(res.match_count, 1);
        assert_eq!(res.files[0].matches[0].line_number, 2);
    }

    #[test]
    fn line_text_is_truncated_at_char_boundary() {
        let dir = TempDir::new().unwrap();
        let mut body = String::from("hit ");
        body.push_str(&"é".repeat(MAX_LINE_BYTES));
        write_fixture(dir.path(), "long.txt", &body);
        let res = search_project(dir.path(), "hit", &opts()).unwrap();
        assert_eq!(res.files.len(), 1);
        assert!(res.files[0].matches[0].line_text.len() <= MAX_LINE_BYTES);
        // A character boundary slice never panics on the way out either.
        assert!(res.files[0].matches[0]
            .line_text
            .is_char_boundary(res.files[0].matches[0].line_text.len()));
    }

    #[test]
    fn gitignored_paths_are_skipped() {
        let dir = TempDir::new().unwrap();
        write_fixture(dir.path(), ".gitignore", "generated/\n");
        write_fixture(dir.path(), "generated/out.txt", "hit\n");
        write_fixture(dir.path(), "kept.txt", "hit\n");
        let res = search_project(dir.path(), "hit", &opts()).unwrap();
        assert_eq!(res.files.len(), 1);
        assert_eq!(res.files[0].path, "kept.txt");
    }

    #[test]
    fn missing_root_yields_empty_result() {
        let missing = std::env::temp_dir().join("pi-desktop-no-such-dir-xyz");
        let res = search_project(&missing, "hit", &opts()).unwrap();
        assert_eq!(res.match_count, 0);
    }
}
