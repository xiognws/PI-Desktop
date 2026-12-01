use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Whether `memories` already carries `injected_count`.
///
/// The step used to assume it did not. That holds for a real v36 profile, but not
/// for a database whose tables were created by a newer build and whose stamp was
/// then walked back — a fixture, a restored backup, or a fork that stamped a
/// version it never fully applied. `ALTER TABLE ... ADD COLUMN` is not idempotent,
/// so the step has to ask.
fn memories_have_injected_count(tx: &Transaction<'_>) -> Result<bool> {
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(false);
    }
    let mut stmt = tx.prepare("PRAGMA table_info(memories)")?;
    let columns = stmt.query_map([], |row| row.get::<_, String>(1))?;
    for name in columns {
        if name? == "injected_count" {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Schema v37 adds `injected_count` to `memories` (memory recall quality plan,
/// step 2): separates "how often this row appeared in a recall result" from
/// "how often the model acted on it". The new column starts at 0 for every
/// existing row — no backfill, so a memory that was injected 50 times but never
/// acted on is still a retention candidate.
fn migrate_v36_to_v37_tx(tx: &Transaction<'_>) -> Result<()> {
    if !memories_have_injected_count(tx)? {
        tx.execute_batch(
            "ALTER TABLE memories ADD COLUMN injected_count INTEGER NOT NULL DEFAULT 0 CHECK (injected_count >= 0);",
        )?;
    }
    // The index is recreated either way: `DROP`+`CREATE` converges whether the
    // column was just added or was already there.
    tx.execute_batch(
        "DROP INDEX IF EXISTS idx_memories_pinned;
         CREATE INDEX IF NOT EXISTS idx_memories_pinned
           ON memories(use_count DESC, injected_count DESC) WHERE pinned = 1;",
    )?;
    tx.pragma_update(None, "user_version", 37i64)?;
    Ok(())
}

pub(crate) fn migrate_v36_to_v37(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 36)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v36_to_v37_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v36 to v37 injected_count column; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
#[path = "memory_injected_count_test.rs"]
mod tests;
