use super::{create_migration_backup, Connection, Context, Path, Result};
use rusqlite::Transaction;

/// Whether `memories` already carries the column `name`.
///
/// Same guard as the v37 `injected_count` step: a real v37 profile lacks the
/// new columns, but a database whose tables were created by a newer schema has
/// them already, and a profile can carry the newest stamp while missing a
/// column (see `converge_current_shape`). Probing avoids "duplicate column".
fn memories_have_column(tx: &Transaction<'_>, name: &str) -> Result<bool> {
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('memories') WHERE name = ?1)",
        [name],
        |row| row.get(0),
    )?;
    Ok(has_column)
}

/// v38 gives memory a layer, an evidence chain and a freshness flag (ADR 0426).
///
/// Four additive columns on the one structured store ADR 0393 established:
///
/// * `layer` - `raw` for every existing row, so an upgraded profile recalls
///   exactly as it did before until a consolidation pass produces a higher
///   layer. The two higher check values are `observation` and `mental_model`.
/// * `evidence_ids` - JSON array of the `memories.id` a consolidated row was
///   built from; NULL on raw rows.
/// * `proof_count` - how many raw facts currently back a consolidated row; 0 on
///   raw rows.
/// * `stale` - 1 when a member of `evidence_ids` changed after this row was
///   written, so recall surfaces the doubt instead of trusting the summary
///   (ADR 0426 section 3).
///
/// There is no backfill beyond the `raw` default: nothing has been consolidated
/// yet, and inventing observations here would be a store the agent never wrote.
///
/// Idempotent, so the converge path can re-assert it on a profile that carries
/// the v38 stamp but somehow lacks a column.
pub(crate) fn ensure_memory_layer_columns(tx: &Transaction<'_>) -> Result<()> {
    if !memories_have_column(tx, "layer")? {
        tx.execute_batch(
            "ALTER TABLE memories ADD COLUMN layer TEXT NOT NULL DEFAULT 'raw' \
             CHECK (layer IN ('raw', 'observation', 'mental_model'));",
        )?;
    }
    if !memories_have_column(tx, "evidence_ids")? {
        tx.execute_batch("ALTER TABLE memories ADD COLUMN evidence_ids TEXT;")?;
    }
    if !memories_have_column(tx, "proof_count")? {
        tx.execute_batch(
            "ALTER TABLE memories ADD COLUMN proof_count INTEGER NOT NULL DEFAULT 0 \
             CHECK (proof_count >= 0);",
        )?;
    }
    if !memories_have_column(tx, "stale")? {
        tx.execute_batch(
            "ALTER TABLE memories ADD COLUMN stale INTEGER NOT NULL DEFAULT 0 \
             CHECK (stale IN (0, 1));",
        )?;
    }
    // Recall walks layers in order, so `layer` leads the scan index.
    tx.execute_batch(
        "DROP INDEX IF EXISTS memories_layer_scan; \
         CREATE INDEX memories_layer_scan \
             ON memories (layer, scope, superseded_by, created_at DESC);",
    )?;
    Ok(())
}

fn migrate_v37_to_v38_tx(tx: &Transaction<'_>) -> Result<()> {
    ensure_memory_layer_columns(tx)?;
    tx.pragma_update(None, "user_version", 38i64)?;
    Ok(())
}

pub(crate) fn migrate_v37_to_v38(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 37)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v37_to_v38_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v37 to v38 memory layers; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
#[path = "memory_layer_test.rs"]
mod tests;