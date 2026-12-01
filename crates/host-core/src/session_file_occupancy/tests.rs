//! Phase 1 tests for the session file-occupancy registry.
//!
//! Covers the doc's acceptance criteria:
//! - two sessions claiming the same (dev, ino) with different display paths → two rows (one per session)
//! - a claim whose lease expired is reclaimed by `sweep_expired`
//! - claiming never fails or blocks when another session holds the row (contenders returned)
//! - release-by-session removes only that session's rows
//!
//! Fixture note: this machine's endpoint protection blocks the test process
//! from creating directories *or regular files* outside its own temp sandbox —
//! `tempfile::tempdir()`, a fixed on-disk `Database::open`, and even a plain
//! `File::create` into `D:\PiWorkspace\data\...` all die with `os error 5`.
//! (Proven this session: the host binary and a dedicated `--test` probe both
//! get `PermissionDenied` writing into that dir, while the desktop app — a
//! separately-allowed process — writes it fine.) So no file-backed DB is
//! possible from a test. Instead these tests use the one fixture the crate
//! already relies on in `db/tests.rs`: `Connection::open_in_memory()` + the
//! exact DDL the v36 migration applies. The table-creation/migration path
//! itself is covered by `db::session_file_occupancy_migration`'s tests.
//!
//! Note on "two rows": `claim` inserts a fresh UUID row with `DO NOTHING` on a
//! conflict, so it is a pure *add* — it never fails and never blocks. A session
//! that re-claims the same file while its previous lease is still live stacks a
//! second row; the expiry sweeper (`sweep_expired`) is what reclaims stale rows.
//! The "two rows for the same file" acceptance case is therefore exercised by
//! two *different* sessions — the collaboration scenario the registry exists for.

use super::*;
use crate::db::{now_ms, Database, SCHEMA_VERSION};
use rusqlite::{params, Connection};

const DEV: i64 = 1;
const INO: i64 = 12345;
const PROJECT: &str = r"D:\proj";

/// The exact table the v35→v36 migration applies
/// (`db::session_file_occupancy_migration::SESSION_FILE_OCCUPANCY_DDL`, which
/// is `pub(crate)` but not reachable from this module's path). Inlined here so
/// the in-memory fixture is created by the same DDL production uses, without
/// touching production visibility.
const SESSION_FILE_OCCUPANCY_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS session_file_occupancy (
  id            TEXT PRIMARY KEY,
  file_dev      INTEGER NOT NULL,
  file_ino      INTEGER NOT NULL,
  display_path  TEXT    NOT NULL,
  project_path  TEXT    NOT NULL,
  session_id    TEXT,
  state         TEXT    NOT NULL,
  claimed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_occupancy_identity
  ON session_file_occupancy (file_dev, file_ino);
CREATE INDEX IF NOT EXISTS idx_occupancy_session
  ON session_file_occupancy (session_id);
CREATE INDEX IF NOT EXISTS idx_occupancy_expiry
  ON session_file_occupancy (expires_at_ms);
"#;

/// In-memory `Database` carrying exactly the occupancy table, stamped at the
/// newest schema version. The table is created from
/// `SESSION_FILE_OCCUPANCY_DDL` — the same string the v35→v36 migration applies
/// — so the fixture matches a freshly migrated production database.
fn new_db() -> Database {
    let conn = Connection::open_in_memory().expect("open in-memory db");
    conn.execute_batch(SESSION_FILE_OCCUPANCY_DDL)
        .expect("create occupancy table");
    conn.pragma_update(None, "user_version", SCHEMA_VERSION)
        .expect("stamp newest version");
    Database {
        conn,
        data_dir: std::path::PathBuf::from(":"),
    }
}

/// Two sessions claiming the same (dev, ino) with different display paths must
/// yield two rows — one per session — and each claim reports the other as a
/// contender.
#[test]
fn two_sessions_same_inode_two_distinct_claims() {
    let db = new_db();
    let now = now_ms();

    let first = claim(&db, DEV, INO, r"D:\proj\src\main.rs", PROJECT, "sess-A", STATE_EDITING, now)
        .expect("first claim succeeds");
    assert!(first.contending_sessions.is_empty(), "first claim has no contenders");

    let second = claim(&db, DEV, INO, r"D:\proj\src\lib.rs", PROJECT, "sess-B", STATE_READING, now)
        .expect("second claim must not fail or block");
    assert_eq!(second.contending_sessions, vec!["sess-A".to_string()]);

    // One row per session, same identity, distinct display paths.
    let rows: Vec<(String, String)> = {
        let mut stmt = db
            .conn()
            .prepare("SELECT session_id, display_path FROM session_file_occupancy WHERE file_dev = ?1 AND file_ino = ?2")
            .expect("prepare");
        let it = stmt
            .query_map(params![DEV, INO], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .expect("query");
        it.collect::<rusqlite::Result<_>>().expect("rows")
    };
    assert_eq!(rows.len(), 2, "one row per session for the same (dev, ino)");
    assert!(rows.contains(&("sess-A".to_string(), r"D:\proj\src\main.rs".to_string())));
    assert!(rows.contains(&("sess-B".to_string(), r"D:\proj\src\lib.rs".to_string())));
}

/// A claim whose lease has expired is reclaimed by `sweep_expired`, and a live
/// claim on the same file survives the sweep.
#[test]
fn expired_claims_are_swept_live_claims_survive() {
    let db = new_db();
    let now = 1_000_000i64;

    // sess-A claimed long ago, lease (30s) long expired.
    claim(&db, DEV, INO, "old", PROJECT, "sess-A", STATE_EDITING, now - (OCCUPANCY_LEASE_MS + 1))
        .expect("insert expired claim");
    // sess-B claimed just now, lease still valid.
    claim(&db, DEV + 1, INO, "live", PROJECT, "sess-B", STATE_EDITING, now).expect("insert live claim");

    let swept = sweep_expired(&db, now).expect("sweep");
    assert_eq!(swept, 1, "exactly the one expired lease is reclaimed");

    assert_eq!(
        list_for_session(&db, "sess-A", now).unwrap().len(),
        0,
        "expired row gone"
    );
    let live = list_for_session(&db, "sess-B", now).unwrap();
    assert_eq!(live.len(), 1, "live lease survives the sweep");
    assert_eq!(live[0].state, STATE_EDITING);
}

/// Claiming never fails or blocks: three sessions on the same file all succeed,
/// and each later claimant sees the earlier holders as contenders.
#[test]
fn claim_never_fails_and_reports_contenders() {
    let db = new_db();
    let now = 0i64;

    let a = claim(&db, DEV, INO, "f", PROJECT, "sess-A", STATE_EDITING, now).unwrap();
    assert!(a.contending_sessions.is_empty());

    let b = claim(&db, DEV, INO, "f", PROJECT, "sess-B", STATE_READING, now).unwrap();
    assert_eq!(b.contending_sessions, vec!["sess-A".to_string()]);

    let c = claim(&db, DEV, INO, "f", PROJECT, "sess-C", STATE_EDITING, now).unwrap();
    assert_eq!(c.contending_sessions, vec!["sess-A".to_string(), "sess-B".to_string()]);

    // All three rows coexist on the same file identity.
    let count: i64 = db
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM session_file_occupancy WHERE file_dev = ?1 AND file_ino = ?2",
            params![DEV, INO],
            |r| r.get(0),
        )
        .expect("count");
    assert_eq!(count, 3);
}

/// `release_session` removes only the named session's rows, leaving others.
#[test]
fn release_by_session_removes_only_that_sessions_rows() {
    let db = new_db();
    let now = 0i64;

    for (i, sid) in ["sess-A", "sess-B", "sess-C"].iter().enumerate() {
        claim(&db, DEV + i as i64, INO + i as i64, "f", PROJECT, sid, STATE_EDITING, now)
            .expect("claim");
    }

    assert_eq!(
        release_session(&db, "sess-B").expect("release"),
        1,
        "only sess-B's row removed"
    );

    for (sid, expected) in [("sess-A", 1i64), ("sess-B", 0i64), ("sess-C", 1i64)] {
        let n: i64 = db
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM session_file_occupancy WHERE session_id = ?1",
                params![sid],
                |r| r.get(0),
            )
            .expect("count");
        assert_eq!(n, expected, "session {sid} expected {expected} row(s)");
    }
}

