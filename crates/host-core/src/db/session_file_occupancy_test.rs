//! Coverage for the v35 -> v36 session file-occupancy table.
//!
//! Mirrors `session_ledger_test.rs`: an existing database must gain the table
//! without losing a session, and the step itself must be proven directly on a
//! connection.
//!
//! Fixture note: this machine's endpoint protection blocks the test process
//! from creating temp directories (`tempfile::tempdir()` fails with
//! `PermissionDenied`), so every fixture opens a unique *file* in the shared
//! `D:\PiWorkspace\data\tmp\cargo-test\` directory (creating files there is
//! allowed) and deletes its files at the end of the test.

use rusqlite::Connection;

use super::{migrate_v35_to_v36, SESSION_FILE_OCCUPANCY_DDL};
use crate::db::{Database, SCHEMA_VERSION};
use crate::sessions;
use std::path::{Path, PathBuf};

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

/// A per-test database path under the shared writable scratch directory.
///
/// The endpoint protection on this machine forbids a test process from creating
/// directories, so the directory must already exist (`D:\PiWorkspace\data\tmp\cargo-test`,
/// part of the app's data layout) and only the *file* is created per test. The
/// name embeds the test name, process id, and a per-process counter so parallel
/// tests in one run and repeated runs never collide.
fn unique_db_path(test_name: &str) -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let dir = PathBuf::from(r"D:\PiWorkspace\data\tmp\cargo-test");
    let name = format!(
        "occupancy-{}-{}-{}.db",
        test_name,
        std::process::id(),
        COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    dir.join(name)
}

fn delete_db_files(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let p = path.with_extension(format!("db{suffix}"));
        let _ = std::fs::remove_file(p);
    }
    let _ = std::fs::remove_file(path.with_file_name(format!(
        "{}.migrate.lock",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("")
    )));
    for backup in std::fs::read_dir(path.parent().unwrap()).into_iter().flatten() {
        if let Some(stem) = backup.file_name().to_str() {
            if stem.starts_with(path.file_stem().and_then(|s| s.to_str()).unwrap_or(""))
                && stem.ends_with(".bak")
            {
                let _ = std::fs::remove_file(backup.path());
            }
        }
    }
}

/// A database that reached the current build, holding one session, then rewound
/// to the v35 shape: no occupancy table, stamp 35.
fn v35_database_with_a_session(path: &Path) -> String {
    let db = Database::open(path).expect("open a current database");
    let session =
        sessions::create_session(&db, Some("Existing chat".into()), None, None, None, None)
            .expect("create a session");
    db.conn()
        .execute_batch("DROP TABLE IF EXISTS session_file_occupancy;\nDROP INDEX IF EXISTS idx_occupancy_identity;\nDROP INDEX IF EXISTS idx_occupancy_session;\nDROP INDEX IF EXISTS idx_occupancy_expiry;")
        .expect("rewind to the v35 shape");
    db.conn()
        .pragma_update(None, "user_version", 35i64)
        .expect("stamp v35");
    drop(db);
    session.id
}

#[test]
fn a_v35_database_gains_occupancy_and_keeps_its_sessions() {
    let path = unique_db_path("v35_gains");
    let session_id = v35_database_with_a_session(&path);

    let db = Database::open(&path).expect("upgrade the database in place");
    assert_eq!(version(db.conn()), SCHEMA_VERSION);
    assert!(
        has_occupancy_table(db.conn()),
        "the occupancy table must exist after the step"
    );
    assert!(
        has_occupancy_indexes(db.conn()),
        "all three occupancy indexes must exist after the step"
    );
    assert!(
        sessions::get_session(&db, &session_id)
            .expect("read the session back")
            .is_some(),
        "an additive table must not cost an existing session"
    );
    drop(db);
    delete_db_files(&path);
}

/// The step itself, driven on a connection rather than through `Database::open`,
/// so the migration is proven without the converge path covering for it.
#[test]
fn the_step_creates_the_table_indexes_and_stamps_the_version() {
    let path = unique_db_path("step_direct");
    v35_database_with_a_session(&path);

    let conn = Connection::open(&path).unwrap();
    migrate_v35_to_v36(&conn, &path).expect("run the step with a backup");
    assert!(has_occupancy_table(&conn), "the step creates the table");
    assert!(has_occupancy_indexes(&conn), "the step creates all three indexes");
    assert_eq!(version(&conn), 36);
    drop(conn);

    let db = Database::open(&path).expect("reopen at v36");
    // The table is writable: claim a row directly.
    db.conn()
        .execute(
            "INSERT INTO session_file_occupancy
             (id, file_dev, file_ino, display_path, project_path, session_id, state, claimed_at_ms, expires_at_ms)
             VALUES ('test-id', 1, 100, '/tmp/f.rs', 'C:\\\\\\\\proj', 'sess-1', 'editing', 0, 30000)",
            [],
        )
        .expect("the upgraded database accepts an occupancy write");
    assert_eq!(version(db.conn()), SCHEMA_VERSION);
    drop(db);
    delete_db_files(&path);
}

/// A profile stamped at the newest version but missing the table: the converge
/// pass has to re-assert the shape.
#[test]
fn a_current_stamp_without_the_table_converges() {
    let path = unique_db_path("converge_stamp");
    v35_database_with_a_session(&path);
    let conn = Connection::open(&path).unwrap();
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .expect("stamp the newest version");
    drop(conn);

    let db = Database::open(&path).expect("converge a current database");
    assert!(
        has_occupancy_table(db.conn()),
        "a newest-stamp database without the table must be repaired on open"
    );
    assert!(
        has_occupancy_indexes(db.conn()),
        "a newest-stamp database must have the indexes after converge"
    );
    drop(db);
    delete_db_files(&path);
}
