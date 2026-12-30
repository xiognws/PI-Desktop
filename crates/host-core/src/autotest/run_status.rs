//! One run's status view, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/workflow/runs/{run_id}/status`
//! (ADR 0413 step B): the run with its steps and waiting decisions, the last
//! `autotest_run_result` payload projected into executed counts and a short
//! failure list, the bug count for the run, and the summary line the panel
//! prints. The assembly is `autotest_db::run_status::view` — the same function
//! the engine's route calls — so only the three queries live here.

use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_project, ReadError};

fn internal(what: &str, error: impl std::fmt::Display) -> ReadError {
    ReadError::Internal(format!("{what}: {error}"))
}

/// The run row plus its steps and waiting decisions, as the engine's
/// `store::get_run` builds it. `runs::get` exposes the same object to the
/// workbench (`GET /workflow/runs/{id}`).
pub fn get_run(conn: &rusqlite::Connection, run_id: &str) -> Result<Option<Value>, ReadError> {
    let Some(run) =
        autotest_db::rows::query_one(conn, "SELECT * FROM workflow_runs WHERE id = ?1", [run_id])
            .map_err(|error| internal("workflow_runs", error))?
    else {
        return Ok(None);
    };
    let mut object = match run {
        Value::Object(map) => map,
        other => return Ok(Some(other)),
    };

    let mut statement = conn
        .prepare(
            "SELECT id, seq, tool, stage, status, summary, payload_json, error_code, started_at, ended_at \
             FROM workflow_steps WHERE run_id = ?1 ORDER BY seq",
        )
        .map_err(|error| internal("workflow_steps", error))?;
    let rows = statement
        .query_map([run_id], |row| {
            Ok(json!({
                "id": row.get::<_, i64>(0)?,
                "seq": row.get::<_, i64>(1)?,
                "tool": row.get::<_, String>(2)?,
                "stage": row.get::<_, Option<String>>(3)?,
                "status": row.get::<_, String>(4)?,
                "summary": row.get::<_, Option<String>>(5)?,
                "payload": row.get::<_, Option<String>>(6)?.filter(|text| !text.is_empty())
                    .and_then(|text| serde_json::from_str::<Value>(&text).ok()),
                "error_code": row.get::<_, Option<String>>(7)?,
                "started_at": row.get::<_, Option<String>>(8)?,
                "ended_at": row.get::<_, Option<String>>(9)?,
            }))
        })
        .map_err(|error| internal("workflow_steps", error))?;
    let mut steps = Vec::new();
    for step in rows {
        steps.push(step.map_err(|error| internal("workflow_steps", error))?);
    }
    object.insert("steps".to_string(), Value::Array(steps));

    let pending = autotest_db::rows::query_rows(
        conn,
        "SELECT id, run_id, step_id, prompt, options, status, created_at \
         FROM workflow_decisions WHERE run_id = ?1 AND status = 'waiting' ORDER BY created_at",
        [run_id],
    )
    .map_err(|error| internal("workflow_decisions", error))?
    .into_iter()
    .map(|row| {
        let options = match row.get("options").and_then(Value::as_str) {
            Some(text) if !text.is_empty() => {
                serde_json::from_str::<Value>(text).unwrap_or_else(|_| json!([]))
            }
            _ => json!([]),
        };
        json!({
            "id": row.get("id").cloned().unwrap_or(Value::Null),
            "run_id": row.get("run_id").cloned().unwrap_or(Value::Null),
            "step_id": row.get("step_id").cloned().unwrap_or(Value::Null),
            "prompt": row.get("prompt").cloned().unwrap_or(Value::Null),
            "options": options,
            "status": row.get("status").cloned().unwrap_or(Value::Null),
            "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
        })
    })
    .collect();
    object.insert("pending".to_string(), Value::Array(pending));
    Ok(Some(Value::Object(object)))
}

/// The last payload a tool wrote for this run; `{}` when there is none, which
/// is what the engine's route reads.
fn last_payload(conn: &rusqlite::Connection, run_id: &str, tool: &str) -> Result<Value, ReadError> {
    let row = autotest_db::rows::query_one(
        conn,
        "SELECT payload_json FROM workflow_steps WHERE run_id = ?1 AND tool = ?2 ORDER BY seq DESC LIMIT 1",
        rusqlite::params![run_id, tool],
    )
    .map_err(|error| internal("workflow_steps payload", error))?;
    let Some(text) = row
        .and_then(|row| {
            row.get("payload_json")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .filter(|text| !text.is_empty())
    else {
        return Ok(json!({}));
    };
    Ok(serde_json::from_str::<Value>(&text).unwrap_or_else(|_| json!({})))
}

/// Bugs linked to this run — the number `store::list_bugs(...).len()` gives the
/// engine's route.
fn bug_count(conn: &rusqlite::Connection, run_id: &str) -> Result<i64, ReadError> {
    conn.query_row(
        "SELECT COUNT(DISTINCT b.id) FROM bugs b \
         JOIN bug_occurrences o ON o.bug_id = b.id WHERE o.run_id = ?1",
        [run_id],
        |row| row.get(0),
    )
    .map_err(|error| internal("bugs", error))
}

/// `GET /api/projects/{id}/workflow/runs/{run_id}/status`, answered by the host.
pub fn status(data_dir: &Path, project_id: &str, run_id: &str) -> Result<Value, ReadError> {
    let missing = || ReadError::NotFound(format!("运行不存在: {run_id}"));
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(missing());
    };
    let Some(run) = get_run(&conn, run_id)? else {
        return Err(missing());
    };
    let executed = last_payload(&conn, run_id, "autotest_run_result")?;
    let bugs = bug_count(&conn, run_id)?;
    Ok(autotest_db::run_status::view(run_id, &run, &executed, bugs))
}
