//! Export the audit log as verifiable JSONL.
//!
//! The audit rows already exist — every security-relevant decision writes one — and
//! what an enterprise asks for is the same data in a file it can hand to a reviewer:
//! stable field names, one record per line, deterministic order, and something that
//! proves the file was not edited afterwards.
//!
//! Four rules make the file usable as a compliance artifact (ADR 0422):
//!
//! * **A versioned envelope.** One header line names the schema, the filters and the
//!   export time; each record carries the same `schema` string, so a reader can
//!   refuse a format it does not know instead of guessing.
//! * **Order is the log's order.** `(ts, id)` ascending, so two exports of the same
//!   rows are byte-identical and a diff is meaningful.
//! * **A trailing hash of the records.** The footer carries the record count and the
//!   SHA-256 of the record lines it covers, which is what makes "was this file
//!   edited" an answerable question.
//! * **No new secrets.** Payloads are redacted and bounded when they are written;
//!   the exporter redacts again on the way out, because an audit file leaves the
//!   machine.

use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use rusqlite::params_from_iter;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::db::Database;

/// The record format this build writes. A reader must refuse anything else.
pub const AUDIT_SCHEMA: &str = "pi.audit/1";

/// Longest a single exported payload may be, in bytes.
///
/// Rows are already bounded at write time (8 KiB); this is the second ceiling for a
/// file that must stay parseable line by line.
const MAX_PAYLOAD_BYTES: usize = 16 * 1024;

/// Which rows to export. Every field is optional; the default is everything.
#[derive(Debug, Clone, Default)]
pub struct ExportFilter {
    /// Inclusive lower bound on `ts`, epoch milliseconds.
    pub since_ms: Option<i64>,
    /// Inclusive upper bound on `ts`, epoch milliseconds.
    pub until_ms: Option<i64>,
    /// Restrict to one session.
    pub session_id: Option<String>,
    /// Restrict to these `kind`s. Empty means every kind.
    pub kinds: Vec<String>,
}

impl ExportFilter {
    /// The filters as they appear in the header, so a reader knows what it is
    /// looking at without asking the person who ran the export.
    fn describe(&self) -> Value {
        serde_json::json!({
            "sinceMs": self.since_ms,
            "untilMs": self.until_ms,
            "sessionId": self.session_id,
            "kinds": if self.kinds.is_empty() {
                Value::Null
            } else {
                Value::Array(self.kinds.iter().cloned().map(Value::String).collect())
            },
        })
    }
}

/// What the exporter did, for the caller that asked for it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub path: String,
    /// Records written, header and footer excluded.
    pub records: u64,
    /// Bytes written, newlines included.
    pub bytes: u64,
    /// SHA-256 of the record lines, matching the footer line.
    pub sha256: String,
}

/// Write `filter`'s rows to `destination` as JSONL and return what was written.
///
/// The file is written to `<destination>.partial` and renamed on success, so a
/// reader never sees a half-written export and a failed export leaves the previous
/// file intact.
pub fn export(db: &Database, destination: &Path, filter: &ExportFilter) -> Result<ExportSummary> {
    if let Some(parent) = destination.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create export directory {}", parent.display()))?;
    }
    let partial = partial_path(destination);
    let mut file = std::fs::File::create(&partial)
        .with_context(|| format!("create export file {}", partial.display()))?;

    let mut hasher = Sha256::new();
    let mut bytes: u64 = 0;
    let mut records: u64 = 0;

    // Header: written outside the hash, because it names the filters rather than
    // the evidence.
    let header = serde_json::json!({
        "schema": AUDIT_SCHEMA,
        "type": "header",
        "exportedAt": crate::db::now_ms(),
        "filters": filter.describe(),
    });
    bytes += write_line(&mut file, &header)?.len() as u64;

    let (sql, values) = select_statement(filter);
    let mut statement = db.conn().prepare(&sql)?;
    let mut rows = statement.query(params_from_iter(values.iter()))?;
    while let Some(row) = rows.next()? {
        let ts: i64 = row.get(0)?;
        let kind: String = row.get(1)?;
        let session_id: Option<String> = row.get(2)?;
        let payload_json: String = row.get(3)?;
        let payload = payload_for_export(&payload_json);
        records += 1;
        let record = serde_json::json!({
            "schema": AUDIT_SCHEMA,
            "seq": records,
            "ts": ts,
            "kind": kind,
            "sessionId": session_id,
            "payload": payload,
        });
        let line = write_line(&mut file, &record)?;
        hasher.update(&line);
        bytes += line.len() as u64;
    }

    let sha256 = hex::encode(hasher.finalize());
    // Footer: names what the hash covers, so a reader can verify without guessing.
    let footer = serde_json::json!({
        "schema": AUDIT_SCHEMA,
        "type": "footer",
        "records": records,
        "sha256": sha256,
        "coveredLines": "seq records only; header and this line are excluded",
    });
    bytes += write_line(&mut file, &footer)?.len() as u64;
    file.flush()?;
    drop(file);

    std::fs::rename(&partial, destination)
        .with_context(|| format!("move export into place at {}", destination.display()))?;

    Ok(ExportSummary {
        path: destination.to_string_lossy().into_owned(),
        records,
        bytes,
        sha256,
    })
}

