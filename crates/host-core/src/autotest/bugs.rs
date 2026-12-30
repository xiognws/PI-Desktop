//! The bug list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/workflow/bugs` (ADR 0413
//! step B): the project's merged tickets — a bug is one ticket across runs, so
//! "in this project" means at least one occurrence whose run belongs to the
//! project — newest `last_seen_at` first, with the route's optional `status`
//! filter (validated against the same four states) and its `limit` (default
//! 100, clamped to 1..=500). Rows carry the engine's defaults: `occurrences` 1,
//! `last_run_id` falling back to `run_id`, `last_seen_at` to `created_at`, and
//! `signature` as an empty string.

use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_project, ReadError};

/// The four states a bug can be in; anything else is refused rather than
/// silently parking a ticket where nothing queries it.
const BUG_STATUSES: [&str; 4] = ["open", "fixed", "verified", "wontfix"];
const DEFAULT_LIMIT: i64 = 100;

/// A bug belongs to this project if one occurrence points at one of its workflow
/// runs — or at an execution (`execution:<id>`), the ticket filed from a triage
/// decision, which has no workflow run at all. The engine's gate is the same;
/// without the second branch the desktop shell hides the tickets the engine
/// shows, and refuses to move their status.
const BUG_IN_PROJECT: &str =
    " EXISTS (SELECT 1 FROM bug_occurrences o WHERE o.bug_id = b.id AND ( \
     o.run_id LIKE 'execution:%' OR EXISTS (SELECT 1 FROM workflow_runs r \
     WHERE r.id = o.run_id AND r.project_id = ?1)))";

/// Fill the defaults the engine's row mapper applies.
fn with_defaults(mut bug: Value) -> Value {
    let Value::Object(ref mut map) = bug else {
        return bug;
    };
    let present = |map: &serde_json::Map<String, Value>, key: &str| matches!(map.get(key), Some(value) if !value.is_null());
    if !present(map, "occurrences") {
        map.insert("occurrences".to_string(), Value::from(1));
    }
    if !present(map, "last_run_id") {
        let run_id = map.get("run_id").cloned().unwrap_or(Value::Null);
        map.insert("last_run_id".to_string(), run_id);
    }
    if !present(map, "last_seen_at") {
        let created = map.get("created_at").cloned().unwrap_or(Value::Null);
        map.insert("last_seen_at".to_string(), created);
    }
    if !present(map, "signature") {
        map.insert("signature".to_string(), Value::from(""));
    }
    bug
}

pub fn list(
    data_dir: &Path,
    project_id: &str,
    status: Option<&str>,
    limit: Option<i64>,
) -> Result<Value, ReadError> {
    let status = status.filter(|value| !value.is_empty());
    if let Some(value) = status {
        if !BUG_STATUSES.contains(&value) {
            return Err(ReadError::Invalid(format!("非法缺陷状态: {value}")));
        }
    }
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, 500);
    let envelope = |bugs: Vec<Value>| {
        let summary = match status {
            Some(value) => format!("{} 条缺陷单（{value}）", bugs.len()),
            None => format!("{} 条缺陷单", bugs.len()),
        };
        json!({
            "ok": true,
            "summary": summary,
            "data": { "bugs": bugs, "total": bugs.len() },
        })
    };

    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(envelope(Vec::new()));
    };
    // The engine's BUG_COLUMNS_SELECT + BUG_IN_PROJECT, with the filter and the
    // limit bound as parameters.
    let mut sql = format!(
        "SELECT b.id, b.run_id, b.script_name, b.case_id, b.title, b.severity, b.status, \
                b.error_type, b.summary, b.repro, b.created_at, b.occurrences, b.last_run_id, \
                b.last_seen_at, b.signature \
         FROM bugs b \
         WHERE {BUG_IN_PROJECT}",
    );
    let mut values: Vec<rusqlite::types::Value> = vec![project_id.to_string().into()];
    if let Some(value) = status {
        sql.push_str(" AND b.status = ?");
        values.push(value.to_string().into());
    }
    sql.push_str(" ORDER BY b.last_seen_at DESC, b.created_at DESC LIMIT ?");
    values.push(limit.into());

    let rows = autotest_db::rows::query_rows(&conn, &sql, rusqlite::params_from_iter(values))
        .map_err(|error| ReadError::Internal(format!("bugs: {error}")))?;
    Ok(envelope(rows.into_iter().map(with_defaults).collect()))
}

