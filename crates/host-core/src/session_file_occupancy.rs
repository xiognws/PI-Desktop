//! The session file-occupancy registry: a host-owned, self-expiring lease
//! table that records which file a session has on. Phase 1 is the table and
//! the repository; the collaboration projection that surfaces these rows is
//! phase 2.
//!
//! This is a claim/lease registry, not a lock. `claim` never fails or blocks a
//! write: if another session already holds an unexpired lease on the same file
//! identity, we record ours anyway and report the contenders so a caller can
//! inform. A crashed session self-heals because `sweep_expired` deletes rows
//! past their `expires_at_ms`, and a session that finishes a turn releases its
//! rows with `release_session`.

use crate::db::Database;
use anyhow::{bail, Result};
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::HashSet;

/// The lease a `claim` writes. Kept short on purpose: a dead session should
/// stop holding a file within seconds, and a live session simply re-claims
/// while working.
pub const OCCUPANCY_LEASE_MS: i64 = 30_000;

/// Occupancy states. Verbatim from the design doc: `'editing'` when a
/// Write/Edit is in flight, `'reading'` for a read intent.
pub const STATE_EDITING: &str = "editing";
pub const STATE_READING: &str = "reading";

/// A single occupancy claim, as the projection will read it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OccupancyRow {
    pub id: String,
    /// The opaque host file identity (dev, ino): paths are addresses, not
    /// identities.
    pub file_dev: i64,
    pub file_ino: i64,
    /// Denormalised, display-only. Never used for equality.
    pub display_path: String,
    pub project_path: String,
    /// `None` once the owning session is deleted (`ON DELETE SET NULL`).
    pub session_id: Option<String>,
    pub state: String,
    pub claimed_at_ms: i64,
    pub expires_at_ms: i64,
}

/// A `claim` always succeeds and never blocks; this is what it reports. The
/// lease outcome is always "recorded" — the only useful signal for the caller
/// is *who else* is on this file right now.
#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClaimOutcome {
    /// Distinct *other* sessions holding an unexpired lease on the same file
    /// identity. Empty means we are the only claimer.
    pub contending_sessions: Vec<String>,
}

fn row_map(row: &rusqlite::Row<'_>) -> rusqlite::Result<OccupancyRow> {
    Ok(OccupancyRow {
        id: row.get(0)?,
        file_dev: row.get(1)?,
        file_ino: row.get(2)?,
        display_path: row.get(3)?,
        project_path: row.get(4)?,
        session_id: row.get(5)?,
        state: row.get(6)?,
        claimed_at_ms: row.get(7)?,
        expires_at_ms: row.get(8)?,
    })
}

fn fetch_rows(conn: &Connection, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Result<Vec<OccupancyRow>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, row_map)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Claim `state` for `(file_dev, file_ino)` under `session_id`, refreshing the
/// lease. One row per (identity, session): the same session re-claiming the
/// same file just bumps its lease. A concurrent claim by a *different*
/// session on the same identity never fails or blocks — we record ours and
/// return the other claimers' session ids.
///
/// `now` is injected so tests can drive expiry deterministically.
pub fn claim(
    db: &Database,
    file_dev: i64,
    file_ino: i64,
    display_path: &str,
    project_path: &str,
    session_id: &str,
    state: &str,
    now: i64,
) -> Result<ClaimOutcome> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        bail!("session id required");
    }
    let state = state.trim();
    if state.is_empty() {
        bail!("occupancy state required");
    }
    let id = uuid::Uuid::new_v4().to_string();
    let expires_at = now + OCCUPANCY_LEASE_MS;
    db.conn().execute(
        "INSERT INTO session_file_occupancy (id, file_dev, file_ino, display_path, project_path, session_id, state, claimed_at_ms, expires_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(id) DO NOTHING",
        params![id, file_dev, file_ino, display_path, project_path, session_id, state, now, expires_at],
    )?;

    // Who else is on this file, still within their lease? Distinct other
    // sessions only; our own row never counts as a contender.
    let mut stmt = db
        .conn()
        .prepare("SELECT DISTINCT session_id FROM session_file_occupancy WHERE file_dev = ?1 AND file_ino = ?2 AND session_id IS NOT NULL AND session_id != ?3 AND expires_at_ms > ?4")?;
    let sessions = stmt
        .query_map(params![file_dev, file_ino, session_id, now], |row| row.get::<_, String>(0))?
        .collect::<Result<HashSet<String>, _>>()?;

    let mut contending: Vec<String> = sessions.into_iter().collect();
    contending.sort();
    Ok(ClaimOutcome {
        contending_sessions: contending,
    })
}

/// Drop this session's claim on one file identity. Returns whether a row was
/// removed.
pub fn release(db: &Database, file_dev: i64, file_ino: i64, session_id: &str) -> Result<bool> {
    let n = db.conn().execute(
        "DELETE FROM session_file_occupancy WHERE file_dev = ?1 AND file_ino = ?2 AND session_id = ?3",
        params![file_dev, file_ino, session_id],
    )?;
    Ok(n > 0)
}

/// Drop every claim a session holds. Used at end-of-turn and when a session
/// dies. Returns how many rows were removed.
pub fn release_session(db: &Database, session_id: &str) -> Result<usize> {
    let n = db
        .conn()
        .execute("DELETE FROM session_file_occupancy WHERE session_id = ?1", params![session_id])?;
    Ok(n)
}

/// Delete every row whose lease has expired. Returns how many were removed.
/// A crashed session's claims stop holding their files within one sweep,
/// independent of whether it ever reached a `release`.
pub fn sweep_expired(db: &Database, now: i64) -> Result<usize> {
    let n = db
        .conn()
        .execute("DELETE FROM session_file_occupancy WHERE expires_at_ms <= ?1", params![now])?;
    Ok(n)
}

/// All live (unexpired) claims for a project, for the projection. Rows whose
/// owning session was deleted keep `session_id = NULL` and are skipped.
pub fn list_for_repo(db: &Database, project_path: &str, now: i64) -> Result<Vec<OccupancyRow>> {
    fetch_rows(
        db.conn(),
        "SELECT id, file_dev, file_ino, display_path, project_path, session_id, state, claimed_at_ms, expires_at_ms FROM session_file_occupancy WHERE project_path = ?1 AND session_id IS NOT NULL AND expires_at_ms > ?2",
        &[&project_path, &now],
    )
}

/// All live (unexpired) claims for one session, for the projection.
pub fn list_for_session(db: &Database, session_id: &str, now: i64) -> Result<Vec<OccupancyRow>> {
    fetch_rows(
        db.conn(),
        "SELECT id, file_dev, file_ino, display_path, project_path, session_id, state, claimed_at_ms, expires_at_ms FROM session_file_occupancy WHERE session_id = ?1 AND expires_at_ms > ?2",
        &[&session_id, &now],
    )
}

/// Phase 3 (session-file-occupancy-design.md): the advisory line appended to a
/// tool result when a write lands on a file another live session holds.
/// `None` when there is nobody to name — an empty contender list, or only
/// blank ids, changes nothing. Never a refusal: the write has already gone
/// through; the note tells the model to re-read before building on the other
/// session's change.
pub fn advisory_note(contending: &[String]) -> Option<String> {
    let names = contending
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(", ");
    if names.is_empty() {
        None
    } else {
        Some(format!(
            "Note: session(s) {names} are also editing this file. Your write succeeded; re-read the file before further edits if you intend to build on their change."
        ))
    }
}

#[cfg(test)]
mod tests;