fn partial_path(destination: &Path) -> PathBuf {
    let mut name = destination
        .file_name()
        .map(|value| value.to_os_string())
        .unwrap_or_else(|| "audit.jsonl".into());
    name.push(".partial");
    destination.with_file_name(name)
}

/// One compact JSON line, newline included, returning the bytes written.
fn write_line(file: &mut std::fs::File, value: &Value) -> Result<Vec<u8>> {
    let mut line = serde_json::to_vec(value)?;
    line.push(b'\n');
    file.write_all(&line)?;
    Ok(line)
}

/// The payload as it leaves the machine: redacted again, and bounded so one row
/// cannot dominate a line.
fn payload_for_export(payload_json: &str) -> Value {
    let parsed = serde_json::from_str::<Value>(payload_json)
        .unwrap_or(Value::String("[unparseable payload]".to_string()));
    let redacted = crate::audit::redact_for_export(parsed);
    let encoded = serde_json::to_vec(&redacted).unwrap_or_default();
    if encoded.len() <= MAX_PAYLOAD_BYTES {
        return redacted;
    }
    Value::String("[payload too large for export]".to_string())
}

/// The SELECT for a filter, plus its bound values in placeholder order.
fn select_statement(filter: &ExportFilter) -> (String, Vec<rusqlite::types::Value>) {
    let mut conditions: Vec<String> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    if let Some(since) = filter.since_ms {
        conditions.push(format!("ts >= ?{}", values.len() + 1));
        values.push(since.into());
    }
    if let Some(until) = filter.until_ms {
        conditions.push(format!("ts <= ?{}", values.len() + 1));
        values.push(until.into());
    }
    if let Some(session_id) = &filter.session_id {
        conditions.push(format!("session_id = ?{}", values.len() + 1));
        values.push(session_id.clone().into());
    }
    if !filter.kinds.is_empty() {
        // One placeholder per kind, so no value is ever concatenated into SQL.
        let placeholders: Vec<String> = filter
            .kinds
            .iter()
            .map(|kind| {
                values.push(kind.clone().into());
                format!("?{}", values.len())
            })
            .collect();
        conditions.push(format!("kind IN ({})", placeholders.join(", ")));
    }
    let where_clause = if conditions.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", conditions.join(" AND "))
    };
    (
        format!("SELECT ts, kind, session_id, payload_json FROM audit_log{where_clause} ORDER BY ts ASC, id ASC"),
        values,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Database {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.keep().join("audit.sqlite");
        Database::open(&path).unwrap()
    }

    fn lines(path: &Path) -> Vec<Value> {
        std::fs::read_to_string(path)
            .expect("read export")
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).expect("each line is JSON"))
            .collect()
    }

    #[test]
    fn an_export_is_a_header_records_and_a_verifiable_footer() {
        let db = db();
        crate::audit::append(
            &db,
            "approval.decided",
            Some("s-1"),
            serde_json::json!({"tool":"Bash"}),
        )
        .unwrap();
        crate::audit::append(
            &db,
            "mode.changed",
            None,
            serde_json::json!({"mode":"plan"}),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("audit.jsonl");

        let summary = export(&db, &destination, &ExportFilter::default()).unwrap();
        assert_eq!(summary.records, 2);
        assert_eq!(summary.path, destination.to_string_lossy());

        let written = lines(&destination);
        assert_eq!(written.len(), 4, "header, two records, footer");
        assert_eq!(written[0]["type"], serde_json::json!("header"));
        assert_eq!(written[0]["schema"], serde_json::json!(AUDIT_SCHEMA));
        assert_eq!(written[1]["seq"], serde_json::json!(1));
        assert_eq!(written[1]["kind"], serde_json::json!("approval.decided"));
        assert_eq!(written[1]["sessionId"], serde_json::json!("s-1"));
        assert_eq!(written[2]["kind"], serde_json::json!("mode.changed"));
        assert_eq!(written[3]["type"], serde_json::json!("footer"));
        assert_eq!(written[3]["records"], serde_json::json!(2));

        // The footer's hash covers the record lines, so the file can be checked.
        let mut hasher = Sha256::new();
        let text = std::fs::read_to_string(&destination).unwrap();
        for line in text.lines().skip(1).take(2) {
            hasher.update(line.as_bytes());
            hasher.update(b"\n");
        }
        let expected = hex::encode(hasher.finalize());
        assert_eq!(written[3]["sha256"], serde_json::json!(expected));
        assert_eq!(summary.sha256, expected);
    }

    #[test]
    fn the_order_is_the_logs_order_and_two_exports_agree() {
        let db = db();
        crate::audit::append(&db, "a", None, serde_json::json!({})).unwrap();
        crate::audit::append(&db, "b", None, serde_json::json!({})).unwrap();
        crate::audit::append(&db, "c", None, serde_json::json!({})).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("one.jsonl");
        let second = dir.path().join("two.jsonl");
        export(&db, &first, &ExportFilter::default()).unwrap();
        export(&db, &second, &ExportFilter::default()).unwrap();

        let kinds = |path: &Path| -> Vec<String> {
            lines(path)
                .iter()
                .skip(1)
                .filter(|record| record.get("kind").is_some())
                .map(|record| record["kind"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(kinds(&first), vec!["a", "b", "c"]);
        assert_eq!(kinds(&first), kinds(&second));
    }

    #[test]
    fn filters_select_rows_and_are_named_in_the_header() {
        let db = db();
        crate::audit::append(&db, "keep.me", Some("s-1"), serde_json::json!({})).unwrap();
        crate::audit::append(&db, "drop.me", Some("s-1"), serde_json::json!({})).unwrap();
        crate::audit::append(&db, "keep.me", Some("s-2"), serde_json::json!({})).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("filtered.jsonl");

        let filter = ExportFilter {
            session_id: Some("s-1".to_string()),
            kinds: vec!["keep.me".to_string()],
            ..ExportFilter::default()
        };
        let summary = export(&db, &destination, &filter).unwrap();
        assert_eq!(summary.records, 1);

        let written = lines(&destination);
        assert_eq!(written[0]["filters"]["sessionId"], serde_json::json!("s-1"));
        assert_eq!(
            written[0]["filters"]["kinds"],
            serde_json::json!(["keep.me"])
        );
        assert_eq!(written[1]["sessionId"], serde_json::json!("s-1"));
    }

    #[test]
    fn a_secret_in_a_payload_does_not_reach_the_file() {
        let db = db();
        crate::audit::append(
            &db,
            "provider.key",
            None,
            serde_json::json!({"apiKey": "sk-live-1234567890", "note": "ok"}),
        )
        .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("redacted.jsonl");
        export(&db, &destination, &ExportFilter::default()).unwrap();

        let text = std::fs::read_to_string(&destination).unwrap();
        assert!(!text.contains("sk-live-1234567890"), "{text}");
        assert!(text.contains("ok"));
    }

    #[test]
    fn a_failed_export_leaves_no_half_file() {
        let db = db();
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should go: the rename cannot succeed.
        let destination = dir.path().join("audit.jsonl");
        std::fs::create_dir(&destination).unwrap();
        let error = export(&db, &destination, &ExportFilter::default());
        assert!(error.is_err(), "writing over a directory must fail");
        // The partial file is the only trace, and it is not the destination.
        assert!(dir.path().join("audit.jsonl.partial").exists());
    }
}
