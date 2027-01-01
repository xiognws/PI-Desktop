//! Content search over a session's workspace.
//!
//! `fs.search` in the desktop shell answers from a filename index: it can find
//! a file called `terminal.ts`, never the line inside it that mentions the
//! shell. This is the other half of that surface, backed by
//! [`crate::project_search`].
//!
//! Two decisions are worth naming here:
//!
//! - **The root is the session's tool workspace, not a caller path.** A request
//!   names a session; this layer asks the same resolver the editing tools use,
//!   so an isolated session searches its worktree and never the main checkout
//!   (ADR 0329). Nothing from the renderer becomes a filesystem root.
//! - **The walk runs on a blocking thread.** `search_project` reads every
//!   eligible file synchronously; running it on a runtime thread would stall
//!   every other RPC queued behind it, including the ones the UI needs to stay
//!   responsive while the search is in flight.

use super::*;
use crate::project_search::engine::{search_project, SearchOptions, SearchResult};
use crate::project_search::query::QueryMode;
use std::path::{Path, PathBuf};

/// Upper bound on kept context, so one reply cannot be inflated arbitrarily.
const MAX_CONTEXT_LINES: usize = 10;
/// Upper bounds on the reply, clamping whatever the caller asked for.
const MAX_FILES_CAP: usize = 5_000;
const MAX_MATCHES_CAP: usize = 10_000;

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let root = {
        let st = state.lock().await;
        resolve_tool_workspace(&st, session)?
    };
    let root = root.map(PathBuf::from).ok_or_else(|| {
        rpc_err(
            1002,
            "this session has no workspace to search",
            "CAPABILITY_UNAVAILABLE",
        )
    })?;
    match method {
        "project.search" => search(&root, params).await,
        other => Err(rpc_err(
            1002,
            format!("unknown project method {other}"),
            "INVALID_PARAMS",
        )),
    }
}

/// One search request, parsed away from the async handler so the parsing rules
/// are testable without a database, a session or a filesystem.
#[derive(Debug, Clone)]
struct SearchRequest {
    pattern: String,
    options: SearchOptions,
}

