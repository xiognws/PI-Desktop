//! Project listing and per-project counts, read by the host.
//!
//! This is the read side of the AutoTest project list (ADR 0413 step B): the
//! same files the engine's `GET /api/projects` and
//! `GET /api/projects/{id}/case-stats` read, answered without the engine's
//! HTTP listener.
//!
//! * A project *is* a directory under the projects root carrying `project.json`
//!   (`path` rule in `super::paths`). The directory name is the id; the file
//!   holds the rest.
//! * The counts come from the project's `data.db` — a file the host now owns
//!   the schema of (ADR 0495), so it is prepared before it is counted: an old
//!   file gains the tables the count reads, and a file a newer build wrote is
//!   refused rather than opened blindly.
//!
//! Fields the engine does not know about are passed through as they are: this
//! reads a file a newer engine may have extended, it does not re-define it.

use std::path::Path;

use chrono::Local;
use serde::Serialize;
use serde_json::{json, Value};

use super::paths;
use super::read::{is_project, open_project, require_project, ReadError};

/// Counted from the project database. `project.json` carries `case_count` and
/// `execution_count` fields that nothing updates, so those are not read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CaseStats {
    pub case_count: i64,
    pub execution_count: i64,
}

/// Every registered project, in directory-name order, each with `id` added.
///
/// A directory without a readable `project.json`, or a file that is not a JSON
/// object, is skipped exactly as the engine skips it; a projects root that does
/// not exist yet is an empty list, not an error.
pub fn list(data_dir: &Path) -> Result<Vec<Value>, ReadError> {
    let root = paths::projects_dir(data_dir);
    let entries = match std::fs::read_dir(&root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(ReadError::Internal(format!(
                "cannot list {}: {error}",
                root.display()
            )))
        }
    };
    let mut dirs: Vec<_> = entries.filter_map(Result::ok).collect();
    dirs.sort_by_key(|entry| entry.file_name());
    let mut projects = Vec::new();
    for entry in dirs {
        let dir = entry.path();
        if !is_project(&dir) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(dir.join("project.json")) else {
            continue;
        };
        let Ok(config) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Value::Object(mut map) = config {
            map.insert(
                "id".to_string(),
                Value::from(entry.file_name().to_string_lossy().into_owned()),
            );
            projects.push(Value::Object(map));
        }
    }
    Ok(projects)
}

/// Counts for one project. A project directory without `data.db` has zero of
/// both (the database is created when the engine creates the project).
pub fn case_stats(data_dir: &Path, project_id: &str) -> Result<CaseStats, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(CaseStats {
            case_count: 0,
            execution_count: 0,
        });
    };
    Ok(CaseStats {
        case_count: count(&conn, "SELECT COUNT(*) FROM test_cases")?,
        execution_count: count(&conn, "SELECT COUNT(*) FROM executions")?,
    })
}

fn count(conn: &rusqlite::Connection, sql: &str) -> Result<i64, ReadError> {
    conn.query_row(sql, [], |row| row.get(0))
        .map_err(|error| ReadError::Internal(format!("{sql}: {error}")))
}

/// The JSON shape `GET /api/projects/{id}/case-stats` returned, so a caller
/// switching from the route to the host RPC keeps the same fields.
impl From<CaseStats> for Value {
    fn from(stats: CaseStats) -> Self {
        json!({
            "case_count": stats.case_count,
            "execution_count": stats.execution_count,
        })
    }
}

// ---------------------------------------------------------------------------
// Writes (ADR 0413 step D2)
//
// The engine's `POST /api/projects`, `PATCH /api/projects/{id}` and
// `DELETE /api/projects/{id}` moved here: the project registry is a file
// (`project.json`) and the project's database is created at this build's schema
// (`autotest_db::ensure_project`), which the host already owns.
// ---------------------------------------------------------------------------

fn io_fail(action: &str, path: &Path, error: std::io::Error) -> ReadError {
    ReadError::Internal(format!("{action} {}: {error}", path.display()))
}

