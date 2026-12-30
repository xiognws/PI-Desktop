//! The workflow run list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/workflow/runs?limit=N`
//! (ADR 0413 step B): `{ "ok": true, "data": { "runs": [...] } }`, newest first,
//! default 20. The tables come from the project schema at version 2 (ADR 0495),
//! so a project the engine has never opened still answers an empty list rather
//! than a missing-table error.

use std::path::Path;

use serde_json::{json, Value};

use super::{
    read::{open_project, ReadError},
    run_status,
};

/// Default page size, the number the engine's route applies when `limit` is
/// absent.
pub const DEFAULT_LIMIT: i64 = 20;

pub fn list(data_dir: &Path, project_id: &str, limit: Option<i64>) -> Result<Value, ReadError> {
    let limit = limit.unwrap_or(DEFAULT_LIMIT);
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(json!({ "ok": true, "data": { "runs": [] } }));
    };
    let runs = autotest_db::rows::query_rows(
        &conn,
        "SELECT id, module, requirement_ref, stage, status, created_at, updated_at \
         FROM workflow_runs WHERE project_id = ?1 ORDER BY created_at DESC LIMIT ?2",
        rusqlite::params![project_id, limit],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_runs: {error}")))?;
    Ok(json!({ "ok": true, "data": { "runs": runs } }))
}

/// One run's record: the row with its steps (each step's `payload` decoded) and
/// its waiting decisions — the engine's `store::get_run`, as
/// `GET /api/projects/{id}/workflow/runs/{id}` returns it in `{ ok, data }`.
///
/// An unknown run, or a project directory without a database, is `NotFound`
/// with the engine's message.
pub fn get(data_dir: &Path, project_id: &str, run_id: &str) -> Result<Value, ReadError> {
    let missing = || ReadError::NotFound(format!("运行不存在: {run_id}"));
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(missing());
    };
    let Some(run) = run_status::get_run(&conn, run_id)? else {
        return Err(missing());
    };
    Ok(json!({ "ok": true, "data": run }))
}

/// How much of the markdown the answer carries; the rest is a download.
const REPORT_CHARS_SHOWN: usize = 20_000;

/// The last `autotest_report` payload that carries `path` — one tool can write
/// several steps (report body, then archive note), so the engine walks them
/// newest first and takes the one that names a file.
fn report_path(conn: &rusqlite::Connection, run_id: &str) -> Result<Option<String>, ReadError> {
    let rows = autotest_db::rows::query_rows(
        conn,
        "SELECT payload_json FROM workflow_steps WHERE run_id = ?1 AND tool = ?2 ORDER BY seq DESC",
        rusqlite::params![run_id, "autotest_report"],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_steps: {error}")))?;
    for row in rows {
        let Some(text) = row.get("payload_json").and_then(Value::as_str) else {
            continue;
        };
        let Ok(payload) = serde_json::from_str::<Value>(text) else {
            continue;
        };
        if let Some(path) = payload
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| !path.is_empty())
        {
            return Ok(Some(path.to_string()));
        }
    }
    Ok(None)
}

/// `GET /api/projects/{id}/workflow/runs/{run_id}/report-content`, answered by
/// the host: the report markdown clipped to 20 000 characters, the file name,
/// and the full character count in the summary.
///
/// The three refusals are the engine's: `运行不存在: <id>` for an unknown run,
/// `这次运行还没有生成报告` (a conflict) when no report step names a file, and
/// `报告文件不存在` when the named file is outside the project's `reports/`
/// directory or gone.
pub fn report_content(data_dir: &Path, project_id: &str, run_id: &str) -> Result<Value, ReadError> {
    let missing_run = || ReadError::NotFound(format!("运行不存在: {run_id}"));
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(missing_run());
    };
    let exists = autotest_db::rows::query_one(
        &conn,
        "SELECT id FROM workflow_runs WHERE id = ?1",
        [run_id],
    )
    .map_err(|error| ReadError::Internal(format!("workflow_runs: {error}")))?;
    if exists.is_none() {
        return Err(missing_run());
    }
    let Some(raw_path) = report_path(&conn, run_id)? else {
        return Err(ReadError::Conflict("这次运行还没有生成报告".to_string()));
    };
    drop(conn);

    let project_dir = super::read::require_project(data_dir, project_id)?;
    let reports_dir = project_dir.join("reports");
    let reports_dir = reports_dir.canonicalize().unwrap_or(reports_dir);
    let target = std::path::PathBuf::from(&raw_path);
    let target = target.canonicalize().unwrap_or(target);
    if !target.starts_with(&reports_dir) || !target.is_file() {
        return Err(ReadError::NotFound("报告文件不存在".to_string()));
    }
    let markdown = std::fs::read_to_string(&target).unwrap_or_default();
    let name = target
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    let chars = markdown.chars().count();
    let shown: String = markdown.chars().take(REPORT_CHARS_SHOWN).collect();
    Ok(json!({
        "ok": true,
        "summary": format!("{name}（{chars} 字符）"),
        "data": { "name": name, "markdown": shown, "chars": chars },
    }))
}
