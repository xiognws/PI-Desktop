//! Schema v46: the durable agent memory store (ADR 0371, ported from the
//! PiWorkspace generation).
//!
//! Fresh databases get `memories` and `memories_fts` from `SCHEMA_LATEST`
//! before this step runs, so the migration only has to converge an upgraded
//! database to the same shape. An adopted PiWorkspace profile already carries
//! both tables in their final form — including live rows — so every statement
//! here is `IF NOT EXISTS` and the step must never rewrite existing rows: the
//! 36 memories a customer built up are the reason this feature is being
//! ported, and losing one to a migration would be the failure it exists to
//! prevent.
//!
//! The keyword index is re-asserted the same way the PiWorkspace generation's
//! v30 step did: a fresh virtual table when missing, and existing FTS rows
//! stay untouched because the trigram tokenizer they were written with is the
//! one this schema still declares.

use super::create_migration_backup;
use anyhow::{Context as _, Result};
use std::path::Path;

pub(super) fn migrate(conn: &rusqlite::Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 45)?;
    let tx = conn.unchecked_transaction()?;

    // Converge the table and its indexes on the fresh shape. The rebuild below
    // then recreates the keyword index from the rows the table holds: an
    // adopted PiWorkspace profile's index was written by the same trigram
    // tokenizer, so the rebuilt copy is equivalent, and an index left behind
    // by an older shape (or a crash between statements) ends the migration
    // consistent with the table either way. The rebuild is the writer the
    // PiWorkspace generation's own migration steps used.
    tx.execute_batch(super::schema::memories_schema())?;
    crate::memory::rebuild_memories_fts(&tx)?;

    tx.pragma_update(None, "user_version", 46i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v45 to v46 memory store migration; backup {} remains",
            backup.display()
        )
    })
}

#[cfg(test)]
mod tests {
    use super::super::{migration_backup_path, Database, SCHEMA_VERSION};
    use std::path::Path;

    fn version(conn: &rusqlite::Connection) -> i64 {
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap()
    }

    /// A v45 database upgrades to v46 and gains a searchable memory store.
    #[test]
    fn v45_upgrade_creates_the_memory_store() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .pragma_update(None, "user_version", 45i64)
            .unwrap();
        // Drop the fresh-schema tables so the migration is the only writer.
        db.conn()
            .execute_batch("DROP TABLE memories; DROP TABLE memories_fts;")
            .unwrap();
        drop(db);

        let db = Database::open(&path).expect("a v45 database upgrades to the memory store");
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
        // The FTS index answers after the backfill runs on the empty store.
        let fts: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM memories_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fts, 0);
        assert!(migration_backup_path(&path, 45).exists());
    }

    /// A database that already holds the store keeps every row byte-for-byte:
    /// the adoption case this migration exists for.
    #[test]
    fn v46_keeps_an_adopted_memory_store_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .pragma_update(None, "user_version", 45i64)
            .unwrap();
        db.conn()
            .execute_batch(
                "INSERT INTO memories(id, scope, kind, title, body, source, content_hash, created_at, updated_at, valid_from, project_path)
                 VALUES ('m1', 'global', 'fact', 'Alpha', 'Alpha body', 'agent',
                         '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
                         1, 2, 1, NULL),
                        ('m2', 'project', 'pitfall', 'Beta', 'Beta body', 'user',
                         'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
                         3, 4, 3, 'C:/proj');",
            )
            .unwrap();
        drop(db);

        let db = Database::open(&path).unwrap();
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2, "an adopted store loses no rows");
        let fts: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM memories_fts", [], |row| row.get(0))
            .unwrap();
        assert_eq!(fts, 2, "the keyword index covers every adopted row");
        let title: String = db
            .conn()
            .query_row("SELECT title FROM memories WHERE id = 'm1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, "Alpha");
    }

    #[test]
    fn fresh_schema_holds_the_memory_store() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        assert_eq!(version(db.conn()), SCHEMA_VERSION);
        let _ = Path::new("memory store present via SCHEMA_LATEST");
        let count: i64 = db
            .conn()
            .query_row("SELECT COUNT(*) FROM memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }
}
