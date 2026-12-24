//! Reading a stored tool result back by reference.
//!
//! The provider view is deliberately lossy: `packages/agent-runtime`'s
//! `tool-result-elision.ts` replaces a stale result with a one-line marker,
//! `tool-result-bounding.ts` replaces an oversized one with a preview, and
//! compaction replaces whole turns with a summary. The transcript keeps every
//! full result, so the loss is only in what the model currently sees — but
//! nothing could hand it back until this module existed. "Look at that build
//! log again" meant running the command again, which for a migration or a
//! deploy is not the same thing.
//!
//! This module resolves the reference the model already has: the `callId` it saw
//! in the elision or bounding marker, scoped to the session it is running in.
//! It reads the canonical transcript (not the display projection, which caps
//! block values), finds that call's stored result, and returns one page of it
//! at a time so a 50 MB log costs one page rather than one context window.
//!
//! What it will not do: read another session's transcript, invent a result for
//! a call that never returned one, or page past the end silently.

use serde::Serialize;
use serde_json::Value;

use crate::db::Database;
use crate::sessions;
use crate::transcripts::{self, MessageRecord};

/// A page a caller gets without asking for a size. Matches the provider-facing
/// preview budget, so one page is a normal tool result, not a context event.
pub const DEFAULT_PAGE_CHARS: usize = 8_000;

/// Upper bound for one page. A caller that wants more pages can ask again; the
/// bound exists so one call cannot pull a whole build log into a request.
pub const MAX_PAGE_CHARS: usize = 200_000;

/// Why a reference could not be resolved. Each variant is a different answer to
/// the model: a wrong session means it asked in the wrong place, an unknown call
/// means it made the id up or the call was never recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadbackError {
    SessionNotFound,
    CallNotFound,
    CallHasNoResult { status: String },
    OffsetPastEnd { chars: usize },
    Store(String),
}

impl std::fmt::Display for ReadbackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SessionNotFound => write!(f, "session not found"),
            Self::CallNotFound => write!(
                f,
                "no tool call with that callId in this session (ids are session-scoped)"
            ),
            Self::CallHasNoResult { status } => {
                write!(
                    f,
                    "that tool call is recorded with status `{status}` and no result body"
                )
            }
            Self::OffsetPastEnd { chars } => write!(
                f,
                "offset is past the end: the stored result is {chars} characters"
            ),
            Self::Store(message) => write!(f, "could not read the transcript: {message}"),
        }
    }
}

/// One page of a stored result, plus what a caller needs to ask for the next.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResultPage {
    pub call_id: String,
    pub tool_name: Option<String>,
    pub status: Option<String>,
    /// Characters in the whole stored result, not in this page.
    pub chars: usize,
    pub offset: usize,
    pub next_offset: usize,
    /// True when this page ends before the result does.
    pub truncated: bool,
    pub text: String,
}

const NO_RESULT_STATUS: &str = "unknown";

/// The result body of one tool block, as text.
///
/// Runtime tool results arrive as `{ content, details }` where `content` is a
/// provider content array (`[{ type: "text", text }]`), a bare string, or an
/// older `{ content, truncated }` wrapper. All are handled, and anything else
/// is serialized as JSON rather than dropped — an unreadable body is still
/// evidence.
pub fn result_text(result: &Value) -> String {
    match result {
        Value::String(text) => text.clone(),
        Value::Object(object) => match object.get("content") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Array(blocks)) => {
                let parts: Vec<&str> = blocks
                    .iter()
                    .filter_map(|block| match block {
                        Value::String(text) => Some(text.as_str()),
                        Value::Object(fields) => fields.get("text").and_then(Value::as_str),
                        _ => None,
                    })
                    .collect();
                if parts.is_empty() {
                    serde_json::to_string_pretty(result).unwrap_or_else(|_| result.to_string())
                } else {
                    parts.join("\n")
                }
            }
            _ => serde_json::to_string_pretty(result).unwrap_or_else(|_| result.to_string()),
        },
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn block_call_id(block: &Value) -> Option<&str> {
    block
        .get("callId")
        .or_else(|| block.get("id"))
        .and_then(Value::as_str)
}

fn block_status(block: &Value) -> Option<String> {
    block
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn block_tool_name(block: &Value, record: &MessageRecord) -> Option<String> {
    block
        .get("name")
        .or_else(|| block.get("toolName"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| record.tool_name.clone())
}

fn find_call<'a>(record: &'a MessageRecord, call_id: &str) -> Option<&'a Value> {
    record
        .blocks
        .as_array()?
        .iter()
        .find(|block| block_call_id(block) == Some(call_id))
}

