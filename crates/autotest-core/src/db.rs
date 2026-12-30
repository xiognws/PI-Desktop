//! One SQLite database per project, one for the platform, opened the same way
//! the Python service opened them.
//!
//! Reading a row into JSON is a first-class operation here: the Vue app was
//! written against `dict(row)` (every column, snake_case, SQLite's own
//! rendering), so rows are converted column-by-column instead of through
//! hand-written structs. Hand-written structs would silently drop a column the
//! UI reads.

use std::path::Path;

use rusqlite::{Connection, Row};
use serde_json::Value;

use crate::error::ApiResult;

pub fn open(path: &Path) -> ApiResult<Connection> {
    // The connection settings for these files (busy wait, WAL, `synchronous`
    // normal) live with the schema in `autotest-db`, so the host and the engine
    // open the same file the same way.
    Ok(autotest_db::open(path)?)
}

/// Open an existing project database for reading only.
///
/// `--stdio-exec` (ADR 0413 step D5) is a pure executor child: it must never be
/// able to write the project database. Reading the exec-stage adapter spec is
/// still needed to decide what runs, so that path gets this handle instead of
/// `open`, which would bring a WAL-mode file up writable.
pub fn open_read_only(path: &Path) -> ApiResult<Connection> {
    let conn = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    Ok(conn)
}

pub fn ensure_platform_db(path: &Path) -> ApiResult<()> {
    let conn = open(path)?;
    // The schema and its version stamp belong to `autotest-db`, which host-core
    // also runs (ADR 0495). A file the host already prepared answers here
    // without touching a page; a file from an older build is widened in place.
    autotest_db::ensure_platform(&conn)?;
    Ok(())
}

/// Create `data.db` for a project that has none, then bring an existing one up
/// to the current shape. Both paths end in the same migration, so a brand new
/// database and a three-release-old database behave identically.
pub fn ensure_project_db(project_dir: &Path) -> ApiResult<Connection> {
    std::fs::create_dir_all(project_dir)?;
    let db_path = project_dir.join("data.db");
    let conn = open(&db_path)?;
    autotest_db::ensure_project(&conn)?;
    migrate_project(&conn, &project_dir.join("scripts"))?;
    Ok(conn)
}

/// Data cleanups that run when a project's database is opened.
///
/// The schema itself — tables, columns, version stamp — is prepared by
/// `autotest_db::ensure_project` before this runs. What stays here is data the
/// engine alone can repair: paths that point at files on disk, and duplicate
/// script rows whose citations must go in the same transaction (ADR 0481).
pub fn migrate_project(conn: &Connection, scripts_dir: &Path) -> ApiResult<Vec<String>> {
    let mut changes = Vec::new();

    let columns = table_columns(conn, "scripts")?;
    if columns.iter().any(|name| name == "filepath") {
        let backfilled = backfill_script_paths(conn, scripts_dir)?;
        if backfilled > 0 {
            changes.push(format!("scripts.filepath backfilled x{backfilled}"));
        }
    }

    let deduped = dedupe_script_names(conn)?;
    if deduped > 0 {
        changes.push(format!("scripts deduped x{deduped}"));
    }

    Ok(changes)
}

pub fn table_columns(conn: &Connection, table: &str) -> ApiResult<Vec<String>> {
    Ok(autotest_db::table_columns(conn, table)?)
}

fn backfill_script_paths(conn: &Connection, scripts_dir: &Path) -> ApiResult<usize> {
    let mut statement = conn.prepare("SELECT id, name FROM scripts WHERE filepath IS NULL")?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut filled = 0;
    for (script_id, name) in rows {
        let candidate = scripts_dir.join(&name);
        if candidate.is_file() {
            let absolute = candidate
                .canonicalize()
                .unwrap_or_else(|_| candidate.clone());
            conn.execute(
                "UPDATE scripts SET filepath = ? WHERE id = ?",
                rusqlite::params![absolute.to_string_lossy(), script_id],
            )?;
            filled += 1;
        }
    }
    Ok(filled)
}

/// Same file name means the same script: regenerating a script used to insert a
/// second row, so the count doubled and the assertion totals were wrong.
fn dedupe_script_names(conn: &Connection) -> ApiResult<usize> {
    let duplicates: Vec<String> = conn
        .prepare("SELECT name FROM scripts GROUP BY name HAVING count(*) > 1")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut removed = 0;
    for name in duplicates {
        let ids: Vec<String> = conn
            .prepare(
                "SELECT id FROM scripts WHERE name = ? \
                 ORDER BY COALESCE(updated_at, created_at) DESC, rowid DESC",
            )?
            .query_map([&name], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for stale in ids.into_iter().skip(1) {
            // The row and its citations go together: a citation to a script that no
            // longer exists is a claim nothing can be checked against, and one
            // transaction keeps that from being half-done.
            let transaction = conn.unchecked_transaction()?;
            // Deliberately local, not the host RPC: this delete shares one SQLite
            // transaction with the scripts row above, and a cross-process RPC
            // cannot join a transaction opened on this connection (ADR 0481).
            // It is a one-time migration cleanup of duplicate scripts, not a
            // runtime knowledge operation, so keeping it here is the smallest
            // coherent boundary — the host remains the only runtime writer.
            crate::knowledge::recipe_citations::delete_script_citations(&transaction, &stale)?;
            transaction.execute("DELETE FROM scripts WHERE id = ?", [&stale])?;
            transaction.commit()?;
            removed += 1;
        }
    }
    Ok(removed)
}

/// One SQLite row as the JSON object the frontend already expects: every column
/// by name, integers as numbers, integers stored in a TEXT column as numbers
/// (SQLite's dynamic typing is how `favorite` arrives as `0`), blobs as text.
/// Rows become JSON in `autotest-db` so the host and the engine render the
/// same columns the same way; these forward for the engine's call sites.
pub fn row_to_value(row: &Row<'_>) -> rusqlite::Result<Value> {
    autotest_db::rows::row_to_value(row)
}

pub fn query_rows(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> ApiResult<Vec<Value>> {
    Ok(autotest_db::rows::query_rows(conn, sql, params)?)
}

/// `SELECT *` for one id, as the JSON object the detail routes return.
pub fn query_one(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> ApiResult<Option<Value>> {
    Ok(autotest_db::rows::query_one(conn, sql, params)?)
}

/// Count that tolerates a missing table: older project databases predate
/// `executions`, and a count of "unknown" is reported as zero rather than 500.
pub fn count_or_zero(conn: &Connection, sql: &str) -> i64 {
    autotest_db::rows::count_or_zero(conn, sql)
}