/// A fresh project id: `proj_` plus eight hex digits, the engine's shape.
fn new_project_id() -> String {
    format!("proj_{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

fn write_config(dir: &Path, config: &Value) -> Result<(), ReadError> {
    let file = dir.join("project.json");
    let text = serde_json::to_string_pretty(config)
        .map_err(|error| ReadError::Internal(format!("project.json: {error}")))?;
    std::fs::write(&file, text).map_err(|error| io_fail("cannot write", &file, error))
}

/// The configured object with its `id` (the directory name) attached — the
/// engine adds the same key to every response, never to the file.
fn with_id(mut config: Value, project_id: &str) -> Value {
    if let Value::Object(ref mut map) = config {
        map.insert("id".to_string(), Value::from(project_id));
    }
    config
}

/// `POST /api/projects`: the directory tree, the database, the registry file.
///
/// `name`/`description`/`type` are read the way the engine reads them — a
/// missing field is the empty string (type defaults to `ECU`), not a refusal —
/// because the create dialog sends all three and older callers may not.
pub fn create(data_dir: &Path, body: &Value) -> Result<Value, ReadError> {
    let project_id = new_project_id();
    let dir = paths::projects_dir(data_dir).join(&project_id);
    std::fs::create_dir_all(&dir).map_err(|error| io_fail("cannot create", &dir, error))?;
    for sub in ["specs", "cases", "scripts", "executions", "reports"] {
        let child = dir.join(sub);
        std::fs::create_dir_all(&child).map_err(|error| io_fail("cannot create", &child, error))?;
    }
    // The database is part of a project, not an afterthought: create it at the
    // schema this build knows so the first read never sees an unprepared file.
    let db_path = dir.join("data.db");
    let conn = autotest_db::open(&db_path).map_err(|error| {
        ReadError::Internal(format!("cannot create {}: {error}", db_path.display()))
    })?;
    autotest_db::ensure_project(&conn).map_err(|error| {
        ReadError::Internal(format!("cannot prepare {}: {error}", db_path.display()))
    })?;
    drop(conn);

    let now = Local::now();
    let config = json!({
        "name": body.get("name").and_then(Value::as_str).unwrap_or(""),
        "description": body.get("description").and_then(Value::as_str).unwrap_or(""),
        "type": body.get("type").and_then(Value::as_str).unwrap_or("ECU"),
        "created_at": now.format("%Y-%m-%dT%H:%M:%S%.6f").to_string(),
        "case_count": 0,
        "execution_count": 0,
        "last_active": now.format("%Y-%m-%d").to_string(),
    });
    write_config(&dir, &config)?;
    Ok(with_id(config, &project_id))
}

/// `PATCH /api/projects/{id}`: rename and describe. The id is the directory
/// name and is deliberately not editable — renaming would move the project and
/// invalidate every recorded path.
pub fn patch(data_dir: &Path, project_id: &str, body: &Value) -> Result<Value, ReadError> {
    let dir = require_project(data_dir, project_id)?;
    let file = dir.join("project.json");
    let text =
        std::fs::read_to_string(&file).map_err(|error| io_fail("cannot read", &file, error))?;
    let mut config: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));

    if let Some(name) = body.get("name").and_then(Value::as_str) {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(ReadError::Invalid("项目名不能为空".to_string()));
        }
        config["name"] = Value::from(trimmed);
    }
    if let Some(description) = body.get("description").and_then(Value::as_str) {
        config["description"] = Value::from(description.trim());
    }
    config["last_active"] = Value::from(Local::now().format("%Y-%m-%d").to_string());
    write_config(&dir, &config)?;
    Ok(with_id(config, project_id))
}

/// Executions the database still marks as running. The engine also keeps an
/// in-memory map of active runs; until step D5 moves execution to the host,
/// this row check is the host's half of "do not move the database out from
/// under a writer" — the same row an interrupted run leaves behind.
fn active_executions(data_dir: &Path, project_id: &str) -> Result<i64, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(0);
    };
    conn.query_row(
        "SELECT COUNT(*) FROM executions WHERE status = '执行中'",
        [],
        |row| row.get(0),
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))
}

/// `DELETE /api/projects/{id}?confirm=<id>`: move the directory into the
/// workspace's `.trash` instead of deleting it. A project holds requirements,
/// cases, scripts and run artifacts; a mistaken delete must be recoverable.
pub fn delete(data_dir: &Path, project_id: &str, confirm: &str) -> Result<Value, ReadError> {
    let dir = require_project(data_dir, project_id)?;
    if confirm.trim() != project_id {
        return Err(ReadError::Invalid(
            "删除需要二次确认：confirm 必须等于项目 id".to_string(),
        ));
    }
    if active_executions(data_dir, project_id)? > 0 {
        return Err(ReadError::Conflict(
            "这个项目还有执行在跑，先取消或等它结束".to_string(),
        ));
    }
    let projects_root = paths::projects_dir(data_dir);
    let trash_dir = projects_root
        .parent()
        .map(|parent| parent.join(".trash"))
        .unwrap_or_else(|| projects_root.join(".trash"));
    std::fs::create_dir_all(&trash_dir)
        .map_err(|error| io_fail("cannot create", &trash_dir, error))?;
    let target = trash_dir.join(format!(
        "{project_id}-{}",
        Local::now().format("%Y%m%d-%H%M%S")
    ));
    // Windows keeps a handle open on a file inside the directory while a run is
    // writing; report that instead of failing with a bare internal error.
    std::fs::rename(&dir, &target)
        .map_err(|error| ReadError::Conflict(format!("项目目录被占用，暂时无法移走：{error}")))?;
    Ok(json!({
        "id": project_id,
        "trashed_to": target.to_string_lossy(),
        "message": format!("项目已移入回收目录，可从 {} 恢复", target.to_string_lossy()),
    }))
}