fn clamp_page_limit(limit: usize) -> usize {
    if limit == 0 {
        DEFAULT_PAGE_CHARS
    } else {
        limit.min(MAX_PAGE_CHARS)
    }
}

/// Reads one page of the result stored for `call_id` in `session_id`.
///
/// `offset` is a character offset, not a byte offset: transcripts carry CJK text
/// and cutting mid-codepoint would produce a page the model cannot read.
pub fn read_tool_result(
    db: &Database,
    session_id: &str,
    call_id: &str,
    offset: usize,
    limit: usize,
) -> Result<ToolResultPage, ReadbackError> {
    let exists = sessions::session_exists(db, session_id)
        .map_err(|error| ReadbackError::Store(error.to_string()))?;
    if !exists {
        return Err(ReadbackError::SessionNotFound);
    }

    let data_dir = db.data_dir();
    let record = match transcripts::layout::with_layout_recovery(data_dir, session_id, |layout| {
        transcripts::read_tool_call(data_dir, session_id, layout, call_id)
    }) {
        Ok(record) => record,
        // A session with no transcript file yet owns no calls at all.
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) =>
        {
            None
        }
        Err(error) => return Err(ReadbackError::Store(error.to_string())),
    };
    let record = record.ok_or(ReadbackError::CallNotFound)?;

    // `read_tool_call` matches any tool row block carrying the id; locate that
    // exact block now so a multi-call row cannot answer with another call's body.
    let block = find_call(&record, call_id).ok_or(ReadbackError::CallNotFound)?;
    let text = match block.get("result") {
        Some(result) if !result.is_null() => result_text(result),
        _ => {
            return Err(ReadbackError::CallHasNoResult {
                status: block_status(block).unwrap_or_else(|| NO_RESULT_STATUS.to_string()),
            });
        }
    };

    let chars = text.chars().count();
    if offset > chars {
        return Err(ReadbackError::OffsetPastEnd { chars });
    }
    let limit = clamp_page_limit(limit);
    let page: String = text.chars().skip(offset).take(limit).collect();
    let next_offset = offset + page.chars().count();

    Ok(ToolResultPage {
        call_id: call_id.to_string(),
        tool_name: block_tool_name(block, &record),
        status: block_status(block),
        chars,
        offset,
        next_offset,
        truncated: next_offset < chars,
        text: page,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use uuid::Uuid;

    fn test_db() -> Database {
        let dir = std::env::temp_dir().join(format!("pi-readback-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open_in_dir(&dir).unwrap()
    }

    /// Appends one recorded tool call. `body` of `None` is a call that ended
    /// without a result payload, which the reader must report rather than page.
    fn append_tool_call(
        db: &Database,
        session_id: &str,
        call_id: &str,
        body: Option<&str>,
        status: &str,
    ) {
        let message: sessions::UiMessage = serde_json::from_value(json!({
            "id": format!("m-{call_id}"),
            "role": "tool",
            "content": "",
            "createdAt": "2025-05-01T00:00:00Z",
            "toolName": "Bash",
            "toolCallId": call_id,
            "toolStatus": status,
            "toolResult": body.map(|text| json!({
                "content": [{ "type": "text", "text": text }],
                "details": {},
            })),
        }))
        .expect("a tool message fixture must deserialize into UiMessage");
        sessions::append_message(db, session_id, &message, None).unwrap();
    }

    /// A session holding one finished tool call whose result is `body`.
    fn session_with_result(db: &Database, call_id: &str, body: &str, status: &str) -> String {
        let session = sessions::create_session(db, None, None, None, None, None).unwrap();
        append_tool_call(db, &session.id, call_id, Some(body), status);
        session.id
    }

    #[test]
    fn a_page_carries_the_stored_body_and_where_the_next_one_starts() {
        let db = test_db();
        let session_id = session_with_result(&db, "call-1", "0123456789", "success");

        let first = read_tool_result(&db, &session_id, "call-1", 0, 4).unwrap();
        assert_eq!(first.text, "0123");
        assert_eq!(first.chars, 10);
        assert_eq!(first.next_offset, 4);
        assert!(first.truncated);
        assert_eq!(first.tool_name.as_deref(), Some("Bash"));
        assert_eq!(first.status.as_deref(), Some("success"));

        let last = read_tool_result(&db, &session_id, "call-1", first.next_offset, 100).unwrap();
        assert_eq!(last.text, "456789");
        assert_eq!(last.next_offset, 10);
        assert!(
            !last.truncated,
            "the final page must say so, not look truncated"
        );
    }

    #[test]
    fn offsets_count_characters_so_cjk_text_is_never_cut_mid_codepoint() {
        let db = test_db();
        let session_id = session_with_result(&db, "call-cjk", "构建成功，耗时 12 秒", "success");
        let page = read_tool_result(&db, &session_id, "call-cjk", 0, 4).unwrap();
        assert_eq!(page.text, "构建成功");
        assert_eq!(page.next_offset, 4);
        assert!(page.text.chars().count() == 4);
    }

    #[test]
    fn a_zero_limit_falls_back_to_the_default_page_and_a_huge_one_is_capped() {
        let db = test_db();
        let body = "x".repeat(MAX_PAGE_CHARS + 100);
        let session_id = session_with_result(&db, "call-big", &body, "success");

        let default_page = read_tool_result(&db, &session_id, "call-big", 0, 0).unwrap();
        assert_eq!(default_page.text.chars().count(), DEFAULT_PAGE_CHARS);

        let capped = read_tool_result(&db, &session_id, "call-big", 0, usize::MAX).unwrap();
        assert_eq!(capped.text.chars().count(), MAX_PAGE_CHARS);
        assert!(capped.truncated);
    }

    #[test]
    fn another_session_cannot_resolve_a_call_id_it_does_not_own() {
        let db = test_db();
        let owner = session_with_result(&db, "call-owner", "secret", "success");
        let other = sessions::create_session(&db, None, None, None, None, None).unwrap();

        assert_eq!(
            read_tool_result(&db, &other.id, "call-owner", 0, 100).unwrap_err(),
            ReadbackError::CallNotFound,
            "a callId is session-scoped; another session must not read it"
        );
        // The owner still can.
        assert_eq!(
            read_tool_result(&db, &owner, "call-owner", 0, 100)
                .unwrap()
                .text,
            "secret"
        );
    }

    #[test]
    fn an_unknown_session_and_an_unknown_call_are_different_answers() {
        let db = test_db();
        let session_id = session_with_result(&db, "call-1", "body", "success");

        assert_eq!(
            read_tool_result(&db, "session-that-does-not-exist", "call-1", 0, 10).unwrap_err(),
            ReadbackError::SessionNotFound
        );
        assert_eq!(
            read_tool_result(&db, &session_id, "call-made-up", 0, 10).unwrap_err(),
            ReadbackError::CallNotFound
        );
    }

    #[test]
    fn a_call_that_never_produced_a_body_says_so_instead_of_returning_empty_text() {
        let db = test_db();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        append_tool_call(&db, &session.id, "call-pending", None, "cancelled");

        match read_tool_result(&db, &session.id, "call-pending", 0, 10) {
            Err(ReadbackError::CallHasNoResult { status }) => assert_eq!(status, "cancelled"),
            other => panic!("expected CallHasNoResult, got {other:?}"),
        }
    }

    #[test]
    fn a_page_past_the_end_is_refused_rather_than_silently_short() {
        let db = test_db();
        let session_id = session_with_result(&db, "call-1", "short", "success");
        match read_tool_result(&db, &session_id, "call-1", 6, 10) {
            Err(ReadbackError::OffsetPastEnd { chars }) => assert_eq!(chars, 5),
            other => panic!("expected OffsetPastEnd, got {other:?}"),
        }
        // Exactly at the end is a legal, empty tail page.
        let tail = read_tool_result(&db, &session_id, "call-1", 5, 10).unwrap();
        assert_eq!(tail.text, "");
        assert!(!tail.truncated);
    }

    #[test]
    fn result_text_understands_runtime_content_arrays_and_plain_wrappers() {
        assert_eq!(result_text(&json!({ "content": "plain" })), "plain");
        assert_eq!(
            result_text(&json!({
                "content": [
                    { "type": "text", "text": "first" },
                    { "type": "image", "data": "ignored" },
                    { "type": "text", "text": "second" },
                ],
            })),
            "first\nsecond"
        );
        assert!(result_text(&json!({
            "content": [{ "type": "image", "data": "only-image" }],
        }))
        .contains("only-image"));
    }
}
