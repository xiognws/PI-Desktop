//! Bringing AutoTest's databases up to date, from the host side.
//!
//! Called before the engine is spawned (Electron main asks over the host RPC),
//! and safe to call at any other time: a file already at the current schema
//! answers without a write, a file from an older build is widened in place by
//! `autotest-db`, and a file written by a newer build is refused with the
//! version it carries rather than opened blindly.
//!
//! The engine still runs the same preparation when it opens a database itself,
//! so a standalone `pi-autotest` (tests, the browser walkthrough) keeps working
//! without a host; the second call is a version read and a no-op.
//!
//! What this deliberately does *not* do is create a database for a project
//! directory that has none: a project's `data.db` comes into existence when the
//! engine creates the project. Preparing only touches files that exist.

use std::path::Path;

use serde::Serialize;

use super::paths;

/// Result of preparing one project database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ProjectStorage {
    pub id: String,
    pub db: String,
    /// Version the file carried before this call.
    pub from: i64,
    /// Version the file carries now.
    pub to: i64,
    /// True when this call created or widened the file.
    pub changed: bool,
}

/// Result of preparing the platform database and every project database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StorageReport {
    pub platform_db: String,
    pub platform_schema_version: i64,
    pub platform_changed: bool,
    pub projects: Vec<ProjectStorage>,
    /// Project directories whose `data.db` could not be prepared, with the
    /// reason. One broken project must not stop the other ones or the platform
    /// database from being ready.
    pub failed: Vec<String>,
}

/// Prepare `platform.db` and every existing `<project>/data.db` under the
/// AutoTest data root of `data_dir`.
pub fn ensure_storage(data_dir: &Path) -> Result<StorageReport, String> {
    let platform_path = paths::platform_db(data_dir);
    let platform_conn = autotest_db::open(&platform_path)
        .map_err(|error| format!("cannot open {}: {error}", platform_path.display()))?;
    let platform = autotest_db::ensure_platform(&platform_conn)
        .map_err(|error| format!("cannot prepare {}: {error}", platform_path.display()))?;
    drop(platform_conn);

    let mut projects = Vec::new();
    let mut failed = Vec::new();
    let projects_dir = paths::projects_dir(data_dir);
    match std::fs::read_dir(&projects_dir) {
        Ok(entries) => {
            let mut dirs: Vec<_> = entries.filter_map(Result::ok).collect();
            dirs.sort_by_key(|entry| entry.file_name());
            for entry in dirs {
                let dir = entry.path();
                if !dir.is_dir() {
                    continue;
                }
                let db_path = dir.join("data.db");
                if !db_path.is_file() {
                    continue;
                }
                let id = entry.file_name().to_string_lossy().into_owned();
                let outcome =
                    autotest_db::open(&db_path).and_then(|conn| autotest_db::ensure_project(&conn));
                match outcome {
                    Ok(prepared) => {
                        // This host just started, so no run it owns is executing:
                        // a row still in `执行中` belongs to a process that is
                        // gone. Close it (and give back whatever bench it held)
                        // so a crash cannot leave a run that looks alive — or a
                        // rig nobody is using — forever.
                        if let Ok(conn) = autotest_db::open(&db_path) {
                            let _ = conn.execute(
                                "UPDATE executions SET status = '无法执行', \
                                 finished_at = CURRENT_TIMESTAMP, running = 0 \
                                 WHERE status = '执行中'",
                                [],
                            );
                            let stamp = chrono::Local::now()
                                .naive_local()
                                .format("%Y-%m-%dT%H:%M:%S")
                                .to_string();
                            let _ = conn.execute(
                                "UPDATE resource_leases SET released_at = ?1 \
                                 WHERE released_at IS NULL",
                                [stamp],
                            );
                        }
                        projects.push(ProjectStorage {
                            id,
                            db: db_path.display().to_string(),
                            from: prepared.from,
                            to: prepared.to,
                            changed: prepared.changed(),
                        });
                    }
                    Err(error) => failed.push(format!("{id}: {error}")),
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("cannot list {}: {error}", projects_dir.display())),
    }

    Ok(StorageReport {
        platform_db: platform_path.display().to_string(),
        platform_schema_version: platform.to,
        platform_changed: platform.changed(),
        projects,
        failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_row_left_running_is_closed_as_unavailable_and_its_lease_released() {
        let dir = tempfile::tempdir().unwrap();
        let project = paths::projects_dir(dir.path()).join("proj_a");
        std::fs::create_dir_all(&project).unwrap();
        let db_path = project.join("data.db");
        let conn = autotest_db::open(&db_path).unwrap();
        autotest_db::ensure_project(&conn).unwrap();
        conn.execute(
            "INSERT INTO executions (id, name, status, total, running) VALUES (5, 'crash', '执行中', 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO executions (id, name, status, total, running) VALUES (6, 'old', '已完成', 1, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (id, name, kind, enabled, created_at) VALUES ('r1', 'bench_a', 'bench', 1, '2026-12-15T10:00:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resource_leases (resource_id, execution_id, holder, acquired_at) VALUES ('r1', NULL, 'script_run', '2026-12-15T10:00:00')",
            [],
        )
        .unwrap();
        drop(conn);

        ensure_storage(dir.path()).expect("storage");

        let conn = autotest_db::open(&db_path).unwrap();
        let (crash_status, running, finished): (String, i64, Option<String>) = conn
            .query_row(
                "SELECT status, running, finished_at FROM executions WHERE id = 5",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!((crash_status.as_str(), running), ("无法执行", 0));
        assert!(finished.is_some());
        let untouched: String = conn
            .query_row("SELECT status FROM executions WHERE id = 6", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(untouched, "已完成");
        let open: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resource_leases WHERE released_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(open, 0, "a crashed run's bench lease is given back");
    }
}