/// Read a request, rejecting only what cannot be honoured.
///
/// Numbers above a cap are clamped rather than refused: a caller asking for
/// 50_000 matches still gets a usable answer, just a smaller one.
fn parse_request(params: &Value) -> Result<SearchRequest, JsonRpcError> {
    let pattern = params
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if pattern.is_empty() {
        return Err(rpc_err(1002, "query must not be empty", "INVALID_PARAMS"));
    }
    let mode = match params.get("mode").and_then(Value::as_str) {
        None | Some("text") => QueryMode::Text,
        Some("regex") => QueryMode::Regex,
        Some(other) => {
            return Err(rpc_err(
                1002,
                format!("unknown search mode {other}"),
                "INVALID_PARAMS",
            ))
        }
    };
    let globs = |key: &str| -> Vec<String> {
        params
            .get(key)
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|item| !item.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let count = |key: &str, default: usize, cap: usize| -> usize {
        params
            .get(key)
            .and_then(Value::as_u64)
            .map(|value| usize::try_from(value).unwrap_or(cap).min(cap))
            .unwrap_or(default)
    };
    Ok(SearchRequest {
        pattern,
        options: SearchOptions {
            include: globs("include"),
            exclude: globs("exclude"),
            case_sensitive: params
                .get("caseSensitive")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            whole_word: params
                .get("wholeWord")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            mode,
            context_lines: count(
                "contextLines",
                SearchOptions::default().context_lines,
                MAX_CONTEXT_LINES,
            ),
            max_files: count(
                "maxFiles",
                SearchOptions::default().max_files,
                MAX_FILES_CAP,
            ),
            max_matches: count(
                "maxMatches",
                SearchOptions::default().max_matches,
                MAX_MATCHES_CAP,
            ),
            max_file_bytes: SearchOptions::default().max_file_bytes,
        },
    })
}

/// Convert a byte offset inside `line` into a UTF-16 code-unit offset.
///
/// The engine works in bytes; the renderer indexes a JavaScript string, which
/// counts UTF-16 units. Handing the byte offset straight over puts the
/// highlight in the wrong place the moment a line holds anything outside
/// ASCII — one CJK character is three bytes but a single unit.
fn utf16_index(line: &str, byte: usize) -> usize {
    let mut units = 0;
    for (index, ch) in line.char_indices() {
        if index >= byte {
            break;
        }
        units += ch.len_utf16();
    }
    units
}

/// Build the reply: the root the paths are relative to, plus the hits with
/// their ranges in renderer offsets.
///
/// The root is echoed because the renderer shows matches as paths relative to
/// it and opens them by absolute path; without it, two sessions open on two
/// directories would render indistinguishable hits.
fn reply(root: &Path, result: &SearchResult) -> Value {
    let files: Vec<Value> = result
        .files
        .iter()
        .map(|file| {
            let matches: Vec<Value> = file
                .matches
                .iter()
                .map(|line| {
                    let ranges: Vec<Value> = line
                        .ranges
                        .iter()
                        .map(|range| {
                            json!({
                                "start": utf16_index(&line.line_text, range.start),
                                "end": utf16_index(&line.line_text, range.end),
                            })
                        })
                        .collect();
                    json!({
                        "lineNumber": line.line_number,
                        "lineText": line.line_text,
                        "ranges": ranges,
                        "contextBefore": line.context_before,
                        "contextAfter": line.context_after,
                    })
                })
                .collect();
            json!({
                "path": file.path,
                "absolutePath": file.absolute_path,
                "matches": matches,
            })
        })
        .collect();
    json!({
        "root": root.to_string_lossy(),
        "files": files,
        "matchCount": result.match_count,
        "filesScanned": result.files_scanned,
        "truncated": result.truncated,
    })
}

async fn search(root: &Path, params: Value) -> Result<Value, JsonRpcError> {
    let request = parse_request(&params)?;
    let owned_root = root.to_path_buf();
    // An invalid pattern surfaces here, not at parse time: the same string is
    // only a regular expression once the mode says so.
    let result = tokio::task::spawn_blocking(move || {
        search_project(&owned_root, &request.pattern, &request.options)
    })
    .await
    .map_err(|error| rpc_err(1000, format!("search task failed: {error}"), "INTERNAL"))?
    .map_err(|error| rpc_err(1002, error.to_string(), "INVALID_PARAMS"))?;
    Ok(reply(root, &result))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: Value) -> Result<SearchRequest, JsonRpcError> {
        parse_request(&value)
    }

    #[test]
    fn defaults_are_the_engine_defaults() {
        let request = parse(json!({ "query": "needle" })).expect("a bare query is enough");
        assert_eq!(request.pattern, "needle");
        // `SearchOptions` carries no `PartialEq` of its own, so compare the
        // fields the reply depends on one by one.
        let default = SearchOptions::default();
        assert_eq!(request.options.include, default.include);
        assert_eq!(request.options.exclude, default.exclude);
        assert_eq!(request.options.case_sensitive, default.case_sensitive);
        assert_eq!(request.options.whole_word, default.whole_word);
        assert_eq!(request.options.mode, default.mode);
        assert_eq!(request.options.context_lines, default.context_lines);
        assert_eq!(request.options.max_files, default.max_files);
        assert_eq!(request.options.max_matches, default.max_matches);
        assert_eq!(request.options.max_file_bytes, default.max_file_bytes);
        assert_eq!(request.options.mode, QueryMode::Text);
    }

    #[test]
    fn a_blank_query_is_refused() {
        // A still-typing user submits ""; matching every line is never what
        // they meant.
        assert!(parse(json!({ "query": "" })).is_err());
        assert!(parse(json!({ "query": "   " })).is_err());
        assert!(parse(json!({})).is_err());
    }

    #[test]
    fn every_field_is_read_from_camel_case_params() {
        let request = parse(json!({
            "query": "fn main",
            "mode": "regex",
            "caseSensitive": true,
            "wholeWord": true,
            "contextLines": 5,
            "include": ["src/**", " ", ""],
            "exclude": ["**/*.lock"],
            "maxFiles": 12,
            "maxMatches": 34,
        }))
        .expect("a full request parses");
        assert_eq!(request.options.mode, QueryMode::Regex);
        assert!(request.options.case_sensitive);
        assert!(request.options.whole_word);
        assert_eq!(request.options.context_lines, 5);
        // Blank globs are dropped rather than compiled into a never-matching
        // pattern.
        assert_eq!(request.options.include, vec!["src/**".to_string()]);
        assert_eq!(request.options.exclude, vec!["**/*.lock".to_string()]);
        assert_eq!(request.options.max_files, 12);
        assert_eq!(request.options.max_matches, 34);
    }

    #[test]
    fn an_unknown_mode_is_refused_rather_than_silently_text() {
        let error = parse(json!({ "query": "x", "mode": "glob" })).unwrap_err();
        assert!(error.message.contains("unknown search mode"), "{error:?}");
    }

    #[test]
    fn oversized_caps_are_clamped_not_refused() {
        let request = parse(
            json!({ "query": "x", "maxFiles": 999_999, "maxMatches": 999_999, "contextLines": 99 }),
        )
        .expect("a big cap still parses");
        assert_eq!(request.options.max_files, MAX_FILES_CAP);
        assert_eq!(request.options.max_matches, MAX_MATCHES_CAP);
        assert_eq!(request.options.context_lines, MAX_CONTEXT_LINES);
    }

    #[test]
    fn the_reply_puts_the_result_fields_at_the_top_level() {
        // The renderer reads `files`/`matchCount` at the top level; a nested
        // `result` object would leave it with an empty list and no error.
        let result = SearchResult {
            files: Vec::new(),
            match_count: 0,
            files_scanned: 3,
            truncated: false,
        };
        let value = reply(Path::new("C:\\work"), &result);
        assert_eq!(value["root"], json!("C:\\work"));
        assert_eq!(value["filesScanned"], json!(3));
        assert_eq!(value["matchCount"], json!(0));
        assert!(value.get("files").is_some());
        assert!(value.get("result").is_none());
    }

    #[test]
    fn ranges_come_back_in_javascript_offsets_not_bytes() {
        // 中文 is three bytes per character but one UTF-16 unit each, so the
        // byte offset 6 (the start of `cat`) is unit offset 2.
        let line = "中文cat";
        assert_eq!(utf16_index(line, 0), 0);
        assert_eq!(utf16_index(line, 6), 2);
        assert_eq!(utf16_index(line, 9), 5);
        // A character outside the BMP is four bytes but two units.
        assert_eq!(utf16_index("😀x", 4), 2);
        // Past the end clamps to the line length rather than panicking.
        assert_eq!(utf16_index(line, 999), 5);
    }
}
