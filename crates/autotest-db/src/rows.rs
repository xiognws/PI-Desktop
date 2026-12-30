//! Rows as JSON: the shape every AutoTest read returns.
//!
//! The Vue workbench was written against Python's `dict(row)` — every column,
//! snake_case, SQLite's own rendering — so a row is converted column by column
//! instead of through hand-written structs, which would silently drop a column
//! the UI reads. Both host-core and the engine read project databases through
//! this, so a field cannot look different depending on who answered.

use rusqlite::types::ValueRef;
use rusqlite::{Connection, Row};
use serde_json::{Map, Value};

use crate::Result;

pub fn row_to_value(row: &Row<'_>) -> rusqlite::Result<Value> {
    let mut map = Map::new();
    for (index, name) in row.as_ref().column_names().iter().enumerate() {
        let value = match row.get_ref(index)? {
            ValueRef::Null => Value::Null,
            ValueRef::Integer(number) => Value::from(number),
            ValueRef::Real(number) => serde_json::Number::from_f64(number)
                .map(Value::Number)
                .unwrap_or(Value::Null),
            ValueRef::Text(bytes) => Value::from(String::from_utf8_lossy(bytes).into_owned()),
            ValueRef::Blob(bytes) => Value::from(String::from_utf8_lossy(bytes).into_owned()),
        };
        map.insert(name.to_string(), value);
    }
    Ok(Value::Object(map))
}

pub fn query_rows(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> Result<Vec<Value>> {
    let mut statement = conn.prepare(sql)?;
    let mut rows = statement.query(params)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        out.push(row_to_value(row)?);
    }
    Ok(out)
}

/// `SELECT *` for one id, as the JSON object the detail routes return.
pub fn query_one(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> Result<Option<Value>> {
    let mut rows = query_rows(conn, sql, params)?;
    Ok(rows.pop())
}

/// Count that tolerates a missing table: older project databases predate
/// `executions`, and a count of "unknown" is reported as zero rather than an
/// error.
pub fn count_or_zero(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |row| row.get::<_, i64>(0))
        .unwrap_or(0)
}
