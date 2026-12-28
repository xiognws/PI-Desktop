use super::{create_migration_backup, Connection, Context, Path, Result};

/// The credit multiplier a provider reports for a model, verbatim (for example
/// "x0.29 credits"). Stored as reported text: the value is not normalized by
/// the host, and a row without one stays NULL rather than defaulting, because
/// an unknown multiplier is not the same as a zero-rated one.
pub(crate) fn migrate_reported_credits(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 50)?;
    let tx = conn.unchecked_transaction()?;
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('models') WHERE name = 'reported_credits')",
        [],
        |row| row.get(0),
    )?;
    if !has_column {
        // The previous cache never carried a multiplier, so every existing row
        // is genuinely unknown and must stay NULL.
        tx.execute_batch("ALTER TABLE models ADD COLUMN reported_credits TEXT;")?;
    }
    tx.pragma_update(None, "user_version", 51i64)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v50 to v51 migration; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::db::{Database, SCHEMA_VERSION};

    #[test]
    fn upgrade_leaves_existing_rows_without_a_multiplier() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        db.conn()
            .execute_batch(
                "ALTER TABLE models DROP COLUMN reported_credits;
                 INSERT INTO providers(id, name, vendor_key, type, protocol, auth_kind, created_at, updated_at)
                 VALUES ('relay', 'Relay', 'custom', 'openai_compatible', 'openai_compatible', 'none', 0, 0);
                 INSERT INTO models(provider_id, model_id, display_name, source, discovery_state, updated_at)
                 VALUES ('relay', 'model', 'Model', 'discovered', 'published', 0);
                 PRAGMA user_version = 50;",
            )
            .unwrap();
        drop(db);

        let upgraded = Database::open(&path).unwrap();
        let version: i64 = upgraded
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let rows = crate::providers::list_models(&upgraded, Some("relay")).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].reported_credits, None);
        assert!(super::super::migration_backup_path(&path, 50).is_file());
    }
}
