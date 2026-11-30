/// The session checklist gains an identity and a shape (ADR 0420).
///
/// Until now a row was `(position, content, status, priority)`: a list, not a
/// plan. There was no way to say "this depends on that", so a model working a
/// ten-step task had no place to record the order it must respect, and the UI
/// could not show why an item was waiting.
///
/// This is an additive shape rather than a schema version: `SCHEMA_VERSION` is
/// shared with another in-flight chain and the columns are additive, so they are
/// asserted on every open by `converge_current_shape` — the same route the v29,
/// v34, v35 and v36 shapes take.
///
/// Three additive columns, no backfill beyond the identity:
///
/// * `item_id` — the name a dependency can point at. Derived as `t{position+1}`
///   for every existing row, which is exactly what the write path derives for a
///   submission that omits ids, so an upgraded database and a fresh one agree.
/// * `depends_on` — a JSON array of ids, `[]` for the overwhelming majority.
/// * `acceptance` — the sentence that says when the item is actually done,
///   NULL when the model did not write one.
///
/// Nothing is rewritten: the unique index is partial (`item_id <> ''`) so a row
/// written by a build that predates this column can never collide with another.
use super::Result;
use rusqlite::Transaction;

/// Additive shape assertion, run by `converge_current_shape` on every open.
pub(crate) fn ensure_todo_graph_columns(tx: &Transaction<'_>) -> Result<()> {
    let mut columns: Vec<String> = Vec::new();
    {
        let mut stmt = tx.prepare("PRAGMA table_info(session_todo)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for name in rows {
            columns.push(name?);
        }
    }
    // A database that has never had a checklist table gets it from the base
    // schema; nothing to converge here.
    if columns.is_empty() {
        return Ok(());
    }
    if !columns.iter().any(|c| c == "item_id") {
        tx.execute_batch("ALTER TABLE session_todo ADD COLUMN item_id TEXT NOT NULL DEFAULT '';")?;
    }
    if !columns.iter().any(|c| c == "depends_on") {
        tx.execute_batch(
            "ALTER TABLE session_todo ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';",
        )?;
    }
    if !columns.iter().any(|c| c == "acceptance") {
        tx.execute_batch("ALTER TABLE session_todo ADD COLUMN acceptance TEXT;")?;
    }
    // Rows written before the columns existed get the same id the write path
    // would derive for them, so `dependsOn` can name them after the upgrade.
    tx.execute_batch(
        "UPDATE session_todo SET item_id = 't' || (position + 1) WHERE item_id = '';
         CREATE UNIQUE INDEX IF NOT EXISTS idx_session_todo_item_id
           ON session_todo(session_id, item_id) WHERE item_id <> '';",
    )?;
    Ok(())
}

#[cfg(test)]
#[path = "todo_graph_test.rs"]
mod tests;
