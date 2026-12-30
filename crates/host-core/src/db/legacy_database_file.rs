//! Adopt the database file the previous product line wrote.
//!
//! The release line shipped under the earlier product name kept its database in
//! `nubo.sqlite`, beside the transcript store, attachments and plugins this
//! build already reads. The schema chain is the same one this build migrates
//! from, so the history is intact — only the file name differs, and a build
//! that opens `pi.sqlite` unconditionally would start from an empty database
//! while every conversation stayed on disk, invisible to the user.
//!
//! Adoption happens here, before the first connection is opened, rather than
//! through a one-off conversion tool: an upgrade has to carry the user's own
//! install by itself.
//!
//! Two situations reach this code:
//!
//! * the legacy file is the only history — it becomes the live database, or,
//!   when a live file exists, takes over from it once the live file is shown to
//!   be missing legacy history or to be behind it. The file that loses is
//!   archived beside the pair as `pi.sqlite.pre-legacy-<millis>.bak` with its
//!   `-wal`/`-shm` sidecars, never deleted.
//! * the live file already holds every legacy session and is at least as
//!   recent — it stays live, and what the legacy file knows and it does not is
//!   carried over: the projects, and each session's project link. That is the
//!   shape a user runs into after starting a build that predates this
//!   adoption: the sessions came across through the shared transcript store or
//!   an earlier copy, but nothing ever rebuilt the project sidebar from them.
//!
//! A legacy file this build cannot read (a pre-v7 reset candidate, or a schema
//! newer than this build knows) is left exactly as it is: adopting it would
//! either discard data through the pre-v7 reset or leave the app unable to
//! start, and both are worse than leaving history where the older release
//! still reads it.

use super::*;
use rusqlite::OpenFlags;
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;

/// Database file this build owns inside the data directory.
pub(crate) const DATABASE_FILE: &str = "pi.sqlite";

/// Database file the previous product line wrote. Nothing creates it again; it
/// exists only as an adoption source.
pub(crate) const LEGACY_DATABASE_FILE: &str = "nubo.sqlite";

const SIDECAR_SUFFIXES: [&str; 2] = ["-wal", "-shm"];

/// What happened while choosing the live database and carrying its history.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum LegacyDatabaseAdoption {
    /// The legacy file became the live database; the previous live file (when
    /// one existed) was archived.
    Adopted { archived: Option<PathBuf> },
    /// The live file already held the legacy sessions; their project links and
    /// the projects behind them were restored from the legacy file, which was
    /// then retired.
    Reconciled {
        retired_legacy: PathBuf,
        added_projects: usize,
        linked_sessions: usize,
    },
}

/// Choose the live database file in `data_dir` and carry the legacy history
/// into it. Idempotent: the legacy file is consumed, so later calls do nothing.
pub(crate) fn adopt_legacy_database_file(
    data_dir: &Path,
) -> Result<Option<LegacyDatabaseAdoption>> {
    let current = data_dir.join(DATABASE_FILE);
    let legacy = data_dir.join(LEGACY_DATABASE_FILE);
    if !legacy.is_file() {
        return Ok(None);
    }
    let legacy_version = match database_version(&legacy) {
        Some(version) if (7..=SCHEMA_VERSION).contains(&version) => version,
        other => {
            tracing::warn!(
                path = %legacy.display(),
                version = ?other,
                "legacy database left in place: its schema is not one this build adopts"
            );
            return Ok(None);
        }
    };
    if !current.is_file() {
        move_database(&legacy, &current)?;
        tracing::info!(
            path = %current.display(),
            schema = legacy_version,
            "adopted the legacy database file"
        );
        return Ok(Some(LegacyDatabaseAdoption::Adopted { archived: None }));
    }

    // Both files exist. The live one may stay live only when it already holds
    // every legacy session and is not behind it; anything else means the
    // legacy file is the user's history and has to take over.
    let legacy_ids = session_ids(&legacy);
    let current_ids = session_ids(&current);
    let covers_legacy = legacy_ids.is_subset(&current_ids);
    let legacy_activity = latest_session_activity(&legacy);
    let current_activity = latest_session_activity(&current);
    if !covers_legacy || legacy_activity > current_activity {
        let archived = superseded_path(data_dir);
        move_database(&current, &archived)?;
        move_database(&legacy, &current)?;
        tracing::info!(
            archived = %archived.display(),
            schema = legacy_version,
            legacy_sessions = legacy_ids.len(),
            current_sessions = current_ids.len(),
            legacy_activity,
            current_activity,
            "adopted the legacy database file over an incomplete or older live one"
        );
        return Ok(Some(LegacyDatabaseAdoption::Adopted {
            archived: Some(archived),
        }));
    }

    let (added_projects, linked_sessions) = restore_project_links(&current, &legacy)?;
    let retired_legacy = retired_legacy_path(data_dir);
    move_database(&legacy, &retired_legacy)?;
    tracing::info!(
        retired = %retired_legacy.display(),
        added_projects,
        linked_sessions,
        legacy_activity,
        current_activity,
        "restored project links from the legacy database file"
    );
    Ok(Some(LegacyDatabaseAdoption::Reconciled {
        retired_legacy,
        added_projects,
        linked_sessions,
    }))
}

