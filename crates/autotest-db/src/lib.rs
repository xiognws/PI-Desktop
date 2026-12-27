//! AutoTest platform and project database schema, owned by host-core.
//!
//! ADR 0413 puts AutoTest persistence in host-core: the platform database and
//! each project's `data.db` are opened, versioned and migrated by the host, the
//! same way the rest of the user's data is. ADR 0495 records this first step:
//! the definitions and their migration live here, both host-core and the engine
//! depend on this crate, and neither keeps a private copy.
//!
//! Versioning is SQLite's own `PRAGMA user_version`, one number per file:
//!
//! * a database from an older build has `user_version = 0` and its tables were
//!   created by an idempotent `IF NOT EXISTS` script, so preparing it runs the
//!   same script plus the additive column steps and then stamps the version —
//!   existing rows are never rewritten here;
//! * the project schema has numbered steps: v1 is the tables the engine has
//!   always created, v2 adds the workflow run tables (ADR 0495 item 7). A file
//!   at v1 runs only v2 on the next prepare; a new file runs both;
//! * a database already at [`SCHEMA_VERSION`] needs nothing and answers without
//!   touching a single page;
//! * a database from a *newer* build refuses to open ([`Error::NewerSchema`])
//!   rather than letting an older binary believe it owns the shape.
//!
//! Table definitions stay in [`schema`] and are re-exported here. The engine's
//! own data cleanups that happen to run at the same call site (backfilling
//! `scripts.filepath` from files on disk, dropping duplicate script rows) are
//! not schema and stay in the engine; they read the columns this crate creates.

pub mod attempts;
pub mod case_last_run;
pub mod cron;
pub mod junit;
pub mod locators;
pub mod plans;
pub mod rows;
pub mod run_status;
pub mod schema;
pub mod script_state;
pub mod verdicts;

use rusqlite::Connection;

pub use schema::*;

/// Version stamped into every prepared AutoTest database.
///
/// Raise this with a new numbered step in [`ensure_platform`] / [`ensure_project`]
/// whenever the definitions in [`schema`] change in a way an existing database
/// must follow.
pub const SCHEMA_VERSION: i64 = 4;

/// Why a database could not be prepared.
#[derive(Debug)]
pub enum Error {
    /// A SQLite failure while reading the version or applying a step.
    Sqlite(rusqlite::Error),
    /// The directory holding the database could not be created.
    Io(std::io::Error),
    /// The file was written by a build whose schema is newer than this crate.
    NewerSchema { found: i64, supported: i64 },
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Sqlite(error) => write!(formatter, "autotest database error: {error}"),
            Error::Io(error) => write!(formatter, "autotest database directory error: {error}"),
            Error::NewerSchema { found, supported } => write!(
                formatter,
                "autotest database schema v{found} is newer than this build supports (v{supported})"
            ),
        }
    }
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Error::Sqlite(error)
    }
}

impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Error::Io(error)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// What preparing one file did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prepared {
    /// Version the file carried before this call.
    pub from: i64,
    /// Version the file carries after this call.
    pub to: i64,
    /// Steps applied, in order. Empty when the file was already current.
    pub changes: Vec<String>,
}

impl Prepared {
    /// True when this call created or altered the file.
    pub fn changed(&self) -> bool {
        !self.changes.is_empty()
    }
}

/// The connection settings the engine has always used for these files: a busy
/// wait long enough for a concurrent reader (a search) or a background write,
/// and WAL with `synchronous=NORMAL` because the platform is single-user and
/// local. WAL is a no-op on filesystems that refuse it, which is fine.
pub fn open(path: &std::path::Path) -> Result<Connection> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    let _ = conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    Ok(conn)
}

/// Schema version stamped in a file (`0` for a database this crate has never
/// prepared).
pub fn version(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("PRAGMA user_version", [], |row| row.get(0))?)
}

fn stamp(conn: &Connection, to: i64) -> Result<()> {
    // `PRAGMA user_version` takes a literal, not a bound parameter.
    conn.execute_batch(&format!("PRAGMA user_version = {to};"))?;
    Ok(())
}

fn version_gate(conn: &Connection) -> Result<i64> {
    let current = version(conn)?;
    if current > SCHEMA_VERSION {
        return Err(Error::NewerSchema {
            found: current,
            supported: SCHEMA_VERSION,
        });
    }
    Ok(current)
}

/// Wrap an idempotent DDL script in one transaction so a new database is one
/// flush instead of one per statement.
fn transactional(sql: &str) -> String {
    format!("BEGIN;\n{sql}\nCOMMIT;\n")
}

/// Column names of a table, in table order; empty for a table that is absent.
pub fn table_columns(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row?);
    }
    Ok(names)
}

