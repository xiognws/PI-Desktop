//! Opening a project's database for a host-side read.
//!
//! Every project read the host answers (`projects`, `cases`, `scripts`) needs
//! the same things first: the path rule from [`super::paths`], the `project.json`
//! that says a directory is a project, and a database at the schema this build
//! knows (ADR 0495). One place for that means a new read cannot skip the gate.
//!
//! What the host does *not* do here is the engine's data repairs (backfilling
//! `scripts.filepath` from files on disk, deduping script rows): those belong to
//! the engine's `migrate_project` and read what this crate creates. A read is a
//! read.

use std::path::Path;

use rusqlite::Connection;

use super::paths;

/// Why a project read failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadError {
    /// No project with that id under the projects root.
    NotFound(String),
    /// The request itself was malformed — a filter value the route rejects.
    Invalid(String),
    /// The state does not allow the read yet — a run with no report produced.
    Conflict(String),
    /// The read itself failed (unreadable directory, database error, a file a
    /// newer build wrote).
    Internal(String),
}

impl std::fmt::Display for ReadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadError::NotFound(message)
            | ReadError::Invalid(message)
            | ReadError::Conflict(message)
            | ReadError::Internal(message) => formatter.write_str(message),
        }
    }
}

/// A project is its directory plus the `project.json` registry file.
pub fn is_project(dir: &Path) -> bool {
    dir.is_dir() && dir.join("project.json").is_file()
}

/// The project's directory, or `NotFound` when the id names no project.
pub fn require_project(data_dir: &Path, project_id: &str) -> Result<std::path::PathBuf, ReadError> {
    let Some(db_path) = paths::project_db(data_dir, project_id) else {
        return Err(ReadError::NotFound(format!(
            "project not found: {project_id}"
        )));
    };
    let Some(dir) = db_path.parent().map(Path::to_path_buf) else {
        return Err(ReadError::Internal(
            "project database has no directory".to_string(),
        ));
    };
    if !is_project(&dir) {
        return Err(ReadError::NotFound(format!(
            "project not found: {project_id}"
        )));
    }
    Ok(dir)
}

/// The project's database, prepared to this build's schema.
///
/// `None` means the project directory exists but has no `data.db` yet — a
/// project the engine created but never opened; callers answer as if it were
/// empty, which is what the engine's routes do. A database a newer build wrote
/// is refused with both versions named (ADR 0495).
pub fn open_project(data_dir: &Path, project_id: &str) -> Result<Option<Connection>, ReadError> {
    let dir = require_project(data_dir, project_id)?;
    let db_path = dir.join("data.db");
    if !db_path.is_file() {
        return Ok(None);
    }
    let conn = autotest_db::open(&db_path).map_err(|error| {
        ReadError::Internal(format!("cannot open {}: {error}", db_path.display()))
    })?;
    autotest_db::ensure_project(&conn).map_err(|error| {
        // `NewerSchema`'s own message names both versions, which is what the
        // person reading the workbench needs to know.
        ReadError::Internal(format!("cannot prepare {}: {error}", db_path.display()))
    })?;
    Ok(Some(conn))
}

/// The project's database, created at this build's schema when the directory has
/// none yet. Writes use this: the engine's `ensure_db` created a missing
/// `data.db` on the first write, and a project the engine never opened must not
/// become un-writable just because the host got here first.
pub fn open_or_create_project(data_dir: &Path, project_id: &str) -> Result<Connection, ReadError> {
    if let Some(conn) = open_project(data_dir, project_id)? {
        return Ok(conn);
    }
    let dir = require_project(data_dir, project_id)?;
    let db_path = dir.join("data.db");
    let conn = autotest_db::open(&db_path).map_err(|error| {
        ReadError::Internal(format!("cannot create {}: {error}", db_path.display()))
    })?;
    autotest_db::ensure_project(&conn).map_err(|error| {
        ReadError::Internal(format!("cannot prepare {}: {error}", db_path.display()))
    })?;
    Ok(conn)
}
