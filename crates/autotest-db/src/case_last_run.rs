//! The newest result each case has, and whether anyone triaged it.
//!
//! The case list answers one line per case; "was its last run red, and did
//! anyone say why" is what decides whether the case still needs attention.
//! That answer lives in `execution_cases` joined to the `execution_verdicts`
//! row of the same execution, so it is read once for the whole list instead of
//! asking per case.
//!
//! Ordering matches the case history (`started_at DESC`, then `execution_id
//! DESC`), so the list and the drawer cannot disagree about which run was the
//! last one.

use std::collections::BTreeMap;

use rusqlite::Connection;

use super::verdicts;

/// One case's newest result and the verdict kind recorded for that execution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastRun {
    /// `execution_cases.result` for the newest run (`通过` / `失败` / …).
    pub result: String,
    /// Verdict kind of that execution; empty when it was never triaged.
    pub verdict_kind: String,
}

/// Newest run per case. Empty when the tables are not there yet (a project
/// database created by an early build, or one that never ran anything).
pub fn by_case(conn: &Connection) -> BTreeMap<String, LastRun> {
    let mut out = BTreeMap::new();
    let Ok(mut statement) = conn.prepare(
        "SELECT case_id, result, execution_id FROM ( \
             SELECT ec.case_id AS case_id, ec.result AS result, ec.execution_id AS execution_id, \
                    ROW_NUMBER() OVER ( \
                        PARTITION BY ec.case_id \
                        ORDER BY e.started_at DESC, ec.execution_id DESC) AS rn \
             FROM execution_cases ec JOIN executions e ON e.id = ec.execution_id) \
         WHERE rn = 1",
    ) else {
        return out;
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?.unwrap_or_default(),
            row.get::<_, i64>(2)?,
        ))
    }) else {
        return out;
    };
    // Verdicts are read once, separately, so a database without the verdict
    // table still reports the last results.
    let triaged = verdicts::by_execution(conn);
    for (case_id, result, execution_id) in rows.filter_map(Result::ok) {
        let verdict_kind = triaged
            .get(&execution_id)
            .and_then(|verdict| verdict.get("kind"))
            .and_then(|kind| kind.as_str())
            .unwrap_or("")
            .to_string();
        out.insert(
            case_id,
            LastRun {
                result,
                verdict_kind,
            },
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE executions (id INTEGER PRIMARY KEY, name TEXT, status TEXT, started_at TEXT);
             CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL,
                case_id TEXT NOT NULL,
                result TEXT,
                duration_ms REAL,
                error_message TEXT);
             CREATE TABLE execution_verdicts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL,
                case_id TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT '',
                defect_id TEXT NOT NULL DEFAULT '');
             CREATE UNIQUE INDEX idx_execution_verdict_execution ON execution_verdicts (execution_id);",
        )
        .expect("schema");
        conn
    }

    fn execution(conn: &Connection, id: i64, started_at: &str) {
        conn.execute(
            "INSERT INTO executions (id, name, status, started_at) VALUES (?1, ?2, '已完成', ?3)",
            rusqlite::params![id, format!("run {id}"), started_at],
        )
        .expect("execution");
    }

    fn case_row(conn: &Connection, execution_id: i64, case_id: &str, result: &str) {
        conn.execute(
            "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, ?2, ?3)",
            rusqlite::params![execution_id, case_id, result],
        )
        .expect("case row");
    }

    #[test]
    fn the_newest_run_per_case_wins() {
        let conn = db();
        execution(&conn, 1, "2026-12-20T10:00:00");
        execution(&conn, 2, "2026-12-21T10:00:00");
        // case_a ran twice: the later execution decides.
        case_row(&conn, 1, "case_a", "失败");
        case_row(&conn, 2, "case_a", "通过");
        // case_b only ran in the older one.
        case_row(&conn, 1, "case_b", "失败");
        // case_c never ran at all → no entry.
        let runs = by_case(&conn);
        assert_eq!(runs["case_a"].result, "通过");
        assert_eq!(runs["case_b"].result, "失败");
        assert!(!runs.contains_key("case_c"));
    }

    #[test]
    fn a_triaged_execution_carries_its_verdict_kind() {
        let conn = db();
        execution(&conn, 1, "2026-12-20T10:00:00");
        case_row(&conn, 1, "case_a", "失败");
        case_row(&conn, 1, "case_b", "失败");
        verdicts::save(&conn, 1, "case_a", "environment", "台架掉线").expect("verdict");
        let runs = by_case(&conn);
        // The verdict is per execution: both rows see it, which is exactly what
        // the list needs (`needsCaseTriage` asks per row).
        assert_eq!(runs["case_a"].verdict_kind, "environment");
        assert_eq!(runs["case_b"].verdict_kind, "environment");
    }

    #[test]
    fn an_untriaged_run_has_no_verdict_kind() {
        let conn = db();
        execution(&conn, 1, "2026-12-20T10:00:00");
        case_row(&conn, 1, "case_a", "失败");
        let runs = by_case(&conn);
        assert_eq!(runs["case_a"].verdict_kind, "");
    }

    #[test]
    fn a_database_without_execution_tables_reports_nothing() {
        let conn = Connection::open_in_memory().expect("memory db");
        assert!(by_case(&conn).is_empty());
    }
}
