//! Coverage for the v36 -> v37 `memories.injected_count` column.
//!
//! Mirrors `session_file_occupancy_test.rs`: an existing database must gain the
//! column without losing a memory, and the step itself must be proven directly
//! on a connection rather than only through `Database::open`.

use rusqlite::Connection;

use super::migrate_v36_to_v37;
use crate::db::{Database, SCHEMA_VERSION};

fn version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap()
}

fn has_column(conn: &Connection) -> bool {
    let mut stmt = conn.prepare("PRAGMA table_info(memories)").unwrap();
    let names: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    names.iter().any(|name| name == "injected_count")
}

/// A database that reached the current build with one memory row, then rewound
/// to the v36 shape: no `injected_count`, stamp 36.
fn v36_database_with_a_memory(path: &std::path::Path) -> (String, i64) {
    let db = Database::open(path).expect("open a current database");
    db.conn()
        .execute(
            "INSERT INTO memories
               (id, scope, kind, title, body, tags, source, confidence, pinned,
                content_hash, created_at, updated_at, valid_from)
             VALUES ('m1', 'global', 'fact', 'build timeout', 'cargo build takes 180s',
                     '[]', 'user', 0.9, 0, ?1, 1000, 1000, 1000)",
            rusqlite::params!["a".repeat(64)],
        )
        .expect("insert a memory");
    // Rewinding drops the column; SQLite cannot drop a column in place here, so
    // rebuild the table at the v36 shape.
    db.conn()
        .execute_batch(
            "ALTER TABLE memories RENAME TO memories_old;
             CREATE TABLE memories (
               id            TEXT PRIMARY KEY,
               scope         TEXT NOT NULL CHECK (scope IN ('global', 'project', 'session')),
               project_path  TEXT,
               session_id    TEXT,
               kind          TEXT NOT NULL CHECK (kind IN (
                               'fact', 'preference', 'decision', 'pitfall', 'procedure')),
               title         TEXT NOT NULL,
               body          TEXT NOT NULL,
               tags          TEXT NOT NULL DEFAULT '[]',
               source        TEXT NOT NULL,
               confidence    REAL NOT NULL DEFAULT 0.5,
               pinned        INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
               content_hash  TEXT NOT NULL,
               use_count     INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0),
               created_at    INTEGER NOT NULL,
               updated_at    INTEGER NOT NULL,
               last_used_at  INTEGER,
               valid_from    INTEGER NOT NULL,
               valid_until   INTEGER,
               superseded_by TEXT
             );
             INSERT INTO memories SELECT id, scope, project_path, session_id, kind, title,
               body, tags, source, confidence, pinned, content_hash, use_count, created_at,
               updated_at, last_used_at, valid_from, valid_until, superseded_by
               FROM memories_old;
             DROP TABLE memories_old;",
        )
        .expect("rewind to the v36 shape");
    db.conn()
        .pragma_update(None, "user_version", 36i64)
        .expect("stamp v36");
    drop(db);
    ("m1".to_string(), 1000)
}

#[test]
fn a_v36_database_gains_the_column_and_keeps_its_memories() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.keep().join("pi.sqlite");
    v36_database_with_a_memory(&path);

    let db = Database::open(&path).expect("upgrade the database in place");
    assert_eq!(version(db.conn()), SCHEMA_VERSION);
    assert!(
        has_column(db.conn()),
        "injected_count must exist after the step"
    );
    let (count, injected): (i64, i64) = db
        .conn()
        .query_row(
            "SELECT use_count, injected_count FROM memories WHERE id = 'm1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("read the memory back");
    assert_eq!(
        (count, injected),
        (0, 0),
        "an additive column must not change an existing row's counters"
    );
}

/// The step itself, driven on a connection, so the migration is proven without
/// the converge path covering for it.
#[test]
fn the_step_adds_the_column_and_stamps_the_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.keep().join("pi.sqlite");
    v36_database_with_a_memory(&path);

    let conn = Connection::open(&path).unwrap();
    migrate_v36_to_v37(&conn, &path).expect("run the step with a backup");
    assert_eq!(version(&conn), 37);
    assert!(has_column(&conn));
}
