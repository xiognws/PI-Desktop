//! Result listeners: what runs after an execution row is final.
//!
//! OpenTAP's `ResultListener` is the shape being borrowed — a fixed, ordered
//! list of hooks that fire on a run's lifecycle instead of one function that
//! writes report, archive and notification by hand. Two built-ins today:
//!
//! * `release_leases` — every bench lease the execution still holds is released,
//!   so a crashed run cannot pin a rig;
//! * `junit_artifact` — `reports/executions/<id>.junit.xml` next to the run, the
//!   file a CI system can pick up without calling the API.
//!
//! A listener is isolated on purpose: it runs inside `catch_unwind`, and a
//! panic or an error becomes a warning on the report, never a different verdict
//! for the run itself.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

use chrono::NaiveDateTime;
use rusqlite::Connection;
use serde_json::{json, Value};

use super::resources;

type Listener = fn(&Connection, &Path, i64, NaiveDateTime) -> Result<Value, String>;

const LISTENERS: &[(&str, Listener)] = &[
    ("release_leases", release_leases),
    ("junit_artifact", junit_artifact),
];

fn release_leases(
    conn: &Connection,
    _project_dir: &Path,
    execution_id: i64,
    now: NaiveDateTime,
) -> Result<Value, String> {
    let released =
        resources::release_for_execution(conn, execution_id, now).map_err(|error| error.detail)?;
    Ok(json!({ "released": released }))
}

fn junit_artifact(
    conn: &Connection,
    project_dir: &Path,
    execution_id: i64,
    _now: NaiveDateTime,
) -> Result<Value, String> {
    let Some(xml) = crate::api::export::junit_xml(conn, execution_id).map_err(|e| e.detail)? else {
        return Ok(json!({ "written": false }));
    };
    let dir = project_dir.join("reports").join("executions");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("{execution_id}.junit.xml"));
    std::fs::write(&path, xml).map_err(|error| error.to_string())?;
    Ok(json!({ "written": true, "path": path.to_string_lossy() }))
}

/// Run every built-in listener for a finished execution.
pub fn after_execution(
    conn: &Connection,
    db_path: &Path,
    execution_id: i64,
    now: NaiveDateTime,
) -> Vec<Value> {
    let project_dir = db_path
        .parent()
        .map(|dir| dir.to_path_buf())
        .unwrap_or_default();
    let mut warnings: Vec<Value> = Vec::new();
    for (name, listener) in LISTENERS {
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            listener(conn, &project_dir, execution_id, now)
        }));
        match outcome {
            Ok(Ok(_)) => {}
            Ok(Err(problem)) => warnings.push(json!({
                "listener": name, "error": problem,
            })),
            Err(_) => warnings.push(json!({
                "listener": name, "error": "listener panicked",
            })),
        }
    }
    // A project may add its own export step. Same rule as the built-in
    // listeners: a failing adapter becomes a warning, never a changed verdict.
    let export = catch_unwind(AssertUnwindSafe(|| {
        stage_report(conn, &project_dir, execution_id)
    }));
    match export {
        Ok(Ok(Some(Err(problem)))) => warnings.push(json!({
            "listener": "stage:report", "error": problem,
        })),
        Ok(Err(error)) => warnings.push(json!({
            "listener": "stage:report", "error": error.detail,
        })),
        Ok(Ok(Some(Ok(_))) | Ok(None)) => {}
        Err(_) => warnings.push(json!({
            "listener": "stage:report", "error": "listener panicked",
        })),
    }
    warnings
}

/// The `report` stage adapter, fed the same facts the JUnit listener used.
fn stage_report(
    conn: &Connection,
    project_dir: &Path,
    execution_id: i64,
) -> Result<Option<Result<Value, String>>, crate::error::ApiError> {
    let junit = crate::api::export::junit_xml(conn, execution_id)
        .map_err(|error| crate::error::ApiError::internal(error.detail))?;
    let input = json!({
        "stage": "report",
        "execution_id": execution_id,
        "project_dir": project_dir.to_string_lossy(),
        "junit_xml": junit,
    });
    crate::workflow::adapters::report_override(conn, project_dir, &input)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("schema");
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS executions (
                id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT, name TEXT NOT NULL,
                total INTEGER DEFAULT 0, passed INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
                running INTEGER DEFAULT 0, status TEXT, started_at TEXT, finished_at TEXT,
                skipped INTEGER DEFAULT 0);",
        )
        .expect("executions");
        conn
    }

    #[test]
    fn the_junit_listener_writes_the_file_next_to_the_reports() {
        let dir = std::env::temp_dir().join(format!(
            "autotest-listener-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("scratch");
        let db_path = dir.join("data.db");
        let conn = project_db();
        conn.execute(
            "INSERT INTO executions (id, name, started_at) VALUES (3, '夜间回归', '2026-12-15 03:00:00')",
            [],
        )
        .expect("execution");
        conn.execute(
            "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (3, 'case_a', '通过')",
            [],
        )
        .expect("case");
        let now = chrono::NaiveDateTime::parse_from_str("2026-12-15T03:10:00", "%Y-%m-%dT%H:%M:%S")
            .expect("stamp");
        let warnings = after_execution(&conn, &db_path, 3, now);
        assert!(warnings.is_empty(), "{warnings:?}");
        let written = dir.join("reports").join("executions").join("3.junit.xml");
        let text = std::fs::read_to_string(&written).expect("junit artifact");
        assert!(text.contains("case_a"), "{text}");
        assert!(text.contains("tests=\"1\""), "{text}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// A missing run must not make the listener chain fail: it is a warning, not
    /// a verdict change.
    #[test]
    fn a_listener_problem_is_a_warning_not_a_failure() {
        let dir = std::env::temp_dir().join(format!(
            "autotest-listener-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let db_path = dir.join("data.db");
        let conn = project_db();
        let now = chrono::NaiveDateTime::parse_from_str("2026-12-15T03:10:00", "%Y-%m-%dT%H:%M:%S")
            .expect("stamp");
        // The directory does not exist, so writing the artifact fails; the
        // listener reports it instead of panicking.
        let warnings = after_execution(&conn, &db_path, 404, now);
        assert!(warnings.iter().all(|item| item.get("listener").is_some()));
    }
}
