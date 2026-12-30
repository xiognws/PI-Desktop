//! The execution list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/executions` (ADR 0413
//! step B): every column of `executions`, newest `started_at` first, in the
//! bare `{ "executions": [...] }` answer this route has always returned (it
//! predates the workflow `{ ok, data }` envelope and keeps its shape). The
//! project schema owns the columns — `executor`, `channel`, `skipped` and the
//! rest are added to an older file by `autotest_db::ensure_project`, which
//! `open_project` just ran — so `SELECT *` is the same shape for every file.
//!
//! A project directory without a database answers an empty list; the engine's
//! route creates the database and returns the same thing.

use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_project, ReadError};

pub fn list(data_dir: &Path, project_id: &str) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(json!({ "executions": [] }));
    };
    let mut rows = autotest_db::rows::query_rows(
        &conn,
        "SELECT * FROM executions ORDER BY started_at DESC",
        [],
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
    // Retry ledger, same helper the engine route calls.
    autotest_db::attempts::attach(&conn, &mut rows);
    // Triage decision per execution, same helper the engine route calls.
    autotest_db::verdicts::attach(&conn, &mut rows);
    Ok(json!({ "executions": rows }))
}

/// One execution with the event stream the detail view replays.
///
/// Same shape as `GET /api/projects/{id}/executions/{execution_id}`: the row
/// itself and the events ordered by `seq`, each payload decoded — an unreadable
/// payload is skipped, as the engine's `EventLog::replay` does. The two
/// not-found messages are the engine's: `项目数据库不存在` when the project has
/// no database, `执行记录不存在` when the id is not in it.
pub fn get(data_dir: &Path, project_id: &str, execution_id: i64) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let Some(execution) = autotest_db::rows::query_one(
        &conn,
        "SELECT * FROM executions WHERE id = ?1",
        [execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))?
    else {
        return Err(ReadError::NotFound("执行记录不存在".to_string()));
    };
    let events = autotest_db::rows::query_rows(
        &conn,
        "SELECT payload FROM execution_events WHERE execution_id = ?1 ORDER BY seq",
        [execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("execution_events: {error}")))?
    .into_iter()
    .filter_map(|row| {
        row.get("payload")
            .and_then(Value::as_str)
            .map(str::to_string)
    })
    .filter_map(|payload| serde_json::from_str::<Value>(&payload).ok())
    .collect::<Vec<_>>();
    let mut execution = execution;
    autotest_db::attempts::attach(&conn, std::slice::from_mut(&mut execution));
    autotest_db::verdicts::attach(&conn, std::slice::from_mut(&mut execution));
    Ok(json!({ "execution": execution, "events": events }))
}

/// One execution as a JUnit XML document.
///
/// The engine's `GET /api/projects/{id}/executions/{execution_id}/junit` returns
/// the same bytes, built by `autotest_db::junit::document` — so a CI system and
/// the desktop shell see the same report for the same rows. IPC carries JSON,
/// hence `{ "executionId": id, "xml": "..." }`; the page turns `xml` into a Blob
/// download. Not-found messages match the engine's two cases.
pub fn junit(data_dir: &Path, project_id: &str, execution_id: i64) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let Some(xml) = autotest_db::junit::document(&conn, execution_id)
        .map_err(|error| ReadError::Internal(format!("junit: {error}")))?
    else {
        return Err(ReadError::NotFound("执行记录不存在".to_string()));
    };
    Ok(json!({ "executionId": execution_id, "xml": xml }))
}

