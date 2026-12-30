//! Read side of the retry ledger: which attempt an execution row was.
//!
//! `workflow::retry` stamps `execution_cases.attempt` when it re-runs a failing
//! script, and the JUnit export already prints it (`attempt="3"`), but nothing
//! else read it: the executions list and detail showed retried runs as identical
//! twins with no hint that one was the second try. Both host-core and the engine
//! answer those two reads, so the rule lives here once and they call it — the
//! same reason `rows` and `script_state` live in this crate.
//!
//! The column is created on demand by the retry path (an `ALTER TABLE` the first
//! time a project retries anything), so a database that never retried has no
//! `attempt` column at all: that is not an error, it means every row is attempt 1.

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::Value;

/// A retry budget is a knob, not a licence to loop: five attempts of a failing
/// hardware case already costs minutes. Shared so the engine's loop and the
/// host's stop at the same number.
pub const MAX_ATTEMPTS_CEILING: u32 = 5;

/// `execution_id -> attempt`, empty when the project never retried anything.
pub fn attempts_by_execution(conn: &Connection) -> HashMap<i64, i64> {
    let has_column = crate::table_columns(conn, "execution_cases")
        .map(|columns| columns.iter().any(|column| column == "attempt"))
        .unwrap_or(false);
    if !has_column {
        return HashMap::new();
    }
    let Ok(mut statement) = conn
        .prepare("SELECT execution_id, MAX(attempt) FROM execution_cases GROUP BY execution_id")
    else {
        return HashMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Option<i64>>(1)?))
    }) else {
        return HashMap::new();
    };
    rows.filter_map(Result::ok)
        .map(|(execution_id, attempt)| (execution_id, attempt.unwrap_or(1).max(1)))
        .collect()
}

/// Put `attempt` on each execution row (default 1). Rows are matched on `id`;
/// anything without one is left untouched.
pub fn attach(conn: &Connection, executions: &mut [Value]) {
    let attempts = attempts_by_execution(conn);
    for row in executions.iter_mut() {
        let Some(object) = row.as_object_mut() else {
            continue;
        };
        let Some(execution_id) = object.get("id").and_then(Value::as_i64) else {
            continue;
        };
        let attempt = attempts.get(&execution_id).copied().unwrap_or(1);
        object.insert("attempt".to_string(), Value::from(attempt));
    }
}

/// Record that an execution was the `attempt`-th try of its case.
///
/// The engine's retry loop and the host's (both can retry a script now) write
/// through here, so the ledger has one writer as well as one reader. A database
/// old enough to predate the column gets it added on the spot rather than
/// failing the run that was going to retry anyway.
pub fn stamp(conn: &Connection, execution_id: i64, attempt: i64) -> crate::Result<()> {
    let columns = crate::table_columns(conn, "execution_cases")?;
    if columns.is_empty() {
        return Ok(());
    }
    if !columns.iter().any(|column| column == "attempt") {
        conn.execute(
            "ALTER TABLE execution_cases ADD COLUMN attempt INTEGER DEFAULT 1",
            [],
        )?;
    }
    conn.execute(
        "UPDATE execution_cases SET attempt = ?1 WHERE execution_id = ?2",
        rusqlite::params![attempt, execution_id],
    )?;
    Ok(())
}

/// Whether a run deserves another try. Only a real failure is retried: a pass
/// or a skip is an answer, and an `unavailable` host would give the same answer
/// again N times.
pub fn should_retry(status: &str, attempt: u32, budget: u32) -> bool {
    attempt < budget && (status == "fail" || status == "error")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (execution_id INTEGER NOT NULL, case_id TEXT, result TEXT);
             CREATE TABLE executions (id INTEGER PRIMARY KEY, status TEXT);",
        )
        .expect("schema");
        conn
    }

    #[test]
    fn a_project_that_never_retried_has_no_column_and_every_row_is_attempt_one() {
        let conn = db();
        conn.execute("INSERT INTO executions (id, status) VALUES (7, '失败')", [])
            .expect("row");
        let mut rows = vec![json!({ "id": 7, "status": "失败" })];
        attach(&conn, &mut rows);
        assert_eq!(rows[0]["attempt"], json!(1));
        assert!(attempts_by_execution(&conn).is_empty());
    }

    #[test]
    fn stamp_writes_the_attempt_and_creates_the_column_when_missing() {
        let conn = db();
        // An older database that never retried: no `attempt` column yet.
        conn.execute("INSERT INTO executions (id, status) VALUES (5, '失败')", [])
            .expect("row");
        conn.execute(
            "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (5, 'c1', 'fail')",
            [],
        )
        .expect("case row");
        stamp(&conn, 5, 2).expect("stamp");
        let attempt: i64 = conn
            .query_row(
                "SELECT attempt FROM execution_cases WHERE execution_id = 5",
                [],
                |row| row.get(0),
            )
            .expect("attempt column exists now");
        assert_eq!(attempt, 2);
        let mut rows = vec![json!({ "id": 5, "status": "失败" })];
        attach(&conn, &mut rows);
        assert_eq!(rows[0]["attempt"], json!(2));
    }

    #[test]
    fn only_a_real_failure_earns_another_try() {
        assert!(should_retry("fail", 1, 2));
        assert!(should_retry("error", 1, 3));
        // Out of budget, or an answer that is not a failure.
        assert!(!should_retry("fail", 2, 2));
        assert!(!should_retry("pass", 1, 3));
        assert!(!should_retry("skip", 1, 3));
        assert!(!should_retry("unavailable", 1, 3));
        assert!(!should_retry("fail", 1, 1), "the default budget is one run");
    }

    #[test]
    fn a_retried_execution_reports_the_highest_attempt_of_its_cases() {
        let conn = db();
        conn.execute_batch(
            "ALTER TABLE execution_cases ADD COLUMN attempt INTEGER DEFAULT 1;
             INSERT INTO executions (id, status) VALUES (1, '失败'), (2, '已完成'), (3, '失败');
             INSERT INTO execution_cases (execution_id, case_id, result, attempt) VALUES
               (1, 'c1', 'fail', 1), (2, 'c1', 'pass', 2), (2, 'c2', 'pass', 3);",
        )
        .expect("rows");
        let mut rows = vec![
            json!({ "id": 1, "status": "失败" }),
            json!({ "id": 2, "status": "已完成" }),
            json!({ "id": 3, "status": "失败" }),
        ];
        attach(&conn, &mut rows);
        assert_eq!(rows[0]["attempt"], json!(1));
        assert_eq!(
            rows[1]["attempt"],
            json!(3),
            "two cases: the later attempt wins"
        );
        assert_eq!(
            rows[2]["attempt"],
            json!(1),
            "an execution with no case row is attempt 1"
        );
    }
}