// ---------------------------------------------------------------------------
// Writes (ADR 0413 step D3)
//
// The engine's `PATCH /workflow/bugs/{id}` and `POST /workflow/bugs/status`.
// A bug is one ticket across runs, so "in this project" means at least one
// occurrence whose run belongs to the project — the same existence test the
// list uses. A typo in a status is refused instead of parking the ticket in a
// state nothing queries by.
// ---------------------------------------------------------------------------

fn stamp_now() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

fn bug_in_project(
    conn: &rusqlite::Connection,
    bug_id: &str,
    project_id: &str,
) -> Result<bool, ReadError> {
    let gate = BUG_IN_PROJECT.replace("?1", "?2");
    let sql = format!("SELECT 1 FROM bugs b WHERE b.id = ?1 AND {gate}");
    let found: Option<i64> = conn
        .query_row(&sql, rusqlite::params![bug_id, project_id], |row| {
            row.get(0)
        })
        .ok();
    Ok(found.is_some())
}

fn apply_status(
    conn: &rusqlite::Connection,
    bug_id: &str,
    status: &str,
) -> Result<bool, ReadError> {
    if !BUG_STATUSES.contains(&status) {
        return Err(ReadError::Invalid(format!("非法缺陷状态: {status}")));
    }
    let found: Option<i64> = conn
        .query_row("SELECT 1 FROM bugs WHERE id = ?1", [bug_id], |row| {
            row.get(0)
        })
        .ok();
    if found.is_none() {
        return Ok(false);
    }
    conn.execute(
        "UPDATE bugs SET status = ?1, last_seen_at = ?2 WHERE id = ?3",
        rusqlite::params![status, stamp_now(), bug_id],
    )
    .map_err(|error| ReadError::Internal(format!("bugs update: {error}")))?;
    Ok(true)
}

/// `PATCH /workflow/bugs/{bug_id}`
pub fn update_status(
    data_dir: &Path,
    project_id: &str,
    bug_id: &str,
    status: &str,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    if !bug_in_project(&conn, bug_id, project_id)? {
        return Err(ReadError::NotFound(format!(
            "项目里没有这条缺陷单: {bug_id}"
        )));
    }
    apply_status(&conn, bug_id, status)?;
    Ok(json!({
        "ok": true,
        "summary": format!("{bug_id} → {status}"),
        "data": { "bug_id": bug_id, "status": status },
    }))
}

/// `POST /workflow/bugs/status` — batch transition, reported per ticket so one
/// missing ticket or illegal status does not roll back the ones that worked.
pub fn update_status_batch(
    data_dir: &Path,
    project_id: &str,
    status: &str,
    ids: &[String],
) -> Result<Value, ReadError> {
    let ids: Vec<String> = ids
        .iter()
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect();
    if ids.is_empty() {
        return Err(ReadError::Invalid("ids 不能为空".to_string()));
    }
    if ids.len() > 200 {
        return Err(ReadError::Invalid("一次最多改 200 张缺陷单".to_string()));
    }
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let mut updated: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for bug_id in &ids {
        if !bug_in_project(&conn, bug_id, project_id)? {
            failed.push(json!({ "id": bug_id, "reason": "项目里没有这条缺陷单" }));
            continue;
        }
        match apply_status(&conn, bug_id, status) {
            Ok(_) => updated.push(bug_id.clone()),
            Err(error) => failed.push(json!({ "id": bug_id, "reason": error.to_string() })),
        }
    }
    let mut summary = format!("{} 张缺陷单 → {status}", updated.len());
    if !failed.is_empty() {
        summary.push_str(&format!("，{} 张失败", failed.len()));
    }
    Ok(json!({
        "ok": true,
        "summary": summary,
        "data": { "updated": updated, "failed": failed, "status": status },
    }))
}
