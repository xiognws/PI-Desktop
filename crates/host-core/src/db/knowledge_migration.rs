//! Schema v50: the knowledge base tables.
//!
//! The knowledge base arrives from the PiPiAgent fork, where every scope had
//! its own project database and therefore created its tables lazily. PI-Desktop
//! keeps one database per install, so the tables belong to the schema: creating
//! them here means the first `knowledge.documents.list` is an ordinary read
//! instead of a write dressed up as a read.
//!
//! Scopes are rows, not files. Every knowledge table carries a `project_id`
//! column; the host writes a reserved key for personal knowledge and the
//! project's own id for a project scope (see
//! `crate::knowledge::knowledge_rpc::PERSONAL_PROJECT_ID`). One connection, one
//! migration path, one backup story.
//!
//! Additive only: no existing table, column, or row is touched, and every
//! statement is `IF NOT EXISTS`, so a database whose knowledge tables were
//! already bootstrapped by the module converges instead of failing.

use anyhow::{Context, Result};
use rusqlite::Connection;
use std::path::Path;

use super::backup::create_migration_backup;

pub(crate) const KNOWLEDGE_SCHEMA_VERSION: i64 = 50;

/// Create the knowledge tables inside an existing transaction.
///
/// Split from the file-level entry point so tests can roll the schema back and
/// so `ensure_knowledge_tables` stays the single definition of the tables
/// themselves.
pub(crate) fn migrate_v49_to_v50_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    crate::knowledge::store::ensure_knowledge_tables(tx)
        .map_err(|cause| anyhow::anyhow!("create knowledge base tables: {cause}"))?;
    tx.pragma_update(None, "user_version", KNOWLEDGE_SCHEMA_VERSION)?;
    Ok(())
}

pub(crate) fn migrate_v49_to_v50(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 49)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v49_to_v50_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v49 to v50 knowledge base tables; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, SCHEMA_VERSION};

    fn table_names(conn: &Connection) -> Vec<String> {
        let mut statement = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .expect("prepare table listing");
        let rows = statement
            .query_map([], |row| row.get::<_, String>(0))
            .expect("query table names");
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .expect("collect table names")
    }

    #[test]
    fn migration_creates_knowledge_tables_and_stamps_version() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).expect("open database");

        let tables = table_names(db.conn());
        assert!(
            tables.iter().any(|name| name.starts_with("knowledge_")),
            "knowledge tables missing after migration: {tables:?}"
        );

        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("read user_version");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn migration_converges_when_tables_already_exist() {
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("pi.sqlite");

        // First pass: a fresh database, migrated normally.
        {
            let db = Database::open(&path).expect("open database");
            assert!(table_names(db.conn())
                .iter()
                .any(|name| name.starts_with("knowledge_")));
        }

        // Second pass: re-running the v50 body against a database that already
        // has the tables must be a no-op, not a constraint failure.
        let db = Database::open(&path).expect("reopen database");
        let tx = db.conn().unchecked_transaction().expect("begin");
        migrate_v49_to_v50_tx(&tx).expect("re-run is idempotent");
        tx.commit().expect("commit");
    }
}