/// Prepare the cross-project `platform.db` in place.
pub fn ensure_platform(conn: &Connection) -> Result<Prepared> {
    let from = version_gate(conn)?;
    let mut changes = Vec::new();
    if from < SCHEMA_VERSION {
        conn.execute_batch(&transactional(PLATFORM_SCHEMA))?;
        changes.push(format!("platform schema v{SCHEMA_VERSION}"));
        stamp(conn, SCHEMA_VERSION)?;
    }
    Ok(Prepared {
        from,
        to: SCHEMA_VERSION,
        changes,
    })
}

/// Add a column the project tables shipped without.
fn ensure_column(
    conn: &Connection,
    table: &str,
    columns: &[String],
    name: &str,
    ddl: &str,
    changes: &mut Vec<String>,
) -> Result<()> {
    if columns.is_empty() || columns.iter().any(|column| column == name) {
        // Absent table: the create script above makes the current shape, so
        // there is no narrow table to widen.
        return Ok(());
    }
    conn.execute(ddl, [])?;
    changes.push(format!("{table}.{name}"));
    Ok(())
}

/// Prepare one project's `data.db` in place: the create script, then the
/// additive columns the tables grew after they shipped, then the version stamp.
///
/// Additive only — no existing value is rewritten. The engine's own data
/// cleanups (script path backfill, duplicate script rows) run after this from
/// `autotest-core/src/db.rs`.
pub fn ensure_project(conn: &Connection) -> Result<Prepared> {
    let from = version_gate(conn)?;
    let mut changes = Vec::new();
    if from < SCHEMA_VERSION {
        if from < 1 {
            let mut script = transactional(PROJECT_SCHEMA);
            script.push_str(&transactional(AGENT_CALL_SCHEMA));
            script.push_str(&transactional(PLAN_FIRES_SCHEMA));
            script.push_str(&transactional(RESOURCE_SCHEMA));
            script.push_str(&transactional(STAGE_ADAPTER_SCHEMA));
            script.push_str(&transactional(PROMPT_OVERRIDE_SCHEMA));
            conn.execute_batch(&script)?;
            changes.push("project schema v1".to_string());

            // Columns added after the tables shipped. A table created by the
            // script above already carries them, so these only fire on an old
            // file.
            let scripts = table_columns(conn, "scripts")?;
            if !scripts.is_empty() && !scripts.iter().any(|name| name == "filepath") {
                conn.execute("ALTER TABLE scripts ADD COLUMN filepath TEXT", [])?;
                changes.push("scripts.filepath".to_string());
            }
            let executions = table_columns(conn, "executions")?;
            for (name, ddl) in EXECUTION_EXTRA_COLUMNS {
                ensure_column(conn, "executions", &executions, name, ddl, &mut changes)?;
            }
            for (table, columns) in [
                ("scripts", &SCRIPT_EXTRA_COLUMNS[..]),
                ("test_cases", &CASE_EXTRA_COLUMNS[..]),
                ("execution_cases", &EXECUTION_CASE_EXTRA_COLUMNS[..]),
                ("test_plans", &PLAN_EXTRA_COLUMNS[..]),
            ] {
                let existing = table_columns(conn, table)?;
                for (name, ddl) in columns {
                    ensure_column(conn, table, &existing, name, ddl, &mut changes)?;
                }
            }
        }
        if from < 2 {
            // v2: the workflow run tables, previously created lazily by the
            // engine's workflow store. The host answers the run list and run
            // status (ADR 0413 step B), so a prepared project carries them.
            conn.execute_batch(&transactional(WORKFLOW_SCHEMA))?;
            let bugs = table_columns(conn, "bugs")?;
            for (name, ddl) in BUG_EXTRA_COLUMNS {
                ensure_column(conn, "bugs", &bugs, name, ddl, &mut changes)?;
            }
            conn.execute_batch(BUG_REPAIR_INDEX)?;
            changes.push("workflow schema v2".to_string());
        }
        if from < 3 {
            // v3: the failure-verdict table. Additive and empty by nature (a
            // triage decision is written by a person after the fact), so an
            // existing file only needs the table to exist.
            conn.execute_batch(&transactional(VERDICT_SCHEMA))?;
            changes.push("failure verdict schema v3".to_string());
        }
        if from < 4 {
            // v4: the defect a verdict filed. A file at v3 already has the table
            // without the column, so this widens it in place (a fresh v0 file was
            // created with the column by the v3 step, so nothing is recorded).
            let verdicts = table_columns(conn, "execution_verdicts")?;
            ensure_column(
                conn,
                "execution_verdicts",
                &verdicts,
                "defect_id",
                "ALTER TABLE execution_verdicts ADD COLUMN defect_id TEXT NOT NULL DEFAULT ''",
                &mut changes,
            )?;
        }
        stamp(conn, SCHEMA_VERSION)?;
    }
    Ok(Prepared {
        from,
        to: SCHEMA_VERSION,
        changes,
    })
}

#[cfg(test)]
mod tests;
