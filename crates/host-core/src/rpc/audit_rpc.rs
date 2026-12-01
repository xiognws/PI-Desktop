//! `audit.export`: write the audit log to a file the user chose.
//!
//! Validation and the record format live in `crate::audit_export`; this module owns
//! the wire shape and the refusals a caller can act on. The destination must be an
//! absolute path: the host does not guess where a compliance artifact goes, and a
//! relative path would land it somewhere the user never looked.

use serde_json::{json, Value};
use std::path::PathBuf;

use super::{rpc_err, JsonRpcError};
use crate::audit_export::{export, ExportFilter, ExportSummary};
use crate::db::Database;

/// The longest filter list accepted. An export is meant to be broad; a caller that
/// wants forty kinds is doing something the schema does not support.
const MAX_KINDS: usize = 64;

pub fn export_from(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let path = params
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| rpc_err(1002, "path required", "INVALID_ARGUMENT"))?;
    let destination = PathBuf::from(path);
    if !destination.is_absolute() {
        return Err(rpc_err(
            1002,
            "path must be absolute; the host does not choose where the export lands",
            "INVALID_ARGUMENT",
        ));
    }

    let number = |key: &str| -> Result<Option<i64>, JsonRpcError> {
        match params.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(value) => value.as_i64().map(Some).ok_or_else(|| {
                rpc_err(
                    1002,
                    format!("{key} must be an integer"),
                    "INVALID_ARGUMENT",
                )
            }),
        }
    };
    let since_ms = number("sinceMs")?;
    let until_ms = number("untilMs")?;
    if let (Some(since), Some(until)) = (since_ms, until_ms) {
        if since > until {
            return Err(rpc_err(
                1002,
                "sinceMs must not be after untilMs",
                "INVALID_ARGUMENT",
            ));
        }
    }

    let session_id = match params.get("sessionId") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) if !value.trim().is_empty() => Some(value.trim().to_string()),
        Some(_) => {
            return Err(rpc_err(
                1002,
                "sessionId must be a non-empty string",
                "INVALID_ARGUMENT",
            ))
        }
    };

    let kinds = match params.get("kinds") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(values)) => {
            if values.len() > MAX_KINDS {
                return Err(rpc_err(
                    1002,
                    format!("kinds accepts at most {MAX_KINDS} entries"),
                    "INVALID_ARGUMENT",
                ));
            }
            let mut kinds = Vec::with_capacity(values.len());
            for value in values {
                let Some(kind) = value.as_str().map(str::trim).filter(|k| !k.is_empty()) else {
                    return Err(rpc_err(
                        1002,
                        "kinds must contain non-empty strings",
                        "INVALID_ARGUMENT",
                    ));
                };
                if !kinds.iter().any(|seen: &String| seen == kind) {
                    kinds.push(kind.to_string());
                }
            }
            kinds
        }
        Some(_) => {
            return Err(rpc_err(
                1002,
                "kinds must be an array of strings",
                "INVALID_ARGUMENT",
            ))
        }
    };

    let filter = ExportFilter {
        since_ms,
        until_ms,
        session_id,
        kinds,
    };
    let summary: ExportSummary = export(db, &destination, &filter)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?;
    serde_json::to_value(summary)
        .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))
        .map(|value| json!({ "export": value }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    fn state() -> (tempfile::TempDir, Database) {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("audit.sqlite")).unwrap();
        crate::audit::append(
            &db,
            "approval.decided",
            Some("s-1"),
            json!({ "tool": "Bash" }),
        )
        .unwrap();
        (dir, db)
    }

    #[tokio::test]
    async fn export_writes_a_file_and_reports_what_it_wrote() {
        let (dir, db) = state();
        let destination = dir.path().join("out/audit.jsonl");
        let value =
            export_from(&db, &json!({ "path": destination.to_string_lossy() })).expect("export");
        assert_eq!(value["export"]["records"], json!(1));
        assert!(destination.is_file(), "the file exists");
        let text = std::fs::read_to_string(&destination).unwrap();
        assert_eq!(text.lines().count(), 3, "header, record, footer");
    }

    #[tokio::test]
    async fn a_relative_path_is_refused_with_the_reason() {
        let (_dir, db) = state();
        let error = export_from(&db, &json!({ "path": "audit.jsonl" })).expect_err("refused");
        assert_eq!(error.code, 1002);
        assert!(error.message.contains("absolute"), "{}", error.message);
    }

    #[tokio::test]
    async fn a_backwards_window_is_refused() {
        let (_dir, db) = state();
        let dir = tempfile::tempdir().unwrap();
        let error = export_from(
            &db,
            &json!({
                "path": dir.path().join("a.jsonl").to_string_lossy(),
                "sinceMs": 10,
                "untilMs": 5,
            }),
        )
        .expect_err("refused");
        assert!(error.message.contains("sinceMs"), "{}", error.message);
    }

    #[tokio::test]
    async fn filters_reach_the_exporter() {
        let (dir, db) = state();
        let destination = dir.path().join("filtered.jsonl");
        let value = export_from(
            &db,
            &json!({
                "path": destination.to_string_lossy(),
                "sessionId": "s-1",
                "kinds": ["approval.decided"],
            }),
        )
        .expect("export");
        assert_eq!(value["export"]["records"], json!(1));

        let other = dir.path().join("empty.jsonl");
        let value = export_from(
            &db,
            &json!({ "path": other.to_string_lossy(), "sessionId": "nobody" }),
        )
        .expect("export");
        assert_eq!(value["export"]["records"], json!(0));
    }
}
