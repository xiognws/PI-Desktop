use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Schema v36 adds the session file-occupancy registry (ADR: concurrent
/// sessions see each other's file occupancy): a short-lived, self-expiring
/// lease per (file identity, session) so a session can be told another is
/// already on a file it is about to touch.
///
/// It is a claim/lease registry, not a lock: claiming never fails and never
/// blocks a write. Worktree isolation and merge conflict detection stay the
/// mechanisms that protect correctness; this table only informs. A crashed
/// session self-heals because every row carries an expiry the sweeper reclaims.
pub(crate) const SESSION_FILE_OCCUPANCY_DDL: &str = r#"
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

pub(crate) fn ensure_session_file_occupancy_table(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SESSION_FILE_OCCUPANCY_DDL)?;
    Ok(())
}

fn migrate_v35_to_v36_tx(tx: &Transaction<'_>) -> Result<()> {
    ensure_session_file_occupancy_table(tx)?;
    tx.pragma_update(None, "user_version", 36i64)?;
    Ok(())
}

pub(crate) fn migrate_v35_to_v36(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 35)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v35_to_v36_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v35 to v36 session file occupancy; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
#[path = "session_file_occupancy_test.rs"]
mod tests;
