//! The case list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/cases`, field for field
//! (ADR 0413 step B): the rows with the aliases the UI reads (`name`, `module`,
//! `type`), the assertion state per case from [`autotest_db::script_state`],
//! the exception class decoded out of `evidence`, and the counts the list header
//! shows. The engine reads the same tables through the same helpers, so a case
//! cannot look different depending on who answered.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_or_create_project, open_project, ReadError};

/// Column aliases the frontend reads: `name` is the title, `module` the module
/// id, `type` the case type.
fn with_aliases(mut case: Value) -> Value {
    if let Value::Object(ref mut map) = case {
        let title = map.get("title").cloned().unwrap_or_else(|| Value::from(""));
        map.insert("name".to_string(), title);
        let module = map
            .get("module_id")
            .cloned()
            .unwrap_or_else(|| Value::from(""));
        map.insert("module".to_string(), module);
        let case_type = map
            .get("case_type")
            .cloned()
            .unwrap_or_else(|| Value::from("正向"));
        map.insert("type".to_string(), case_type);
        // `tags` is stored as a JSON string; the UI expects a real array.
        if let Some(Value::String(raw)) = map.get("tags").cloned() {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                map.insert("tags".to_string(), parsed);
            }
        }
    }
    case
}

/// What the list answers: the rows and the counts beside them.
pub fn list(data_dir: &Path, project_id: &str) -> Result<Value, ReadError> {
    let empty = || {
        json!({
            "cases": [],
            "total": 0,
            "asserted_total": 0,
            "skeleton_total": 0,
            "no_script_total": 0,
            "by_exception_class": {},
            "exception_cases": 0,
            "exception_total": 0,
        })
    };
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(empty());
    };

    let rows = autotest_db::rows::query_rows(
        &conn,
        "SELECT * FROM test_cases ORDER BY created_at DESC",
        [],
    )
    .map_err(|error| ReadError::Internal(format!("test_cases: {error}")))?;

    // Which cases have a script that really asserts. Read separately and
    // tolerated when absent: a project database created by an early build may
    // have no `scripts` table.
    let mut per_case: BTreeMap<String, Vec<String>> = BTreeMap::new();
    if let Ok(script_rows) =
        autotest_db::rows::query_rows(&conn, "SELECT case_id, filepath FROM scripts", [])
    {
        for row in script_rows {
            let case_ref = row
                .get("case_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if case_ref.is_empty() {
                continue;
            }
            let filepath = row.get("filepath").and_then(Value::as_str).unwrap_or("");
            let status = autotest_db::script_state::classify(
                &autotest_db::script_state::read_script_text(filepath),
            );
            per_case
                .entry(case_ref)
                .or_default()
                .push(status.state.to_string());
        }
    }

    // What each case's newest run said, and whether that execution was
    // triaged: the list header's "unattributed" reading and the row badge
    // both come from here.
    let last_runs = autotest_db::case_last_run::by_case(&conn);

    let mut cases = Vec::with_capacity(rows.len());
    let mut asserted = 0usize;
    let mut skeleton = 0usize;
    let mut no_script = 0usize;
    let mut by_exception_class: BTreeMap<String, i64> = BTreeMap::new();
    let mut exception_total = 0i64;

    for row in rows {
        let mut case = with_aliases(row);
        let case_id = case
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let states = per_case.get(&case_id);
        let merged = match states {
            Some(list) => autotest_db::script_state::merge(list.iter().map(String::as_str)),
            None => "none",
        };
        match merged {
            "asserted" => asserted += 1,
            "skeleton" => skeleton += 1,
            "none" => no_script += 1,
            _ => {}
        }
        if let Value::Object(ref mut map) = case {
            map.insert("script_state".to_string(), Value::from(merged));
            // Always present: `null` means the case never ran, which the list
            // reads differently from "ran and passed".
            let (last_result, last_verdict_kind) = match last_runs.get(&case_id) {
                Some(run) => (
                    Value::from(run.result.clone()),
                    Value::from(run.verdict_kind.clone()),
                ),
                None => (Value::Null, Value::Null),
            };
            map.insert("last_result".to_string(), last_result);
            map.insert("last_verdict_kind".to_string(), last_verdict_kind);
            // Exception cases carry their failure mode in the evidence JSON;
            // the list groups by that class, so it is decoded here rather than
            // in each client.
            let exception_class = map
                .get("evidence")
                .and_then(Value::as_str)
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|parsed| parsed.get("exception_class").cloned())
                .and_then(|value| value.as_str().map(str::to_string));
            if let Some(class_id) = exception_class.filter(|value| !value.is_empty()) {
                *by_exception_class.entry(class_id.clone()).or_insert(0) += 1;
                map.insert("exception_class".to_string(), Value::from(class_id));
            }
            if map.get("case_type").and_then(Value::as_str) == Some("异常") {
                exception_total += 1;
            }
        }
        cases.push(case);
    }

    Ok(json!({
        "cases": cases,
        "total": cases.len(),
        "asserted_total": asserted,
        "skeleton_total": skeleton,
        "no_script_total": no_script,
        "by_exception_class": by_exception_class,
        "exception_cases": by_exception_class.values().sum::<i64>(),
        "exception_total": exception_total,
    }))
}

