//! Schema v49: retire the inherited Windows PowerShell default (ADR 0456).
//!
//! ADR 0406 moved the Windows default to Git Bash, but its stated consequence
//! — "a persisted `defaultCommandShell` is untouched" — left installed apps
//! on Windows PowerShell forever: the settings page persists the object it
//! was shown, and what it showed before 0406 was the old default. A stored
//! `windows-powershell` cannot be told apart from a deliberate choice, and
//! the 2026-12-10 field incident showed what that ambiguity costs: on a
//! deployment host whose endpoint protection scores behaviour, the app kept
//! spawning the flagged shape (`powershell.exe` from an unsigned host),
//! every spawn was held, and every Bash command timed out for hours.
//!
//! It follows the v48 memory store step because the fork's v46 Smart-mode
//! column and the upstream v46 goal identity already share the v45 to v47
//! range, which pushes this step to the next version.
//!
//! This step retires exactly one value — a stored `windows-powershell`
//! becomes the platform default (Git Bash on Windows). It runs once at the
//! version gate, so a choice the user makes afterwards is honoured on every
//! later launch. A machine without Git Bash is unaffected by the rewrite
//! itself: the catalog's availability fallback already reports the
//! effective shell, and the settings row says so.

use super::*;
use crate::tools::shell::{default_shell_id, WINDOWS_POWERSHELL_ID};

pub(crate) fn migrate_v48_to_v49_tx(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    let existing: Option<String> = tx
        .query_row(
            "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(raw) = existing {
        let mut settings: Value = serde_json::from_str(&raw)
            .with_context(|| "app settings JSON is malformed during the v48 to v49 migration")?;
        let mut changed = false;
        if let Some(object) = settings.as_object_mut() {
            if object.get("defaultCommandShell")
                == Some(&Value::String(WINDOWS_POWERSHELL_ID.to_string()))
            {
                // The platform default can never be the retired value (Git Bash
                // on Windows, bash elsewhere); the guard keeps that invariant
                // explicit rather than assumed.
                let replacement = default_shell_id();
                if replacement != WINDOWS_POWERSHELL_ID {
                    object.insert(
                        "defaultCommandShell".to_string(),
                        Value::String(replacement.to_string()),
                    );
                    changed = true;
                }
            }
        }
        if changed {
            tx.execute(
                "UPDATE kv SET value_json = ?1, updated_at = ?2
                 WHERE ns = 'app' AND key = 'app'",
                params![settings.to_string(), now_ms()],
            )?;
        }
    }
    tx.pragma_update(None, "user_version", 49i64)?;
    Ok(())
}

pub(crate) fn migrate_v48_to_v49(conn: &Connection, path: &Path) -> Result<()> {
    let backup = create_migration_backup(conn, path, 48)?;
    let tx = conn.unchecked_transaction()?;
    migrate_v48_to_v49_tx(&tx)?;
    tx.commit().with_context(|| {
        format!(
            "commit schema v48 to v49 inherited shell default retirement; backup {} remains",
            backup.display()
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Database, SCHEMA_VERSION};

    fn seeded_v48_database(dir: &Path, shell: Option<&str>) -> PathBuf {
        let path = dir.join("pi.sqlite");
        let db = Database::open(&path).unwrap();
        if let Some(shell) = shell {
            let settings =
                format!("{{\"defaultMode\":\"agent\",\"defaultCommandShell\":\"{shell}\"}}");
            db.conn()
                .execute(
                    "INSERT INTO kv (ns, key, value_json, updated_at)
                     VALUES ('app', 'app', ?1, 1)",
                    [settings],
                )
                .unwrap();
        }
        db.conn().pragma_update(None, "user_version", 48).unwrap();
        drop(db);
        path
    }

    fn stored_app_settings(conn: &Connection) -> Option<Value> {
        let raw: String = conn
            .query_row(
                "SELECT value_json FROM kv WHERE ns = 'app' AND key = 'app'",
                [],
                |row| row.get(0),
            )
            .ok()?;
        serde_json::from_str::<Value>(&raw).ok()
    }

    #[test]
    fn an_inherited_powershell_default_is_retired_to_the_platform_default() {
        let dir = tempfile::tempdir().unwrap();
        let path = seeded_v48_database(dir.path(), Some(WINDOWS_POWERSHELL_ID));
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION, "the step ran on open");
        let settings = stored_app_settings(db.conn()).expect("the settings row survives");
        let shell = settings["defaultCommandShell"].as_str().unwrap();
        assert_eq!(
            shell,
            default_shell_id(),
            "the inherited value becomes the platform default"
        );
        assert_ne!(shell, WINDOWS_POWERSHELL_ID);
    }

    #[test]
    fn a_persisted_choice_of_another_shell_survives_the_step() {
        // The retirement touches only the retired default itself: a user who
        // stored a different entry keeps it, on every later launch.
        let dir = tempfile::tempdir().unwrap();
        let path = seeded_v48_database(dir.path(), Some("cmd"));
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let settings = stored_app_settings(db.conn()).expect("the settings row survives");
        assert_eq!(
            settings["defaultCommandShell"].as_str().unwrap(),
            "cmd",
            "an explicit choice is not rewritten"
        );
    }

    #[test]
    fn a_missing_shell_setting_is_not_created_by_the_step() {
        // No stored settings at all means the catalog default already applies;
        // the step must not invent a row just to have one to fix.
        let dir = tempfile::tempdir().unwrap();
        let path = seeded_v48_database(dir.path(), None);
        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert!(
            stored_app_settings(db.conn()).is_none(),
            "no settings row is fabricated"
        );
    }

    #[test]
    fn the_step_is_idempotent_on_an_already_migrated_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = seeded_v48_database(dir.path(), Some(WINDOWS_POWERSHELL_ID));
        let db = Database::open(&path).unwrap();
        let retired = stored_app_settings(db.conn()).unwrap();
        // A second pass over the already-retired value changes nothing.
        let tx = db.conn().unchecked_transaction().unwrap();
        migrate_v48_to_v49_tx(&tx).unwrap();
        tx.commit().unwrap();
        assert_eq!(stored_app_settings(db.conn()).unwrap(), retired);
        let version: i64 = db
            .conn()
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        // The step stamps the version it produces, not this build's newest one.
        // Naming 49 keeps the assertion true across later bumps: what is under
        // test is this step's own contract, and the steps above it are what move
        // the file on to the current version.
        assert_eq!(version, 49);
    }
}
