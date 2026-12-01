//! Coverage for the v37 -> v38 memory layer columns (ADR 0426).
//!
//! Mirrors `memory_injected_count_test.rs`: an existing database must gain the
//! layer columns without losing a memory and with every row reading back as
//! `raw`, the step must be safe to run twice, and the converge path must
//! re-assert it on a profile that already carries the v38 stamp.

use rusqlite::Connection;

use super::{ensure_memory_layer_columns, migrate_v37_to_v38};
use crate::db::{Database, SCHEMA_VERSION};

fn version(conn: &Connection) -> i64 {
    conn.query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap()
}

fn columns(conn: &Connection) -> Vec<String> {
    let mut stmt = conn.prepare("PRAGMA table_info(memories)").unwrap();
    let names: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .filter_map(Result::ok)
        .collect();
    names
}

fn has_column(conn: &Connection, name: &str) -> bool {
    columns(conn).iter().any(|column| column == name)
}

/// A database that reached the current build with two memory rows, then rewound
/// to the v37 shape: layer columns absent, stamp 37.
fn v37_database_with_memories(path: &std::path::Path) {
    let db = Database::open(path).expect("open a current database");
    db.conn()
        .execute_batch(
            "INSERT INTO memories
               (id, scope, kind, title, body, tags, source, confidence, pinned,
                content_hash, created_at, updated_at, valid_from)
             VALUES
               ('m1', 'global', 'fact', 'build timeout', 'cargo build takes 180s',
                '[]', 'user', 0.9, 0, 'seed-one', 1000, 1000, 1000),
               ('m2', 'project', 'pitfall', 'temp dir locked',
                'the temp directory is locked by the other session',
                '[]', 'agent', 0.8, 0, 'seed-two', 2000, 2000, 2000);",
        )
        .expect("insert memories");
    // Rewind to the v37 shape: rebuild `memories` without the layer columns.
    db.conn()
        .execute_batch(
            "ALTER TABLE memories RENAME TO memories_old;
             CREATE TABLE memories (
                 id TEXT PRIMARY KEY,
                 scope TEXT NOT NULL,
                 project_path TEXT,
                 session_id TEXT,
                 kind TEXT NOT NULL,
                 title TEXT NOT NULL,
                 body TEXT NOT NULL,
                 tags TEXT NOT NULL,
                 source TEXT NOT NULL,
                 confidence REAL NOT NULL,
                 pinned INTEGER NOT NULL,
                 use_count INTEGER NOT NULL DEFAULT 0,
                 injected_count INTEGER NOT NULL DEFAULT 0,
                 content_hash TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL,
                 last_used_at INTEGER,
                 valid_from INTEGER NOT NULL,
                 valid_until INTEGER,
                 superseded_by TEXT
             );
             INSERT INTO memories SELECT
                 id, scope, project_path, session_id, kind, title, body, tags,
                 source, confidence, pinned, use_count, injected_count,
                 content_hash, created_at, updated_at, last_used_at, valid_from,
                 valid_until, superseded_by
             FROM memories_old;
             DROP TABLE memories_old;
             PRAGMA user_version = 37;",
        )
        .expect("rewind to the v37 shape");
    drop(db);
}

#[test]
fn v37_database_gains_the_layer_columns_and_keeps_its_rows() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("v37.sqlite");
    v37_database_with_memories(&path);

    let conn = Connection::open(&path).expect("reopen");
    assert_eq!(version(&conn), 37);
    assert!(!has_column(&conn, "layer"), "precondition: no layer column");

    migrate_v37_to_v38(&conn, &path).expect("run the step with a backup");

    assert_eq!(version(&conn), 38);
    for column in ["layer", "evidence_ids", "proof_count", "stale"] {
        assert!(has_column(&conn, column), "{column} must exist after v38");
    }

    // Nothing is lost, and every pre-existing row is raw with no evidence.
    let rows: Vec<(String, String, i64, i64)> = {
        let mut stmt = conn
            .prepare(
                "SELECT id, layer, proof_count, stale FROM memories ORDER BY id",
            )
            .unwrap();
        stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .unwrap()
        .filter_map(Result::ok)
        .collect()
    };
    assert_eq!(rows.len(), 2, "both memories survive the migration");
    assert_eq!(rows[0], ("m1".to_string(), "raw".to_string(), 0, 0));
    assert_eq!(rows[1], ("m2".to_string(), "raw".to_string(), 0, 0));

    let evidence: Option<String> = conn
        .query_row("SELECT evidence_ids FROM memories WHERE id = 'm1'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert!(evidence.is_none(), "raw rows carry no evidence chain");
}

#[test]
fn the_layer_columns_converge_instead_of_failing_on_a_second_run() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("converge.sqlite");
    let db = Database::open(&path).expect("open a current database");
    let conn = db.conn();

    // The fresh schema already has them; re-asserting must be a no-op, not a
    // "duplicate column" error. This is the converge path's whole contract.
    let tx = conn.unchecked_transaction().unwrap();
    ensure_memory_layer_columns(&tx).expect("first ensure");
    ensure_memory_layer_columns(&tx).expect("second ensure must be idempotent");
    tx.commit().unwrap();

    assert_eq!(version(conn), SCHEMA_VERSION);
}

#[test]
fn a_consolidated_row_carries_its_evidence_chain() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("evidence.sqlite");
    let db = Database::open(&path).expect("open a current database");
    db.conn()
        .execute_batch(
            r#"INSERT INTO memories
               (id, scope, kind, title, body, tags, source, confidence, pinned,
                content_hash, created_at, updated_at, valid_from, layer,
                evidence_ids, proof_count, stale)
             VALUES
               ('m1', 'global', 'fact', 'build timeout', 'cargo build takes 180s',
                '[]', 'user', 0.9, 0, 'seed-one', 1000, 1000, 1000, 'raw', NULL, 0, 0),
               ('o1', 'global', 'fact', 'slow builds',
                'builds in this project are expensive', '[]', 'agent', 0.85, 0,
                'obs-one', 2000, 2000, 2000, 'observation', '["m1"]', 1, 0);"#,
        )
        .expect("insert raw and observation rows");

    let (layer, evidence, proof, stale): (String, String, i64, i64) = db
        .conn()
        .query_row(
            "SELECT layer, evidence_ids, proof_count, stale FROM memories WHERE id = 'o1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(layer, "observation");
    assert_eq!(evidence, "[\"m1\"]");
    assert_eq!(proof, 1);
    assert_eq!(stale, 0);
}

#[test]
fn the_layer_check_rejects_an_unknown_value() {
    let dir = tempfile::tempdir().expect("temp dir");
    let path = dir.path().join("check.sqlite");
    let db = Database::open(&path).expect("open a current database");
    let rejected = db.conn().execute(
        "INSERT INTO memories
           (id, scope, kind, title, body, tags, source, confidence, pinned,
            content_hash, created_at, updated_at, valid_from, layer)
         VALUES ('bad', 'global', 'fact', 't', 'b', '[]', 'user', 0.9, 0,
                 'bad-one', 1000, 1000, 1000, 'summary')",
        [],
    );
    assert!(
        rejected.is_err(),
        "only raw / observation / mental_model are layers"
    );
}