/// One case row, with the aliases the UI reads (`name`, `module`, `type`).
///
/// Same answers as the engine's `GET /api/projects/{id}/cases/{case_id}`: the
/// row itself, or `NotFound` with the engine's messages — `项目数据库不存在`
/// when the project directory has no database, `用例不存在` when the id is not
/// in it.
pub fn get(data_dir: &Path, project_id: &str, case_id: &str) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let row =
        autotest_db::rows::query_one(&conn, "SELECT * FROM test_cases WHERE id = ?1", [case_id])
            .map_err(|error| ReadError::Internal(format!("test_cases: {error}")))?;
    match row {
        Some(row) => Ok(with_aliases(row)),
        None => Err(ReadError::NotFound("用例不存在".to_string())),
    }
}

/// A case's execution history: the newest `limit` rows of `execution_cases`
/// joined with their execution, plus the case's totals.
///
/// The engine's route defaults `limit` to 20 and clamps it to 1..=100; the counts
/// are bound as parameters here rather than pasted into the SQL. A project
/// directory without a database answers zeros, as the engine's route does after
/// creating it.
pub fn history(
    data_dir: &Path,
    project_id: &str,
    case_id: &str,
    limit: Option<i64>,
) -> Result<Value, ReadError> {
    let limit = limit.unwrap_or(20).clamp(1, 100);
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(json!({ "case_id": case_id, "total": 0, "passed": 0, "history": [] }));
    };
    let mut history = autotest_db::rows::query_rows(
        &conn,
        "SELECT ec.execution_id, ec.result, ec.duration_ms, ec.error_message, \
                e.name, e.status, e.started_at, e.finished_at \
         FROM execution_cases ec JOIN executions e ON e.id = ec.execution_id \
         WHERE ec.case_id = ?1 ORDER BY e.started_at DESC, ec.execution_id DESC LIMIT ?2",
        rusqlite::params![case_id, limit],
    )
    .map_err(|error| ReadError::Internal(format!("execution_cases: {error}")))?;
    // The drawer asks "was this red triaged?" per row; same verdict object as the
    // executions list, matched on execution_id.
    autotest_db::verdicts::attach_by(&conn, &mut history, "execution_id");
    let count = |sql: &str| -> Result<i64, ReadError> {
        conn.query_row(sql, [case_id], |row| row.get(0))
            .map_err(|error| ReadError::Internal(format!("execution_cases: {error}")))
    };
    Ok(json!({
        "case_id": case_id,
        "total": count("SELECT COUNT(*) FROM execution_cases WHERE case_id = ?1")?,
        "passed": count(
            "SELECT COUNT(*) FROM execution_cases WHERE case_id = ?1 AND result = '通过'"
        )?,
        "history": history,
    }))
}

// ---------------------------------------------------------------------------
// Writes (ADR 0413 step D2)
//
// The engine's `POST/PUT/DELETE /api/projects/{id}/cases…`. Field handling is
// the engine's: `name` and `title` both count as the title, `module`/`type` are
// the aliases the UI sends, tags are stored as a JSON string, and an update that
// does not mention a field leaves it alone. The response echoes the request body
// with `id` and `message` attached, exactly as the route did.
// ---------------------------------------------------------------------------

fn sql_fail(context: &str) -> impl Fn(rusqlite::Error) -> ReadError + '_ {
    move |error| ReadError::Internal(format!("{context}: {error}"))
}