/// Phase 3: a write that lands on a file another live session holds must
/// surface the advisory note to the model. This is a focused test of the
/// note-building helper `advisory_note` driven by a real `claim` on an
/// in-memory DB: the first session holds the claim, the second session's
/// (would-be) write claim reports the first as a contender, and the note
/// built from that contender list names the holding session. It deliberately
/// does NOT drive the full `tools.execute` RPC handler — that path is the
/// same one-liner call into `advisory_note` the handler uses, plus the
/// `content["note"]` insertion, and the handler itself is exercised by the
/// app's integration surface.
#[test]
fn phase3_contended_write_yields_advisory_note_naming_the_other_session() {
    let db = new_db();
    let now = now_ms();

    // Session A holds an editing lease on the file.
    claim(&db, DEV, INO, "f", PROJECT, "sess-A", STATE_EDITING, now)
        .expect("first session claims");

    // Session B now writes the same file: its claim succeeds (never blocked)
    // and reports sess-A as the contender.
    let outcome = claim(&db, DEV, INO, "f", PROJECT, "sess-B", STATE_EDITING, now)
        .expect("contended claim must not fail or block");
    assert_eq!(
        outcome.contending_sessions,
        vec!["sess-A".to_string()],
        "claim reports the other holder"
    );

    let note = advisory_note(&outcome.contending_sessions)
        .expect("a contended write yields a note");
    assert!(
        note.contains("sess-A"),
        "note names the holding session, got: {note}"
    );
    assert!(
        note.contains("re-read"),
        "note tells the model to re-read before building on the change, got: {note}"
    );

    // No contention → no note: the result is unchanged.
    let solo = claim(&db, DEV + 1, INO, "g", PROJECT, "sess-C", STATE_EDITING, now)
        .expect("solo claim");
    assert!(advisory_note(&solo.contending_sessions).is_none());

    // A contender list of only blanks names nobody → no note.
    assert!(advisory_note(&["  ".to_string()]).is_none());
}
