//! Failure verdicts: what was decided about a red execution.
//!
//! A failed run says *that* it failed and nothing about *why*, so triage happens
//! in someone's head and is gone the next day. ReportPortal's vocabulary is the
//! one this follows — product bug, automation bug, system/environment issue, not
//! a defect — plus a free-text note. The decision is stored per execution, not
//! per case: in this engine an execution is one script run of one case, and the
//! verdict describes that run.
//!
//! One vocabulary ([`KINDS`]) so the route that validates a verdict and the page
//! that offers the choices cannot drift. The table is created on demand by
//! [`ensure`], the same way the verified-locator library is: it is additive, has
//! no rows to migrate, and a project that never triaged a failure is missing
//! nothing. Reads stay tolerant — a database without the table reports no
//! verdicts instead of failing the execution list.

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::{json, Value};

/// What a failure can be blamed on. Stored as written; the labels live in the
/// UI's status dictionary.
pub const KINDS: [&str; 4] = [
    "product_bug",
    "automation_bug",
    "environment",
    "not_a_defect",
];

/// A note is a sentence for the next reader, not a log dump.
pub const MAX_NOTE_CHARS: usize = 500;

pub fn is_known_kind(kind: &str) -> bool {
    KINDS.contains(&kind)
}

/// Create the table if it is not there yet, and widen a table created before
/// the defect link existed (`defect_id` arrived after the first release).
pub fn ensure(conn: &Connection) -> crate::Result<()> {
    conn.execute_batch(crate::schema::VERDICT_SCHEMA)?;
    let columns = crate::table_columns(conn, "execution_verdicts")?;
    if !columns.iter().any(|column| column == "defect_id") {
        conn.execute(
            "ALTER TABLE execution_verdicts ADD COLUMN defect_id TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    Ok(())
}

fn stamp() -> String {
    crate::cron::stamp(chrono::Local::now().naive_local())
}

/// Record (or replace) the verdict for one execution. A second call replaces
/// kind and note and keeps the first `created_at` — the row is the execution's,
/// and rewriting it must not pretend the triage only started now.
pub fn save(
    conn: &Connection,
    execution_id: i64,
    case_id: &str,
    kind: &str,
    note: &str,
) -> crate::Result<()> {
    let now = stamp();
    conn.execute(
        "INSERT INTO execution_verdicts (execution_id, case_id, kind, note, created_at, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?5) \
         ON CONFLICT(execution_id) DO UPDATE SET \
         case_id = excluded.case_id, kind = excluded.kind, note = excluded.note, \
         updated_at = excluded.updated_at",
        rusqlite::params![execution_id, case_id, kind, note, now],
    )?;
    Ok(())
}

/// Drop the verdict for one execution. `true` when a row was actually removed,
/// so the caller can tell "cleared" from "there was nothing to clear".
pub fn clear(conn: &Connection, execution_id: i64) -> crate::Result<bool> {
    let removed = conn.execute(
        "DELETE FROM execution_verdicts WHERE execution_id = ?1",
        [execution_id],
    )?;
    Ok(removed > 0)
}

/// Record which defect ticket this decision produced ("记为缺陷单").
///
/// `save` never touches this column, so re-deciding the same execution (or
/// editing the note) keeps the ticket that was already filed — the link is an
/// artifact of its own, not part of the wording.
pub fn link_defect(conn: &Connection, execution_id: i64, defect_id: &str) -> crate::Result<()> {
    conn.execute(
        "UPDATE execution_verdicts SET defect_id = ?1, updated_at = ?2 WHERE execution_id = ?3",
        rusqlite::params![defect_id, stamp(), execution_id],
    )?;
    Ok(())
}

/// `execution_id -> verdict`, empty when the table is absent.
pub fn by_execution(conn: &Connection) -> HashMap<i64, Value> {
    let Ok(mut statement) = conn.prepare(
        "SELECT execution_id, kind, note, created_at, updated_at, defect_id \
             FROM execution_verdicts",
    ) else {
        return HashMap::new();
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            row.get::<_, Option<String>>(3)?.unwrap_or_default(),
            row.get::<_, Option<String>>(4)?.unwrap_or_default(),
            row.get::<_, Option<String>>(5)?.unwrap_or_default(),
        ))
    }) else {
        return HashMap::new();
    };
    rows.filter_map(Result::ok)
        .map(
            |(execution_id, kind, note, created_at, updated_at, defect_id)| {
                (
                    execution_id,
                    json!({
                        "kind": kind,
                        "note": note,
                        "defect_id": defect_id,
                        "created_at": created_at,
                        "updated_at": updated_at,
                    }),
                )
            },
        )
        .collect()
}

/// Put `verdict` on each execution row: the recorded object, or `null` when the
/// execution was never triaged. Rows are matched on `id`.
pub fn attach(conn: &Connection, executions: &mut [Value]) {
    attach_by(conn, executions, "id");
}

