//! `PUT /api/projects/{id}/executions/{execution_id}/verdict` — the triage
//! decision for a failed execution.
//!
//! A red execution says *that* it failed and nothing about *why*: the answer
//! (product defect, automation defect, environment, not a defect) lived in
//! someone's head and in a chat message. This route stores it, keyed by
//! execution; the read paths attach it to the list and detail rows
//! (`autotest_db::verdicts::attach`), so the decision shows up where the
//! failure is read.
//!
//! The write stays on the engine's route for now, the same stage the cancel and
//! plan-fire writes are at — moving it onto the host write channel (ADR 0413
//! step D) is a separate, later change.

use std::sync::Arc;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde_json::{json, Value};

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::project;
use crate::state::AppState;

/// `PUT /api/projects/{id}/executions/{execution_id}/verdict`
///
/// Body: `{ "kind": "product_bug" | "automation_bug" | "environment" |
/// "not_a_defect", "note": "…" }`. An empty `kind` clears the decision —
/// "撤销归因" is the same route with nothing chosen, so there is no second
/// endpoint to keep in step.
pub async fn set_verdict(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, execution_id)): UrlPath<(String, u32)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let paths = state.paths();
    project::require_project(&paths.workspace, &project_id)?;
    let db_path = paths.project_db(&project_id)?;
    if !db_path.exists() {
        return Err(ApiError::not_found("项目数据库不存在"));
    }
    let conn = db::open(&db_path)?;
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM executions WHERE id = ?1",
            [execution_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Err(ApiError::not_found("执行记录不存在"));
    }
    let execution_key = i64::from(execution_id);
    // A project whose database was prepared by an older build has no verdict
    // table yet; creating it here is what makes the route work on that file
    // without asking the user to touch anything.
    autotest_db::verdicts::ensure(&conn)?;

    let kind = body
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if kind.is_empty() {
        autotest_db::verdicts::clear(&conn, execution_key)?;
        return Ok(Json(
            json!({ "execution_id": execution_id, "verdict": null }),
        ));
    }
    if !autotest_db::verdicts::is_known_kind(&kind) {
        return Err(ApiError::bad_request(format!(
            "未知的失败归因：{kind}（可选：{}）",
            autotest_db::verdicts::KINDS.join(" / ")
        )));
    }
    let note = body
        .get("note")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let note_chars = note.chars().count();
    if note_chars > autotest_db::verdicts::MAX_NOTE_CHARS {
        return Err(ApiError::bad_request(format!(
            "备注最多 {} 字，收到 {note_chars} 字",
            autotest_db::verdicts::MAX_NOTE_CHARS
        )));
    }

    // The case the execution ran is recorded next to the decision so a later
    // case-level rollup does not have to replay the event stream to find it.
    let case_id: String = conn
        .query_row(
            "SELECT case_id FROM execution_cases WHERE execution_id = ?1 ORDER BY id LIMIT 1",
            [execution_id],
            |row| row.get(0),
        )
        .unwrap_or_default();
    autotest_db::verdicts::save(&conn, execution_key, &case_id, &kind, &note)?;
    let mut verdicts = autotest_db::verdicts::by_execution(&conn);
    let saved = verdicts.remove(&execution_key).unwrap_or(Value::Null);
    Ok(Json(
        json!({ "execution_id": execution_id, "verdict": saved }),
    ))
}

/// `POST /api/projects/{id}/executions/{execution_id}/defect` — file the defect
/// a triage decision asked for.
///
/// Only a failure filed as 产品缺陷 can become a ticket: the route refuses the
/// other kinds instead of guessing what the caller meant, and an execution that
/// already carries a ticket answers with that ticket (`created: false`) rather
/// than filing a second one — forgetting the click must not double the queue.
/// The ticket merges by (script, case), so the same case failing again lands on
/// the same bug rather than a new one per red day.
pub async fn file_defect(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, execution_id)): UrlPath<(String, u32)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let db_path = crate::api::executions::project_db_or_create(&state, &project_id)?;
    let conn = db::open(&db_path)?;
    // The bug tables and the run gate live in the workflow schema; a project
    // that was never prepared through a workflow route still needs them.
    crate::workflow::store::ensure_workflow_tables(&conn)?;
    let Some(execution) = db::query_one(
        &conn,
        "SELECT * FROM executions WHERE id = ?1",
        [execution_id],
    )?
    else {
        return Err(ApiError::not_found("执行记录不存在"));
    };
    let execution_key = i64::from(execution_id);
    autotest_db::verdicts::ensure(&conn)?;
    let mut verdicts = autotest_db::verdicts::by_execution(&conn);
    let Some(verdict) = verdicts.remove(&execution_key) else {
        return Err(ApiError::conflict(
            "先把这次失败归因为「产品缺陷」，再记缺陷单",
        ));
    };
    if verdict.get("kind").and_then(Value::as_str) != Some("product_bug") {
        return Err(ApiError::conflict(
            "只有归因为「产品缺陷」的失败才记成缺陷单",
        ));
    }
    let existing = verdict
        .get("defect_id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !existing.is_empty() {
        return Ok(Json(json!({
            "execution_id": execution_id,
            "bug_id": existing,
            "created": false,
        })));
    }

    let severity = body
        .get("severity")
        .and_then(Value::as_str)
        .unwrap_or("major")
        .trim()
        .to_string();
    if !matches!(severity.as_str(), "blocker" | "major" | "minor") {
        return Err(ApiError::bad_request(format!(
            "非法严重度：{severity}（可选 blocker / major / minor）"
        )));
    }

    let case_row = db::query_one(
        &conn,
        "SELECT case_id, error_message FROM execution_cases WHERE execution_id = ?1 \
         ORDER BY id LIMIT 1",
        [execution_id],
    )?;
    let case_id = case_row
        .as_ref()
        .and_then(|row| row.get("case_id"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let failure = case_row
        .as_ref()
        .and_then(|row| row.get("error_message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let script_name = execution
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let case_title = if case_id.is_empty() {
        String::new()
    } else {
        conn.query_row(
            "SELECT title FROM test_cases WHERE id = ?1",
            [&case_id],
            |row| row.get::<_, String>(0),
        )
        .unwrap_or_default()
    };
    let label = [case_title.trim(), case_id.as_str(), script_name.as_str()]
        .iter()
        .find(|value| !value.is_empty())
        .copied()
        .unwrap_or("这次执行")
        .to_string();
    let title = body
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(120).collect::<String>())
        .unwrap_or_else(|| format!("{label} 失败"));
    let summary: String = failure.chars().take(500).collect();

    let bug_id = crate::workflow::bugs::bug_from_execution(
        &conn,
        execution_key,
        &case_id,
        &script_name,
        &title,
        &severity,
        &summary,
    )?;
    autotest_db::verdicts::link_defect(&conn, execution_key, &bug_id)?;
    Ok(Json(json!({
        "execution_id": execution_id,
        "bug_id": bug_id,
        "created": true,
    })))
}
