//! One-time migration of the pre-checkout and previous-checkout layouts.
//!
//! `main` and `sync` call [`migrate_legacy_once`] once the clone succeeds. It
//! never deletes an original: a failed copy keeps the source in place and
//! leaves the marker absent, so the next sync retries.
//!
//! Two layouts exist in the field. The pre-checkout tree (`<dataDir>/AutoTest/
//! workspace/projects`) predates the repository entirely; the previous checkout
//! (`<dataDir>/AutoTest/frameworks`) kept run-time data and generated scripts
//! inside the repository. Neither may stay where it is: the current checkout is
//! a git repository users commit from, so run-time data lives beside it and only
//! `target/` is committed.

use std::path::Path;

use serde_json::Value;

use super::repo::validate_project_name;
use crate::config::Paths;

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Point each migrated script row at the generated file in the checkout's
/// `target/<display name>/`, copying the file there when it is not already
/// present. The original project directory is left untouched so a failed
/// migration can always be retried.
fn remap_script_paths(project_dir: &Path, fallback_name: &str, repo: &Path) -> Result<(), String> {
    let db_path = project_dir.join("data.db");
    if !db_path.is_file() {
        return Ok(());
    }
    let display = std::fs::read_to_string(project_dir.join("project.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|config| {
            config
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| fallback_name.to_string());
    let display = validate_project_name(&display).unwrap_or_else(|_| fallback_name.to_string());
    let target_dir = repo.join("target").join(display);

    let conn = rusqlite::Connection::open(&db_path).map_err(|error| error.to_string())?;
    let rows: Vec<(String, String, String)> = conn
        .prepare("SELECT id, name, filepath FROM scripts WHERE filepath IS NOT NULL")
        .map_err(|error| error.to_string())?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .collect();
    for (id, name, filepath) in rows {
        let file_name = Path::new(&filepath)
            .file_name()
            .map(|part| part.to_string_lossy().into_owned())
            .unwrap_or(name);
        let destination = target_dir.join(file_name);
        if !destination.exists() {
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let _ = std::fs::copy(Path::new(&filepath), &destination);
        }
        conn.execute(
            "UPDATE scripts SET filepath = ?1 WHERE id = ?2",
            rusqlite::params![destination.to_string_lossy(), id],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// One-time, non-destructive migration of the pre-checkout layout into
/// `<repo>/autotest-data/`. Existing targets are never overwritten; a failed
/// copy leaves the original in place and keeps the marker absent so the next
/// sync retries.
pub fn migrate_legacy_once(paths: &Paths) -> Result<Vec<String>, String> {
    // Run-time data no longer lives inside the checkout, so the marker and the
    // destination root come from `target_workspace`, never from `repo_dir`.
    let data_root = paths
        .target_workspace
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| paths.repo_dir.join("autotest-data"));
    let marker = data_root.join(".migrated");
    if marker.exists() {
        return Ok(Vec::new());
    }
    std::fs::create_dir_all(&data_root).map_err(|error| error.to_string())?;
    let mut changes = Vec::new();
    let mut failed = false;

    if paths.legacy_platform_db.is_file() && !paths.target_platform_db.is_file() {
        if let Some(parent) = paths.target_platform_db.parent() {
            if let Err(error) = std::fs::create_dir_all(parent) {
                tracing::warn!(%error, "could not create migrated database directory");
                failed = true;
            }
        }
        match std::fs::copy(&paths.legacy_platform_db, &paths.target_platform_db) {
            Ok(_) => changes.push("platform.db".to_string()),
            Err(error) => {
                tracing::warn!(%error, "platform.db migration failed; original kept");
                failed = true;
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir(&paths.legacy_workspace) {
        for entry in entries.flatten() {
            let source = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let destination = paths.target_workspace.join(&name);
            if destination.exists() {
                continue;
            }
            match copy_dir(&source, &destination) {
                Ok(()) => {
                    changes.push(format!("projects/{name}"));
                    if let Err(error) = remap_script_paths(&destination, &name, &paths.repo_dir) {
                        tracing::warn!(%error, project = %name, "script path remap failed");
                        failed = true;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, project = %name, "project migration failed; original kept");
                    failed = true;
                }
            }
        }
    }

    // The previous checkout (`<dataDir>/AutoTest/frameworks`) held both the
    // run-time data and the generated scripts. Copy them into the new layout
    // once, keep the originals for rollback, and point every script row at the
    // new checkout so the database never references a directory users delete.
    let previous_root = paths.data_dir.join("AutoTest").join("frameworks");
    if previous_root != paths.repo_dir && previous_root.is_dir() {
        let previous_data = previous_root.join("autotest-data");
        let previous_db = previous_data.join("platform.db");
        if previous_db.is_file() && !paths.target_platform_db.is_file() {
            if let Some(parent) = paths.target_platform_db.parent() {
                if let Err(error) = std::fs::create_dir_all(parent) {
                    tracing::warn!(%error, "could not create migrated database directory");
                    failed = true;
                }
            }
            match std::fs::copy(&previous_db, &paths.target_platform_db) {
                Ok(_) => changes.push("previous/platform.db".to_string()),
                Err(error) => {
                    tracing::warn!(
                        %error,
                        "previous checkout platform.db migration failed; original kept"
                    );
                    failed = true;
                }
            }
        }
        if let Ok(entries) = std::fs::read_dir(previous_data.join("projects")) {
            for entry in entries.flatten() {
                let source = entry.path();
                let name = entry.file_name().to_string_lossy().into_owned();
                let destination = paths.target_workspace.join(&name);
                if destination.exists() {
                    continue;
                }
                match copy_dir(&source, &destination) {
                    Ok(()) => {
                        changes.push(format!("previous/projects/{name}"));
                        if let Err(error) = remap_script_paths(&destination, &name, &paths.repo_dir)
                        {
                            tracing::warn!(%error, project = %name, "script path remap failed");
                            failed = true;
                        }
                    }
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            project = %name,
                            "previous project migration failed; original kept"
                        );
                        failed = true;
                    }
                }
            }
        }
        if let Ok(entries) = std::fs::read_dir(previous_root.join("target")) {
            for entry in entries.flatten() {
                let source = entry.path();
                if !source.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let destination = paths.repo_dir.join("target").join(&name);
                if destination.exists() {
                    continue;
                }
                match copy_dir(&source, &destination) {
                    Ok(()) => changes.push(format!("previous/target/{name}")),
                    Err(error) => {
                        tracing::warn!(
                            %error,
                            project = %name,
                            "previous target migration failed; original kept"
                        );
                        failed = true;
                    }
                }
            }
        }
    }

    if !failed {
        let _ = std::fs::write(&marker, "migrated\n");
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_keeps_originals_and_redirects_script_paths() {
        let root = std::env::temp_dir().join(format!("pi-repo-migrate-{}", uuid::Uuid::new_v4()));
        let repo = root.join("AutoTest");
        let legacy_projects = root.join("autotest").join("workspace").join("projects");
        let legacy_db = root.join("autotest").join("platform.db");
        std::fs::create_dir_all(&legacy_projects).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(&legacy_db, b"legacy platform db").unwrap();

        let project = legacy_projects.join("proj_1");
        std::fs::create_dir_all(project.join("scripts")).unwrap();
        std::fs::write(project.join("project.json"), r#"{"name":"电池包"}"#).unwrap();
        let script = project.join("scripts").join("case_1.py");
        std::fs::write(&script, b"def test_x(): pass\n").unwrap();
        let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
        let insert = format!(
            "CREATE TABLE scripts (id TEXT, name TEXT, filepath TEXT); \
             INSERT INTO scripts VALUES ('s1','case_1.py','{}');",
            script.to_string_lossy()
        );
        conn.execute_batch(&insert).unwrap();
        drop(conn);

        let paths = Paths {
            workspace: legacy_projects.clone(),
            platform_db: legacy_db.clone(),
            settings_file: root.join("settings.json"),
            service_root: root.clone(),
            port: 0,
            repo_dir: repo.clone(),
            data_dir: root.clone(),
            target_workspace: repo.join("autotest-data").join("projects"),
            target_platform_db: repo.join("autotest-data").join("platform.db"),
            legacy_workspace: legacy_projects.clone(),
            legacy_platform_db: legacy_db.clone(),
            repo_ready: true,
        };

        let changes = migrate_legacy_once(&paths).unwrap();
        assert!(changes.iter().any(|item| item == "platform.db"));
        assert!(paths.target_platform_db.is_file());
        assert!(legacy_db.is_file(), "original platform.db must be kept");
        assert!(paths.target_workspace.join("proj_1").is_dir());

        let conn =
            rusqlite::Connection::open(paths.target_workspace.join("proj_1").join("data.db"))
                .unwrap();
        let filepath: String = conn
            .query_row("SELECT filepath FROM scripts WHERE id='s1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let expected = repo.join("target").join("电池包").join("case_1.py");
        assert_eq!(filepath, expected.to_string_lossy());
        assert!(expected.is_file());
        drop(conn);

        // A second run must not overwrite an existing target.
        let sentinel = paths.target_workspace.join("proj_1").join("KEEP.txt");
        std::fs::write(&sentinel, b"user data").unwrap();
        let _ = std::fs::remove_file(repo.join("autotest-data").join(".migrated"));
        migrate_legacy_once(&paths).unwrap();
        assert_eq!(std::fs::read_to_string(&sentinel).unwrap(), "user data");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn previous_checkout_migration_moves_data_and_scripts_out() {
        let root = std::env::temp_dir().join(format!("pi-repo-prev-{}", uuid::Uuid::new_v4()));
        // Previous layout: `<dataDir>/AutoTest/frameworks` was the checkout AND
        // the run-time root; the new checkout lives at `<dataDir>/ComTestTool`.
        let previous = root.join("AutoTest").join("frameworks");
        let repo = root.join("ComTestTool");
        std::fs::create_dir_all(previous.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();

        let previous_data = previous.join("autotest-data");
        let project = previous_data.join("projects").join("proj_1");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(previous_data.join("platform.db"), b"old platform db").unwrap();
        std::fs::write(project.join("project.json"), r#"{"name":"电池包"}"#).unwrap();
        let script = project.join("case_1.py");
        std::fs::write(&script, b"def test_x(): pass\n").unwrap();
        let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE scripts (id TEXT, name TEXT, filepath TEXT); \
             INSERT INTO scripts VALUES ('s1','case_1.py','{}');",
            script.to_string_lossy()
        ))
        .unwrap();
        drop(conn);
        // A target directory that exists only in the previous checkout.
        let stray = previous.join("target").join("流测试");
        std::fs::create_dir_all(&stray).unwrap();
        std::fs::write(stray.join("case_9.py"), b"pass\n").unwrap();

        let paths = Paths {
            workspace: previous_data.join("projects"),
            platform_db: previous_data.join("platform.db"),
            settings_file: root.join("settings.json"),
            service_root: root.clone(),
            port: 0,
            repo_dir: repo.clone(),
            data_dir: root.clone(),
            target_workspace: root.join("AutoTest").join("autotest-data").join("projects"),
            target_platform_db: root
                .join("AutoTest")
                .join("autotest-data")
                .join("platform.db"),
            legacy_workspace: root.join("autotest").join("workspace").join("projects"),
            legacy_platform_db: root.join("autotest").join("platform.db"),
            repo_ready: true,
        };

        let changes = migrate_legacy_once(&paths).unwrap();
        assert!(changes.iter().any(|item| item == "previous/platform.db"));
        assert_eq!(
            std::fs::read(&paths.target_platform_db).unwrap(),
            b"old platform db".to_vec()
        );
        assert!(paths.target_workspace.join("proj_1").is_dir());
        assert!(repo
            .join("target")
            .join("流测试")
            .join("case_9.py")
            .is_file());
        assert!(
            stray.join("case_9.py").is_file(),
            "originals must be kept for rollback"
        );

        let conn =
            rusqlite::Connection::open(paths.target_workspace.join("proj_1").join("data.db"))
                .unwrap();
        let filepath: String = conn
            .query_row("SELECT filepath FROM scripts WHERE id='s1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let expected = repo.join("target").join("电池包").join("case_1.py");
        assert_eq!(filepath, expected.to_string_lossy());
        assert!(expected.is_file());
        drop(conn);

        // The marker makes a second run a no-op.
        assert!(migrate_legacy_once(&paths).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }
}
