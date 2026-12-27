//! Local stand-ins for the autotest helpers the knowledge code used.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

use super::error::ApiResult;

pub fn table_columns(conn: &Connection, table: &str) -> ApiResult<Vec<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Interpreter used for PDF extraction, if the user configured one.
///
/// PDF text extraction shells out to `pdfplumber`; nothing else in the
/// knowledge base needs Python. Returning `None` is a supported state: the
/// caller fails that one file with a readable reason and every other format
/// keeps working. The autotest project-database layout was dropped here
/// because this host keeps knowledge in its single database.
pub fn python_executable(_service_root: &Path) -> Option<PathBuf> {
    std::env::var_os("PI_PYTHON").map(PathBuf::from)
}

fn row_to_value(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut map = Map::new();
    for i in 0..row.as_ref().column_count() {
        let name = row.as_ref().column_name(i)?.to_string();
        let value = match row.get_ref(i)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(v) => Value::from(v),
            ValueRef::Real(v) => Value::from(v),
            ValueRef::Text(v) => Value::from(String::from_utf8_lossy(v).into_owned()),
            ValueRef::Blob(v) => Value::from(String::from_utf8_lossy(v).into_owned()),
        };
        map.insert(name, value);
    }
    Ok(Value::Object(map))
}

pub fn query_rows(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> ApiResult<Vec<Value>> {
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(row_to_value(row)?);
    }
    Ok(out)
}

pub fn query_one(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> ApiResult<Option<Value>> {
    Ok(query_rows(conn, sql, params)?.pop())
}

/// Read a script for state classification; unreadable = empty, never an error.
pub fn read_script_text(filepath: &str) -> String {
    if filepath.is_empty() {
        return String::new();
    }
    std::fs::read(filepath)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default()
}
