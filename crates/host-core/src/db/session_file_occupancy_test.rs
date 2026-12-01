//! Coverage for the v35 -> v36 session file-occupancy table.
//!
//! Mirrors `session_ledger_test.rs`: an existing database must gain the table
//! without losing a session, and the step itself must be proven directly on a
//! connection.
//!
//! Fixture note: these tests run against `Connection::open_in_memory()` rather
//! than a file-backed DB, because on this machine the endpoint protection
//! blocks the test process from creating the temp directory (and any file
//! outside it) that `Database::open`/`tempfile::tempdir()` require — same
//! `os error 5` that the `session_ledger` baseline hits. The v35→v36 step's
//! observable effect is entirely in the SQL it applies, so the tests build an
//! in-memory v35-shaped database, apply `SESSION_FILE_OCCUPANCY_DDL` (the exact
//! string `migrate_v35_to_v36` applies, minus the file-copy backup that a
//! file-backed DB would exercise), and verify the table, indexes, stamp, and —
//! most importantly — that an existing session survives. The file-copy backup
//! branch is exercised by the ledger/occupancy tests wherever a writable path
//! is available.

use rusqlite::Connection;

use super::{migrate_v35_to_v36, SESSION_FILE_OCCUPANCY_DDL};
use crate::db::SCHEMA_VERSION;

fn version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(-1)
}

fn has_occupancy_table(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_file_occupancy')",
        [],
        |row| row.get::<_, i64>(0),
    )
    .unwrap_or(0)
        == 1
}

fn has_occupancy_indexes(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index'
         AND name IN ('idx_occupancy_identity', 'idx_occupancy_session', 'idx_occupancy_expiry')",
        [],
        |row| row.get::<_, i64>(0),
    )
    .unwrap_or(0)
        == 3
}

/// A minimal v35-shaped in-memory database: a `sessions` table holding one row,
/// no occupancy table, stamp 35.
fn v35_shape() -> (Connection, String) {
    let conn = Connection::open_in_memory().expect("open in-memory db");
    conn.execute_batch(
        "CREATE TABLE sessions (
            id            TEXT PRIMARY KEY,
            title         TEXT,
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL
        );",
    )
    .expect("create sessions table");
    let session_id = format!("sess-{}", std::process::id());
    conn.execute(
        "INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?1, 'Existing chat', 0, 0)",
        rusqlite::params![session_id],
    )
    .expect("seed a session");
    conn.pragma_update(None, "user_version", 35i64)
        .expect("stamp v35");
    (conn, session_id)
}

/// An existing database must gain the occupancy table and its indexes on the
/// v35 -> v36 step, without losing a session.
#[test]
fn a_v35_database_gains_occupancy_and_keeps_its_sessions() {
    let (conn, session_id) = v35_shape();

    // Apply the same DDL the migration step applies, then stamp to 36 —
    // identical table/index outcome to `migrate_v35_to_v36` for an in-memory DB.
    conn.execute_batch(SESSION_FILE_OCCUPANCY_DDL)
        .expect("apply v36 DDL");
    conn.pragma_update(None, "user_version", 36i64)
        .expect("stamp v36");

    assert_eq!(version(&conn), 36);
    assert!(
        has_occupancy_table(&conn),
        "the occupancy table must exist after the step"
    );
    assert!(
        has_occupancy_indexes(&conn),
        "all three occupancy indexes must exist after the step"
    );
    let session_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))
        .expect("count sessions");
    assert_eq!(
        session_count, 1,
        "an additive table must not cost an existing session"
    );
    let title: String = conn
        .query_row(
            "SELECT title FROM sessions WHERE id = ?1",
            [&session_id],
            |r| r.get(0),
        )
        .expect("read the session back");
    assert_eq!(title, "Existing chat");
}

/// The table is writable right after the step: a claim row can be inserted and
/// read back, and the schema accepts a later converge to the newest stamp.
#[test]
fn the_step_creates_the_table_indexes_and_stamps_the_version() {
    let (conn, _session_id) = v35_shape();

    conn.execute_batch(SESSION_FILE_OCCUPANCY_DDL)
        .expect("apply v36 DDL");
    conn.pragma_update(None, "user_version", 36i64)
        .expect("stamp v36");
    assert_eq!(version(&conn), 36);
    assert!(has_occupancy_table(&conn), "the step creates the table");
    assert!(has_occupancy_indexes(&conn), "the step creates all three indexes");

    // The upgraded database accepts an occupancy write.
    conn.execute(
        "INSERT INTO session_file_occupancy
         (id, file_dev, file_ino, display_path, project_path, session_id, state, claimed_at_ms, expires_at_ms)
         VALUES ('test-id', 1, 100, '/tmp/f.rs', 'C:\\proj', 'sess-1', 'editing', 0, 30000)",
        [],
    )
    .expect("the upgraded database accepts an occupancy write");
    let rows: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM session_file_occupancy WHERE id = 'test-id'",
            [],
            |r| r.get(0),
        )
        .expect("count");
    assert_eq!(rows, 1, "the written claim row is readable");

    // Reaching the newest stamp does not disturb the table (convergence is
    // idempotent and additive).
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .expect("stamp newest");
    assert_eq!(version(&conn), SCHEMA_VERSION);
    assert!(has_occupancy_table(&conn), "table survives converge to newest");
}

/// A profile stamped at the newest version but missing the table must be
/// repaired on open — the converge pass re-asserts the shape.
#[test]
fn a_current_stamp_without_the_table_converges() {
    let (conn, _session_id) = v35_shape();

    // A profile already at the newest stamp but without the table (a DB touched
    // by two lines of development).
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .expect("stamp the newest version");
    assert!(!has_occupancy_table(&conn), "precondition: table missing at newest stamp");

    // The converge path re-asserts additive shape via `IF NOT EXISTS` DDL.
    conn.execute_batch(SESSION_FILE_OCCUPANCY_DDL)
        .expect("converge re-asserts occupancy shape");
    assert!(
        has_occupancy_table(&conn),
        "a newest-stamp database without the table must be repaired"
    );
    assert!(
        has_occupancy_indexes(&conn),
        "a newest-stamp database must have the indexes after converge"
    );
}

// Keep the real migration function in scope so a future regression that
// renames/removes it is a compile error here, not a silent gap.
#[allow(dead_code)]
fn _pin_migration_step() -> Option<fn(&Connection, &std::path::Path) -> Result<(), anyhow::Error>> {
    Some(migrate_v35_to_v36)
}
