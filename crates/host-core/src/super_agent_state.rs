//! The supervisor's snapshot, where a restart can find it (ADR 0436).
//!
//! The kernel's supervisor decides, dispatches and records, and it keeps all of
//! that in memory. A restart therefore used to lose every queued event, every
//! worker and its report, and the decision log ADR 0417 wanted for training data —
//! which made "always on" true only until the next launch.
//!
//! Ownership follows the ledger's (ADR 0412): **host-core owns the table**, the
//! kernel produces and consumes the document, and the desktop's main process moves
//! it between the two (`superagent.state.get` / `superagent.state.put`). No
//! renderer access, no second store.
//!
//! The document is stored whole rather than normalised into trigger / worker /
//! report tables. The supervisor is the only reader, the document is exactly the
//! aggregate it already holds, and a normalised copy would be a second model of the
//! same state — the thing that drifts. The trade is deliberate: nothing here is
//! queryable except by router session.

use anyhow::{bail, Result};
use rusqlite::{params, OptionalExtension};

use crate::db::{now_ms, Database};

/// Longest document the store accepts, in bytes.
///
/// The supervisor's own bounds (1,024 seen trigger ids, 64 workers, its inbox and
/// spill capacities) keep a real snapshot far below this; the cap is here so a
/// caller cannot turn one row into a store of arbitrary size.
pub const MAX_STATE_BYTES: usize = 1024 * 1024;

/// One stored snapshot.
#[derive(Debug, Clone, PartialEq)]
pub struct SuperAgentState {
    /// The snapshot format the kernel wrote.
    pub format: i64,
    /// The document, as the kernel exported it.
    pub state_json: String,
    pub updated_at: i64,
}

fn session_key(router_session: &str) -> Result<&str> {
    let trimmed = router_session.trim();
    if trimmed.is_empty() {
        bail!("router session required");
    }
    if trimmed.chars().count() > 256 {
        bail!("router session too long");
    }
    Ok(trimmed)
}

/// The snapshot stored for a router session, if any.
pub fn load(db: &Database, router_session: &str) -> Result<Option<SuperAgentState>> {
    let key = session_key(router_session)?;
    let mut stmt = db.conn().prepare_cached(
        "SELECT format, state_json, updated_at FROM superagent_state WHERE router_session = ?1",
    )?;
    let row = stmt
        .query_row(params![key], |row| {
            Ok(SuperAgentState {
                format: row.get(0)?,
                state_json: row.get(1)?,
                updated_at: row.get(2)?,
            })
        })
        .optional()?;
    Ok(row)
}

/// Store one snapshot for a router session, replacing what was there.
///
/// Replace rather than merge: the document is the whole state, so merging two of
/// them would invent a state neither process had.
pub fn save(db: &Database, router_session: &str, format: i64, state_json: &str) -> Result<()> {
    let key = session_key(router_session)?;
    if state_json.len() > MAX_STATE_BYTES {
        bail!(
            "supervisor snapshot is {} bytes; the limit is {MAX_STATE_BYTES}",
            state_json.len()
        );
    }
    db.conn().execute(
        "INSERT INTO superagent_state (router_session, format, state_json, updated_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(router_session) DO UPDATE SET
           format = excluded.format,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at",
        params![key, format, state_json, now_ms()],
    )?;
    Ok(())
}

/// Forget a router session's snapshot: a supervisor that was turned off, or a
/// document a newer format replaced.
pub fn clear(db: &Database, router_session: &str) -> Result<()> {
    let key = session_key(router_session)?;
    db.conn().execute(
        "DELETE FROM superagent_state WHERE router_session = ?1",
        params![key],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh database file that outlives the test, like the other store tests:
    /// `keep` hands the directory over so nothing tries to delete an open file.
    fn database() -> Database {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.keep().join("pi.sqlite");
        Database::open(&path).expect("open")
    }

    #[test]
    fn a_saved_snapshot_comes_back_unchanged() {
        let db = database();
        assert!(load(&db, "router-main").unwrap().is_none());

        save(&db, "router-main", 1, r#"{"format":1,"triggers":["a"]}"#).unwrap();
        let stored = load(&db, "router-main").unwrap().expect("a row");
        assert_eq!(stored.format, 1);
        assert_eq!(stored.state_json, r#"{"format":1,"triggers":["a"]}"#);
        assert!(stored.updated_at > 0);
    }

    #[test]
    fn saving_again_replaces_instead_of_duplicating() {
        let db = database();
        save(&db, "router-main", 1, r#"{"format":1,"triggers":["a"]}"#).unwrap();
        save(
            &db,
            "router-main",
            1,
            r#"{"format":1,"triggers":["a","b"]}"#,
        )
        .unwrap();
        let stored = load(&db, "router-main").unwrap().expect("a row");
        assert!(stored.state_json.contains("\"b\""));
        let rows: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM superagent_state", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, 1);
    }

    #[test]
    fn sessions_do_not_share_a_row() {
        let db = database();
        save(&db, "router-a", 1, r#"{"format":1}"#).unwrap();
        save(&db, "router-b", 1, r#"{"format":1,"invalid":2}"#).unwrap();
        assert_eq!(
            load(&db, "router-a").unwrap().unwrap().state_json,
            r#"{"format":1}"#
        );
        assert!(load(&db, "router-b")
            .unwrap()
            .unwrap()
            .state_json
            .contains("invalid"));
        clear(&db, "router-a").unwrap();
        assert!(load(&db, "router-a").unwrap().is_none());
        assert!(load(&db, "router-b").unwrap().is_some());
    }

    #[test]
    fn an_empty_session_id_is_refused() {
        let db = database();
        assert!(save(&db, "  ", 1, "{}").is_err());
        assert!(load(&db, "  ").is_err());
    }

    #[test]
    fn an_oversized_document_is_refused_rather_than_truncated() {
        let db = database();
        let huge = "x".repeat(MAX_STATE_BYTES + 1);
        let error = save(&db, "router-main", 1, &huge).unwrap_err().to_string();
        assert!(error.contains("limit"), "{error}");
        assert!(load(&db, "router-main").unwrap().is_none());
    }
}
