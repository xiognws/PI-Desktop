//! Schema v39 adds the supervisor snapshot (ADR 0436).
//!
//! One row per router session, holding the document the kernel's supervisor
//! exports. Additive and empty by default: an installation that never turns the
//! supervisor on carries an empty table, and one that does gets its queued events,
//! workers and reports back after a restart instead of starting from nothing.

use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

pub(crate) const SUPERAGENT_STATE_DDL: &str = "\
CREATE TABLE IF NOT EXISTS superagent_state (
  router_session TEXT PRIMARY KEY,
  -- The snapshot format the writer used. A reader that does not recognise it
  -- restores nothing rather than acting on a document it cannot interpret.
  format         INTEGER NOT NULL,
  -- The document itself: bounded by `super_agent_state::MAX_STATE_BYTES`.
  state_json     TEXT NOT NULL,
  updated_at     INTEGER NOT NULL
);
";

pub(crate) fn ensure_superagent_state_table(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(SUPERAGENT_STATE_DDL)?;
    Ok(())
}

fn migrate_v38_to_v39_tx(tx: &Transaction<'_>) -> Result<()> {
    ensure_superagent_state_table(tx)?;
    tx.pragma_update(None, "user_version", 39i64)?;
    Ok(())
}

pub(crate) fn migrate_v38_to_v39(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 38)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v38_to_v39_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v38 to v39 supervisor snapshot; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
#[path = "superagent_state_test.rs"]
mod tests;