/// Like [`attach`], for rows whose execution id sits under another key — the
/// case history rows carry it as `execution_id`. Same object, same null.
pub fn attach_by(conn: &Connection, rows: &mut [Value], id_key: &str) {
    let verdicts = by_execution(conn);
    for row in rows.iter_mut() {
        let Some(object) = row.as_object_mut() else {
            continue;
        };
        let Some(execution_id) = object.get(id_key).and_then(Value::as_i64) else {
            continue;
        };
        let verdict = verdicts.get(&execution_id).cloned().unwrap_or(Value::Null);
        object.insert("verdict".to_string(), verdict);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        ensure(&conn).expect("schema");
        conn
    }

    #[test]
    fn the_four_kinds_are_the_only_ones_accepted() {
        for kind in KINDS {
            assert!(is_known_kind(kind), "{kind}");
        }
        assert!(!is_known_kind("flaky"));
        assert!(!is_known_kind(""));
        assert!(!is_known_kind("PRODUCT_BUG"), "case matters");
    }

    #[test]
    fn saving_twice_replaces_the_decision_and_keeps_when_it_started() {
        let conn = db();
        save(&conn, 4, "case_a", "product_bug", "上电后无响应").expect("save");
        let first = by_execution(&conn);
        let created = first[&4]["created_at"].clone();
        conn.execute(
            "UPDATE execution_verdicts SET created_at = '2026-01-01T00:00:00' WHERE execution_id = 4",
            [],
        )
        .expect("backdate");
        save(&conn, 4, "case_a", "environment", "").expect("second save");
        let second = by_execution(&conn);
        assert_eq!(second[&4]["kind"], json!("environment"));
        assert_eq!(second[&4]["note"], json!(""));
        assert_eq!(
            second[&4]["created_at"],
            json!("2026-01-01T00:00:00"),
            "the first triage time survives"
        );
        assert_ne!(second[&4]["updated_at"], second[&4]["created_at"]);
        assert!(created.is_string());
        assert_eq!(second.len(), 1, "one verdict per execution");
    }

    #[test]
    fn clearing_removes_the_row_and_says_whether_there_was_one() {
        let conn = db();
        save(&conn, 9, "case_b", "not_a_defect", "").expect("save");
        assert!(clear(&conn, 9).expect("clear"));
        assert!(
            !clear(&conn, 9).expect("second clear"),
            "nothing left to clear"
        );
        assert!(by_execution(&conn).is_empty());
    }

    #[test]
    fn attach_hands_every_row_a_verdict_or_null() {
        let conn = db();
        save(&conn, 2, "case_a", "automation_bug", "定位器写错了").expect("save");
        let mut rows = vec![
            json!({ "id": 1, "status": "失败" }),
            json!({ "id": 2, "status": "失败" }),
        ];
        attach(&conn, &mut rows);
        assert_eq!(rows[0]["verdict"], Value::Null);
        assert_eq!(rows[1]["verdict"]["kind"], json!("automation_bug"));
        assert_eq!(rows[1]["verdict"]["note"], json!("定位器写错了"));
    }

    #[test]
    fn attach_by_reads_the_id_under_another_key() {
        let conn = db();
        save(&conn, 7, "case_a", "environment", "台架掉线").expect("save");
        let mut rows = vec![
            json!({ "execution_id": 6, "result": "失败" }),
            json!({ "execution_id": 7, "result": "失败" }),
            json!({ "result": "失败" }),
        ];
        attach_by(&conn, &mut rows, "execution_id");
        assert_eq!(rows[0]["verdict"], Value::Null);
        assert_eq!(rows[1]["verdict"]["kind"], json!("environment"));
        assert_eq!(rows[1]["verdict"]["note"], json!("台架掉线"));
        // A row without the key is left alone, not given a null verdict.
        assert!(rows[2].get("verdict").is_none());
    }

    #[test]
    fn a_database_without_the_table_reports_no_verdicts() {
        let conn = Connection::open_in_memory().expect("memory db");
        let mut rows = vec![json!({ "id": 1, "status": "失败" })];
        attach(&conn, &mut rows);
        assert_eq!(rows[0]["verdict"], Value::Null);
        assert!(by_execution(&conn).is_empty());
    }

    #[test]
    fn the_defect_link_survives_a_later_decision_change() {
        let conn = db();
        save(&conn, 4, "case_a", "product_bug", "上电后无响应").expect("save");
        link_defect(&conn, 4, "bug-1234").expect("link");
        assert_eq!(by_execution(&conn)[&4]["defect_id"], json!("bug-1234"));
        // Re-deciding keeps the ticket: the defect is an artifact of its own.
        save(&conn, 4, "case_a", "environment", "").expect("second save");
        let after = by_execution(&conn);
        assert_eq!(after[&4]["kind"], json!("environment"));
        assert_eq!(after[&4]["defect_id"], json!("bug-1234"));
    }

    #[test]
    fn an_older_verdict_table_gains_the_defect_column() {
        let conn = Connection::open_in_memory().expect("memory db");
        // The shape the first release created: no defect_id column at all.
        conn.execute_batch(
            "CREATE TABLE execution_verdicts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL,
                case_id TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL);",
        )
        .expect("old schema");
        ensure(&conn).expect("ensure widens");
        assert!(crate::table_columns(&conn, "execution_verdicts")
            .unwrap()
            .iter()
            .any(|name| name == "defect_id"));
        save(&conn, 1, "case_a", "product_bug", "").expect("save works on the widened table");
        link_defect(&conn, 1, "bug-9").expect("link");
        assert_eq!(by_execution(&conn)[&1]["defect_id"], json!("bug-9"));
    }
}
