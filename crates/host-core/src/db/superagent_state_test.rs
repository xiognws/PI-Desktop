//! Coverage for the v38 -> v39 supervisor snapshot (ADR 0436).
//!
//! The same two ways an additive table goes wrong the ledger test checks: an
//! existing database must gain it without losing a session, and a database already
//! stamped at the newest version but missing the table — a profile touched by two
//! lines of development — must converge instead of failing the first save.

use rusqlite::Connection;

use super::migrate_v38_to_v39;
use crate::db::{Database, SCHEMA_VERSION};
use crate::sessions;
use std::path::Path;

fn version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(-1)
}

fn has_state_table(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'superagent_state')",
        [],
        |row| row.get::<_, i64>(0),
    )
    .unwrap_or(0)
        == 1
}

/// A database that reached this build, holding one session, then rewound to the
/// v38 shape: no supervisor table, stamp 38.
fn v38_database_with_a_session(path: &Path) -> String {
    let db = Database::open(path).expect("open a current database");
    let session =
        sessions::create_session(&db, Some("Existing chat".into()), None, None, None, None)
            .expect("create a session");
    db.conn()
        .execute_batch("DROP TABLE superagent_state;")
        .expect("rewind to the v38 shape");
    db.conn()
        .pragma_update(None, "user_version", 38i64)
        .expect("stamp v38");
    drop(db);
    session.id
}

#[test]
fn a_v38_database_gains_the_snapshot_and_keeps_its_sessions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.keep().join("pi.sqlite");
    let session_id = v38_database_with_a_session(&path);

    let db = Database::open(&path).expect("upgrade the database in place");
    assert_eq!(version(db.conn()), SCHEMA_VERSION);
    assert!(
        has_state_table(db.conn()),
        "the supervisor table must exist after the step"
    );
    assert!(
        sessions::get_session(&db, &session_id)
            .expect("read the session back")
            .is_some(),
        "an additive table must not cost an existing session"
    );
    crate::super_agent_state::save(&db, "router-main", 1, r#"{"format":1}"#)
        .expect("the upgraded database accepts a snapshot write");
}

/// The step itself, driven on a connection rather than through `Database::open`, so
/// the migration is proven without the converge path covering for it.
#[test]
fn the_step_creates_the_table_and_stamps_the_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.keep().join("pi.sqlite");
    let session_id = v38_database_with_a_session(&path);

    let conn = Connection::open(&path).unwrap();
    migrate_v38_to_v39(&conn, &path).expect("run the step with a backup");
    assert!(has_state_table(&conn), "the step creates the table");
    assert_eq!(version(&conn), 39);
    drop(conn);

    let db = Database::open(&path).expect("reopen");
    crate::super_agent_state::save(&db, "router-main", 1, r#"{"format":1,"triggers":[]}"#)
        .expect("a written snapshot lands in the upgraded table");
    assert!(sessions::get_session(&db, &session_id)
        .expect("read the session back")
        .is_some());
}

/// A profile stamped at the newest version but missing the table: the converge pass
/// re-asserts the shape, because the version chain skips every step for a current
/// stamp.
#[test]
fn a_current_stamp_without_the_table_converges() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.keep().join("pi.sqlite");
    let session_id = v38_database_with_a_session(&path);
    let conn = Connection::open(&path).unwrap();
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .expect("stamp the newest version");
    drop(conn);

    let db = Database::open(&path).expect("converge a current database");
    assert!(
        has_state_table(db.conn()),
        "a newest-stamp database without the table must be repaired on open"
    );
    crate::super_agent_state::save(&db, "router-main", 1, r#"{"format":1}"#)
        .expect("the converged database accepts a snapshot write");
    assert!(sessions::get_session(&db, &session_id)
        .expect("read the session back")
        .is_some());
}