/// Carry the projects and per-session project links the legacy file knows into
/// the live one, leaving rows the live database already decided alone.
fn restore_project_links(current: &Path, legacy: &Path) -> Result<(usize, usize)> {
    let connection = Connection::open(current).context("open live sqlite for legacy links")?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.execute(
        "ATTACH DATABASE ?1 AS legacy",
        params![legacy.to_string_lossy()],
    )?;
    let outcome = (|| -> Result<(usize, usize)> {
        let transaction = connection.unchecked_transaction()?;
        let legacy_projects: Vec<(i64, String, String)> = {
            let mut statement =
                transaction.prepare("SELECT id, path, name FROM legacy.projects ORDER BY id")?;
            let rows = statement
                .query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        let mut remapped: HashMap<i64, i64> = HashMap::new();
        let mut added_projects = 0usize;
        let now = now_ms();
        for (legacy_id, path, name) in legacy_projects {
            let normalized = normalize_project_path(&path).unwrap_or(path);
            let existing: Option<i64> = transaction
                .query_row(
                    "SELECT id FROM projects WHERE path = ?1 COLLATE NOCASE",
                    params![normalized],
                    |row| row.get(0),
                )
                .optional()?;
            let live_id = match existing {
                Some(id) => id,
                None => {
                    transaction.execute(
                        "INSERT INTO projects (path, name, pinned, created_at, last_opened_at)
                         VALUES (?1, ?2, 0, ?3, ?3)",
                        params![normalized, name, now],
                    )?;
                    added_projects += 1;
                    transaction.last_insert_rowid()
                }
            };
            remapped.insert(legacy_id, live_id);
        }

        let legacy_links: Vec<(String, i64)> = {
            let mut statement = transaction.prepare(
                "SELECT id, project_id FROM legacy.sessions WHERE project_id IS NOT NULL",
            )?;
            let rows = statement
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        let mut linked_sessions = 0usize;
        for (session_id, legacy_project) in legacy_links {
            let Some(live_project) = remapped.get(&legacy_project) else {
                continue;
            };
            linked_sessions += transaction.execute(
                "UPDATE sessions SET project_id = ?1 WHERE id = ?2 AND project_id IS NULL",
                params![live_project, session_id],
            )?;
        }
        transaction.commit()?;
        Ok((added_projects, linked_sessions))
    })();
    let _ = connection.execute("DETACH DATABASE legacy", []);
    outcome
}

/// Move the database file and any `-wal`/`-shm` sidecar with it, so a WAL that
/// still holds part of the history never lands beside the wrong file.
fn move_database(from: &Path, to: &Path) -> Result<()> {
    fs::rename(from, to).with_context(|| format!("move {} to {}", from.display(), to.display()))?;
    for suffix in SIDECAR_SUFFIXES {
        let source = with_suffix(from, suffix);
        if !source.exists() {
            continue;
        }
        let target = with_suffix(to, suffix);
        if target.exists() {
            fs::remove_file(&target)
                .with_context(|| format!("remove stale {}", target.display()))?;
        }
        fs::rename(&source, &target)
            .with_context(|| format!("move {} to {}", source.display(), target.display()))?;
    }
    Ok(())
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = OsString::from(path.as_os_str());
    name.push(suffix);
    PathBuf::from(name)
}

/// Archive name for a live database replaced by the legacy one. Matches the
/// existing `pi.sqlite.*.bak` backups in the data directory.
fn superseded_path(data_dir: &Path) -> PathBuf {
    data_dir.join(format!("{DATABASE_FILE}.pre-legacy-{}.bak", now_ms()))
}

/// Archive name for the legacy file once its links have been carried over.
fn retired_legacy_path(data_dir: &Path) -> PathBuf {
    data_dir.join(format!("{LEGACY_DATABASE_FILE}.imported-{}.bak", now_ms()))
}

fn open_for_inspection(path: &Path) -> Option<Connection> {
    let read_only = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(connection) = Connection::open_with_flags(path, read_only) {
        return Some(connection);
    }
    // A WAL file without its `-shm` cannot be read through a read-only handle;
    // opening read-write lets SQLite rebuild the index instead of reporting the
    // database as narrower than it is.
    let read_write = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    Connection::open_with_flags(path, read_write).ok()
}

fn database_version(path: &Path) -> Option<i64> {
    let connection = open_for_inspection(path)?;
    connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .ok()
}

/// Session ids the file holds, empty when it holds none or cannot be read.
fn session_ids(path: &Path) -> HashSet<String> {
    let Some(connection) = open_for_inspection(path) else {
        return HashSet::new();
    };
    let Ok(mut statement) = connection.prepare("SELECT id FROM sessions") else {
        return HashSet::new();
    };
    statement
        .query_map([], |row| row.get::<_, String>(0))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

/// Newest `sessions.updated_at` in the file, or 0 when it holds no session.
///
/// Recency has to come from the history itself: the file's own timestamp moves
/// when a build merely opens it, which is exactly how a stale database ends up
/// looking like the live one.
fn latest_session_activity(path: &Path) -> i64 {
    let Some(connection) = open_for_inspection(path) else {
        return 0;
    };
    connection
        .query_row("SELECT MAX(updated_at) FROM sessions", [], |row| {
            row.get::<_, Option<i64>>(0)
        })
        .ok()
        .flatten()
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "host-core-legacy-file-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A database with the columns this module reads. The schema version is one
    /// the adoption gate accepts (the legacy release line shipped v43), so a
    /// fixture fails only for the rule under test.
    fn write_database(path: &Path, updated_at: i64, sessions: &[(&str, Option<&str>)]) {
        let connection = Connection::open(path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE projects (
                   id INTEGER PRIMARY KEY,
                   path TEXT NOT NULL UNIQUE,
                   name TEXT NOT NULL,
                   pinned INTEGER NOT NULL DEFAULT 0,
                   created_at INTEGER NOT NULL,
                   last_opened_at INTEGER NOT NULL
                 );
                 CREATE TABLE sessions (
                   id TEXT PRIMARY KEY,
                   project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL,
                   updated_at INTEGER NOT NULL
                 );",
            )
            .unwrap();
        connection
            .pragma_update(None, "user_version", 43i64)
            .unwrap();
        let mut project_ids: HashMap<String, i64> = HashMap::new();
        for (index, (session_id, project_path)) in sessions.iter().enumerate() {
            let project_id = match project_path {
                Some(path) => {
                    let id = match project_ids.get(*path) {
                        Some(id) => *id,
                        None => {
                            let name = path.rsplit('/').next().unwrap_or(path).to_string();
                            connection
                                .execute(
                                    "INSERT INTO projects (path, name, created_at, last_opened_at)
                                     VALUES (?1, ?2, 1, 1)",
                                    params![path, name],
                                )
                                .unwrap();
                            let id = connection.last_insert_rowid();
                            project_ids.insert(path.to_string(), id);
                            id
                        }
                    };
                    Some(id)
                }
                None => None,
            };
            connection
                .execute(
                    "INSERT INTO sessions (id, project_id, updated_at) VALUES (?1, ?2, ?3)",
                    params![session_id, project_id, updated_at + index as i64],
                )
                .unwrap();
        }
    }

    fn project_path_of(path: &Path, session_id: &str) -> Option<String> {
        let connection = Connection::open(path).unwrap();
        connection
            .query_row(
                "SELECT p.path FROM sessions s LEFT JOIN projects p ON p.id = s.project_id
                 WHERE s.id = ?1",
                params![session_id],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn a_lone_legacy_database_becomes_the_live_one() {
        let dir = temp_dir("lone");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        write_database(&legacy, 1_000, &[("session-a", Some("D:/Code/alpha"))]);

        let adoption = adopt_legacy_database_file(&dir).unwrap();

        assert_eq!(
            adoption,
            Some(LegacyDatabaseAdoption::Adopted { archived: None })
        );
        assert!(!legacy.exists());
        assert_eq!(
            project_path_of(&dir.join(DATABASE_FILE), "session-a").as_deref(),
            Some("D:/Code/alpha")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn sidecars_follow_the_database_file() {
        let dir = temp_dir("sidecars");
        let from = dir.join(LEGACY_DATABASE_FILE);
        let to = dir.join(DATABASE_FILE);
        fs::write(&from, b"database").unwrap();
        fs::write(with_suffix(&from, "-wal"), b"wal").unwrap();
        fs::write(with_suffix(&from, "-shm"), b"shm").unwrap();

        move_database(&from, &to).unwrap();

        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"database");
        assert_eq!(fs::read(with_suffix(&to, "-wal")).unwrap(), b"wal");
        assert_eq!(fs::read(with_suffix(&to, "-shm")).unwrap(), b"shm");
        assert!(!with_suffix(&from, "-wal").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_stale_live_file_is_archived_when_the_legacy_history_is_newer() {
        let dir = temp_dir("newer-legacy");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(&legacy, 5_000, &[("session-a", Some("D:/Code/alpha"))]);
        write_database(&current, 1_000, &[("session-a", None)]);

        let adoption = adopt_legacy_database_file(&dir).unwrap().unwrap();

        let archived = match adoption {
            LegacyDatabaseAdoption::Adopted { archived } => {
                archived.expect("the superseded database is kept")
            }
            other => panic!("expected the legacy database to take over, got {other:?}"),
        };
        assert!(archived.is_file());
        assert!(archived
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("pi.sqlite.pre-legacy-"));
        assert!(!legacy.exists());
        // The archived file is the old live one, and the live file now carries
        // the legacy history with its project link.
        assert_eq!(project_path_of(&archived, "session-a"), None);
        assert_eq!(
            project_path_of(&current, "session-a").as_deref(),
            Some("D:/Code/alpha")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn history_only_the_legacy_file_holds_takes_over() {
        let dir = temp_dir("legacy-only-history");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(
            &legacy,
            1_000,
            &[
                ("session-a", Some("D:/Code/alpha")),
                ("session-b", Some("D:/Code/alpha")),
            ],
        );
        write_database(&current, 9_000, &[("session-new", None)]);

        let adoption = adopt_legacy_database_file(&dir).unwrap().unwrap();

        assert!(matches!(
            adoption,
            LegacyDatabaseAdoption::Adopted { archived: Some(_) }
        ));
        assert!(!legacy.exists());
        // Both legacy sessions are reachable again, with their project.
        assert_eq!(
            project_path_of(&current, "session-b").as_deref(),
            Some("D:/Code/alpha")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_live_file_that_already_holds_the_history_gets_its_project_links_back() {
        let dir = temp_dir("reconcile");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(
            &legacy,
            1_000,
            &[
                ("session-a", Some("D:/Code/alpha")),
                ("session-b", Some("D:/Code/beta")),
            ],
        );
        // The live file holds the same sessions plus one started later by a
        // build that never rebuilt the sidebar: no projects, no links.
        write_database(
            &current,
            5_000,
            &[
                ("session-a", None),
                ("session-b", None),
                ("session-new", None),
            ],
        );

        let adoption = adopt_legacy_database_file(&dir).unwrap().unwrap();

        let (retired, added_projects, linked_sessions) = match adoption {
            LegacyDatabaseAdoption::Reconciled {
                retired_legacy,
                added_projects,
                linked_sessions,
            } => (retired_legacy, added_projects, linked_sessions),
            other => panic!("expected project links to be restored, got {other:?}"),
        };
        assert!(retired.is_file());
        assert!(retired
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("nubo.sqlite.imported-"));
        assert_eq!(added_projects, 2);
        assert_eq!(linked_sessions, 2);
        assert_eq!(
            project_path_of(&current, "session-a").as_deref(),
            Some("D:/Code/alpha")
        );
        assert_eq!(
            project_path_of(&current, "session-b").as_deref(),
            Some("D:/Code/beta")
        );
        // The session the live file alone holds stays, unlinked.
        assert_eq!(project_path_of(&current, "session-new"), None);
        assert!(!legacy.exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_project_the_live_file_already_knows_is_reused() {
        let dir = temp_dir("reconcile-existing-project");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(&legacy, 1_000, &[("session-a", Some("D:/Code/alpha"))]);
        write_database(
            &current,
            5_000,
            &[("session-a", None), ("session-b", Some("D:/Code/alpha"))],
        );

        let adoption = adopt_legacy_database_file(&dir).unwrap().unwrap();

        assert!(matches!(
            adoption,
            LegacyDatabaseAdoption::Reconciled {
                added_projects: 0,
                linked_sessions: 1,
                ..
            }
        ));
        assert_eq!(
            project_path_of(&current, "session-a").as_deref(),
            Some("D:/Code/alpha")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn an_empty_live_file_yields_to_legacy_history() {
        let dir = temp_dir("empty-live");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(&legacy, 1_000, &[("session-a", Some("D:/Code/alpha"))]);
        write_database(&current, 0, &[]);

        let adoption = adopt_legacy_database_file(&dir).unwrap().unwrap();

        assert!(matches!(
            adoption,
            LegacyDatabaseAdoption::Adopted { archived: Some(_) }
        ));
        assert!(!legacy.exists());
        assert_eq!(
            project_path_of(&current, "session-a").as_deref(),
            Some("D:/Code/alpha")
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn adoption_runs_once() {
        let dir = temp_dir("idempotent");
        write_database(
            &dir.join(LEGACY_DATABASE_FILE),
            1_000,
            &[("session-a", Some("D:/Code/alpha"))],
        );

        assert!(adopt_legacy_database_file(&dir).unwrap().is_some());
        assert_eq!(adopt_legacy_database_file(&dir).unwrap(), None);
        assert!(dir.join(DATABASE_FILE).is_file());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_legacy_schema_this_build_cannot_read_is_left_alone() {
        let dir = temp_dir("unreadable");
        let legacy = dir.join(LEGACY_DATABASE_FILE);
        let current = dir.join(DATABASE_FILE);
        write_database(&legacy, 5_000, &[("session-a", Some("D:/Code/alpha"))]);
        {
            let connection = Connection::open(&legacy).unwrap();
            connection
                .pragma_update(None, "user_version", 6i64)
                .unwrap();
        }
        write_database(&current, 1_000, &[("session-a", None)]);

        assert_eq!(adopt_legacy_database_file(&dir).unwrap(), None);

        assert!(legacy.is_file());
        assert!(current.is_file());
        fs::remove_dir_all(&dir).unwrap();
    }
}