fn text_field(body: &Value, key: &str) -> String {
    body.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn text_field_or(body: &Value, key: &str, fallback: &str) -> String {
    body.get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

/// `steps` and `expected` are free text in the UI but arrive as numbers or
/// arrays from generated payloads; store the JSON rendering of whatever came in.
fn scalar_field(body: &Value, key: &str) -> String {
    match body.get(key) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// The same rendering, but `None` when the key is absent — an update that did
/// not mention the field leaves the stored value alone.
fn opt_scalar(body: &Value, key: &str) -> Option<String> {
    match body.get(key) {
        None => None,
        Some(Value::String(text)) => Some(text.clone()),
        Some(Value::Null) => Some(String::new()),
        Some(other) => Some(serde_json::to_string(other).unwrap_or_default()),
    }
}

fn tags_json(body: &Value) -> String {
    body.get("tags")
        .cloned()
        .map(|value| serde_json::to_string(&value).unwrap_or_else(|_| "[]".into()))
        .unwrap_or_else(|| "[]".into())
}

/// `POST /api/projects/{id}/cases`
pub fn create(data_dir: &Path, project_id: &str, body: &Value) -> Result<Value, ReadError> {
    let conn = open_or_create_project(data_dir, project_id)?;
    let case_id = format!("case_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let title = {
        let name = text_field(body, "name");
        if name.is_empty() {
            text_field(body, "title")
        } else {
            name
        }
    };
    conn.execute(
        "INSERT INTO test_cases (id, module_id, title, precondition, steps, expected, case_type, priority, status, tags, favorite, review_status) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        rusqlite::params![
            case_id,
            text_field(body, "module"),
            title,
            text_field(body, "precondition"),
            scalar_field(body, "steps"),
            scalar_field(body, "expected"),
            text_field_or(body, "type", "正向"),
            text_field_or(body, "priority", "中"),
            text_field_or(body, "status", "未执行"),
            tags_json(body),
            body.get("favorite").and_then(Value::as_bool).unwrap_or(false),
            text_field_or(body, "reviewStatus", "待评审"),
        ],
    )
    .map_err(sql_fail("test_cases insert"))?;

    let mut response = body.clone();
    if let Value::Object(ref mut map) = response {
        map.insert("id".to_string(), Value::from(case_id));
        map.insert("message".to_string(), Value::from("创建成功"));
    }
    Ok(response)
}

/// `PUT /api/projects/{id}/cases/{case_id}` — the editor's save. Absent keys keep
/// what the row already holds (`COALESCE`), because a status-only put from the
/// list page must not blank the steps it never sent. Each save also appends one
/// row to `case_versions` (`author = '人工'`) and bumps `version`.
pub fn update(
    data_dir: &Path,
    project_id: &str,
    case_id: &str,
    body: &Value,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let title = body
        .get("name")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .or_else(|| body.get("title").and_then(Value::as_str))
        .map(str::to_string);
    conn.execute(
        "UPDATE test_cases SET title = COALESCE(?1, title), module_id = ?2, \
         case_type = ?3, priority = ?4, status = ?5, tags = ?6, favorite = ?7, \
         precondition = COALESCE(?8, precondition), steps = COALESCE(?9, steps), \
         expected = COALESCE(?10, expected), review_status = COALESCE(?11, review_status), \
         version = COALESCE(version, 0) + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?12",
        rusqlite::params![
            title,
            text_field(body, "module"),
            text_field_or(body, "type", "正向"),
            text_field_or(body, "priority", "中"),
            text_field_or(body, "status", "未执行"),
            tags_json(body),
            body.get("favorite")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            opt_scalar(body, "precondition"),
            opt_scalar(body, "steps"),
            opt_scalar(body, "expected"),
            body.get("reviewStatus")
                .or_else(|| body.get("review_status"))
                .and_then(Value::as_str)
                .map(str::to_string),
            case_id,
        ],
    )
    .map_err(sql_fail("test_cases update"))?;
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM test_cases WHERE id = ?1",
            [case_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists > 0 {
        let version: i64 = conn
            .query_row(
                "SELECT COALESCE(version, 1) FROM test_cases WHERE id = ?1",
                [case_id],
                |row| row.get(0),
            )
            .unwrap_or(1);
        conn.execute(
            "INSERT INTO case_versions (case_id, version, author, changes) VALUES (?1, ?2, '人工', '人工修改')",
            rusqlite::params![case_id, version],
        )
        .map_err(sql_fail("case_versions insert"))?;
    }
    let mut response = body.clone();
    if let Value::Object(ref mut map) = response {
        map.insert("id".to_string(), Value::from(case_id));
        map.insert("message".to_string(), Value::from("更新成功"));
    }
    Ok(response)
}

/// `DELETE /api/projects/{id}/cases/{case_id}` — the scripts survive: they are
/// user assets that may already carry hand-written assertions, so the link is
/// cleared instead.
pub fn delete(data_dir: &Path, project_id: &str, case_id: &str) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    conn.execute("DELETE FROM test_cases WHERE id = ?1", [case_id])
        .map_err(sql_fail("test_cases delete"))?;
    conn.execute(
        "UPDATE scripts SET case_id = '' WHERE case_id = ?1",
        [case_id],
    )
    .map_err(sql_fail("scripts unlink"))?;
    Ok(json!({ "id": case_id, "message": "删除成功" }))
}