/// Case results for one execution, the two documents the compare view diffs.
/// Same shape as the engine's `GET .../executions/{id}/cases`; the not-found
/// messages are the engine's as well.
pub fn cases(data_dir: &Path, project_id: &str, execution_id: i64) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let found = autotest_db::rows::query_one(
        &conn,
        "SELECT id FROM executions WHERE id = ?1",
        [execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
    if found.is_none() {
        return Err(ReadError::NotFound("执行记录不存在".to_string()));
    }
    let cases = autotest_db::rows::query_rows(
        &conn,
        "SELECT case_id, result, duration_ms, error_message, attempt \
         FROM execution_cases WHERE execution_id = ?1 ORDER BY id",
        [execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("execution_cases: {error}")))?;
    Ok(json!({ "execution_id": execution_id, "cases": cases }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autotest::paths;

    fn project(dir: &Path, id: &str) -> rusqlite::Connection {
        let root = paths::projects_dir(dir).join(id);
        std::fs::create_dir_all(root.join("scripts")).unwrap();
        std::fs::write(root.join("project.json"), format!(r#"{{"name":"{id}"}}"#)).unwrap();
        let conn = autotest_db::open(&root.join("data.db")).unwrap();
        autotest_db::ensure_project(&conn).unwrap();
        conn
    }

    /// The desktop reads executions through the host, so the retry ledger has to
    /// reach this shape too — the engine flow test covers the other side.
    #[test]
    fn list_and_get_carry_the_attempt_of_a_retried_execution() {
        let dir = tempfile::tempdir().unwrap();
        let conn = project(dir.path(), "proj_att");
        conn.execute_batch(
            "INSERT INTO executions (id, name, status, started_at) VALUES
               (11, 'cmd_case.txt', '失败', '2026-01-01 10:00:00'),
               (12, 'cmd_case.txt', '已完成', '2026-01-01 10:00:05');
             INSERT INTO execution_cases (execution_id, case_id, result, attempt) VALUES
               (11, 'case_a', 'fail', 1), (12, 'case_a', 'pass', 2);",
        )
        .unwrap();
        drop(conn);

        let listed = list(dir.path(), "proj_att").expect("list");
        let rows = listed["executions"].as_array().expect("rows");
        assert_eq!(rows[0]["id"], json!(12));
        assert_eq!(rows[0]["attempt"], json!(2), "{listed}");
        assert_eq!(rows[1]["attempt"], json!(1), "{listed}");

        let detail = get(dir.path(), "proj_att", 12).expect("detail");
        assert_eq!(detail["execution"]["attempt"], json!(2), "{detail}");
    }

    /// The triage decision is written by the engine's route and read back here:
    /// the desktop list and detail must show the same verdict the engine does.
    #[test]
    fn list_and_get_carry_the_verdict_of_a_triaged_execution() {
        let dir = tempfile::tempdir().unwrap();
        let conn = project(dir.path(), "proj_verdict");
        conn.execute_batch(
            "INSERT INTO executions (id, name, status, started_at) VALUES
               (21, 'cmd_case.txt', '失败', '2026-01-01 10:00:00'),
               (22, 'cmd_case.txt', '已完成', '2026-01-01 10:00:05');
             INSERT INTO execution_cases (execution_id, case_id, result) VALUES
               (21, 'case_a', '失败'), (22, 'case_a', '通过');",
        )
        .unwrap();
        autotest_db::verdicts::ensure(&conn).unwrap();
        autotest_db::verdicts::save(&conn, 21, "case_a", "product_bug", "上电后无响应").unwrap();
        drop(conn);

        let listed = list(dir.path(), "proj_verdict").expect("list");
        let rows = listed["executions"].as_array().expect("rows");
        let triaged = rows
            .iter()
            .find(|row| row["id"] == json!(21))
            .expect("row 21");
        assert_eq!(triaged["verdict"]["kind"], json!("product_bug"), "{listed}");
        assert_eq!(
            triaged["verdict"]["note"],
            json!("上电后无响应"),
            "{listed}"
        );
        let untriaged = rows
            .iter()
            .find(|row| row["id"] == json!(22))
            .expect("row 22");
        assert_eq!(untriaged["verdict"], Value::Null, "{listed}");

        let detail = get(dir.path(), "proj_verdict", 21).expect("detail");
        assert_eq!(
            detail["execution"]["verdict"]["kind"],
            json!("product_bug"),
            "{detail}"
        );
    }
}
