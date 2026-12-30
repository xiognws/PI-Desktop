//! The project's waiting approvals, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/workflow/pending` (ADR
//! 0413 step B): every `waiting` decision in the project, oldest first, joined
//! with its run so the inbox can say which module and stage is waiting and what
//! the run's status is. `limit` defaults to 50 and is clamped to 1..=200; the
//! answer is the workflow envelope `{ ok, summary, data: { decisions, total },
//! refs: [] }` — there is no single run to point at, so `refs` is empty.

use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_project, ReadError};

const DEFAULT_LIMIT: i64 = 50;

/// `options` is stored as a JSON string; the UI expects an array.
fn parsed_options(raw: Option<&Value>) -> Value {
    match raw.and_then(Value::as_str) {
        Some(text) if !text.is_empty() => {
            serde_json::from_str::<Value>(text).unwrap_or_else(|_| json!([]))
        }
        _ => json!([]),
    }
}

pub fn list(data_dir: &Path, project_id: &str, limit: Option<i64>) -> Result<Value, ReadError> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, 200);
    let envelope = |decisions: Vec<Value>| {
        json!({
            "ok": true,
            "summary": format!("{} 条待审批", decisions.len()),
            "data": { "decisions": decisions, "total": decisions.len() },
            "refs": [],
        })
    };

    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(envelope(Vec::new()));
    };
    let rows = autotest_db::rows::query_rows(
        &conn,
        "SELECT d.id, d.run_id, d.step_id, d.prompt, d.options, d.created_at, \
                r.module, r.stage, r.status \
         FROM workflow_decisions d JOIN workflow_runs r ON r.id = d.run_id \
         WHERE r.project_id = ?1 AND d.status = 'waiting' \
         ORDER BY d.created_at LIMIT ?2",
        rusqlite::params![project_id, limit],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_decisions: {error}")))?;

    let decisions = rows
        .into_iter()
        .map(|row| {
            json!({
                "id": row.get("id").cloned().unwrap_or(Value::Null),
                "run_id": row.get("run_id").cloned().unwrap_or(Value::Null),
                "step_id": row.get("step_id").cloned().unwrap_or(Value::Null),
                "prompt": row.get("prompt").cloned().unwrap_or(Value::Null),
                "options": parsed_options(row.get("options")),
                "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
                "module": row.get("module").cloned().unwrap_or(Value::Null),
                "stage": row.get("stage").cloned().unwrap_or(Value::Null),
                "run_status": row.get("status").cloned().unwrap_or(Value::Null),
            })
        })
        .collect();
    Ok(envelope(decisions))
}

// ---------------------------------------------------------------------------
// Write (ADR 0413 step D3)
//
// The engine's `POST /runs/{run_id}/pending/{decision_id}/decide`. The decision
// is updated by its own id; the run it belongs to moves from `waiting_human`
// back to `running` only when no decision of that run is still waiting.
// ---------------------------------------------------------------------------

/// `POST /runs/{run_id}/pending/{decision_id}/decide`
pub fn decide(
    data_dir: &Path,
    project_id: &str,
    run_id: &str,
    decision_id: &str,
    answer: &str,
    note: &str,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let run_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM workflow_runs WHERE id = ?1",
            [run_id],
            |row| row.get(0),
        )
        .ok();
    if run_exists.is_none() {
        return Err(ReadError::NotFound(format!("运行不存在: {run_id}")));
    }
    let owning_run: Option<String> = conn
        .query_row(
            "SELECT run_id FROM workflow_decisions WHERE id = ?1",
            [decision_id],
            |row| row.get(0),
        )
        .ok();
    let Some(owning_run) = owning_run else {
        return Err(ReadError::NotFound(format!("决策不存在: {decision_id}")));
    };
    let now = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string();
    conn.execute(
        "UPDATE workflow_decisions SET answer = ?1, note = ?2, status = 'decided', decided_at = ?3 WHERE id = ?4",
        rusqlite::params![answer, note, now, decision_id],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_decisions: {error}")))?;
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM workflow_decisions WHERE run_id = ?1 AND status = 'waiting'",
            [&owning_run],
            |row| row.get(0),
        )
        .map_err(|error| ReadError::Internal(format!("workflow_decisions: {error}")))?;
    let next_status = if remaining == 0 {
        "running"
    } else {
        "waiting_human"
    };
    conn.execute(
        "UPDATE workflow_runs SET updated_at = ?1, status = COALESCE(?2, status) WHERE id = ?3",
        rusqlite::params![now, next_status, owning_run],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_runs: {error}")))?;
    Ok(json!({
        "ok": true,
        "summary": format!("已记录确认: {answer}"),
        "data": {
            "id": decision_id,
            "run_id": owning_run,
            "answer": answer,
            "status": "decided",
        },
        "refs": [{ "kind": "run", "id": run_id }],
    }))
}

// ---------------------------------------------------------------------------
// Create (ADR 0413 step D4)
//
// The engine's `POST /workflow/runs/{run_id}/pending`: the agent's
// `autotest_request_confirmation` tool opens a checkpoint and the run parks in
// `waiting_human` until someone answers it.
// ---------------------------------------------------------------------------

/// `POST /workflow/runs/{run_id}/pending`
pub fn create(
    data_dir: &Path,
    project_id: &str,
    run_id: &str,
    prompt: &str,
    options: &[String],
    step_id: Option<i64>,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let run_exists: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM workflow_runs WHERE id = ?1",
            [run_id],
            |row| row.get(0),
        )
        .ok();
    if run_exists.is_none() {
        return Err(ReadError::NotFound(format!("运行不存在: {run_id}")));
    }
    let decision_id = format!("dec-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let now = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string();
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, step_id, prompt, options, answer, note, status, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, '', '', 'waiting', ?6)",
        rusqlite::params![
            decision_id,
            run_id,
            step_id,
            prompt,
            json!(options).to_string(),
            now,
        ],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_decisions insert: {error}")))?;
    conn.execute(
        "UPDATE workflow_runs SET updated_at = ?1, status = 'waiting_human' WHERE id = ?2",
        rusqlite::params![now, run_id],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_runs update: {error}")))?;
    Ok(json!({
        "ok": true,
        "summary": "已进入待人工确认",
        "data": {
            "run_id": run_id,
            "decision_id": decision_id,
            "status": "waiting_human",
        },
        "refs": [{ "kind": "decision", "id": run_id }],
    }))
}
