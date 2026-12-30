//! Verified browser locators: the read half, shared by the engine and the host.
//!
//! One verified locator row says "on this page, for this intent, this action,
//! `ref` worked". Recording is the engine's job (it is the side that saw the
//! browser run succeed); reading is both sides' — the engine's script author
//! and repair steps, and the host's `knowledge.recipe.locators` RPC that the
//! workbench reads.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::Result;

/// Normalise a target into a stable page fingerprint: scheme + host + path,
/// no query string, no fragment, no trailing slash. Two runs of the same page
/// must land on the same key even when a session token is appended to the URL —
/// that volatile part is exactly what must not split the library.
pub fn page_key(target: &str) -> String {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_fragment = trimmed.split('#').next().unwrap_or(trimmed);
    let without_query = without_fragment
        .split('?')
        .next()
        .unwrap_or(without_fragment);
    let mut key = without_query.to_string();
    while key.len() > 1 && key.ends_with('/') && !key.ends_with("://") {
        key.pop();
    }
    key
}

/// One verified locator row as returned by the read API.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Locator {
    pub id: i64,
    pub project_id: String,
    pub page_key: String,
    pub intent: String,
    pub action: String,
    pub ref_value: String,
    pub hits: i64,
    pub verified_at: String,
}

impl Locator {
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "page_key": self.page_key,
            "intent": self.intent,
            "action": self.action,
            "ref": self.ref_value,
            "hits": self.hits,
            "verified_at": self.verified_at,
        })
    }
}

const LOCATOR_COLUMNS: &str =
    "id, project_id, page_key, intent, action, ref_value, hits, verified_at";

fn locator_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Locator> {
    Ok(Locator {
        id: row.get(0)?,
        project_id: row.get(1)?,
        page_key: row.get(2)?,
        intent: row.get(3)?,
        action: row.get(4)?,
        ref_value: row.get(5)?,
        hits: row.get(6)?,
        verified_at: row.get(7)?,
    })
}

/// The verified locator for one (page, intent, action) slot, if any.
pub fn get_verified(
    conn: &Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
) -> Result<Option<Locator>> {
    let page = page_key(target);
    let mut statement = conn.prepare(&format!(
        "SELECT {LOCATOR_COLUMNS} FROM kb_locators \
         WHERE project_id = ?1 AND page_key = ?2 AND intent = ?3 AND action = ?4"
    ))?;
    Ok(statement
        .query_row(
            rusqlite::params![project_id, page, intent.trim(), action],
            locator_from_row,
        )
        .optional()?)
}

/// All verified locators of a project, optionally narrowed to one page. Newest
/// verification first: the read API and the UI both want what was last proven.
pub fn list_verified(
    conn: &Connection,
    project_id: &str,
    target_filter: Option<&str>,
) -> Result<Vec<Locator>> {
    let filter = target_filter
        .map(page_key)
        .filter(|value| !value.is_empty());
    let sql = match &filter {
        Some(_) => format!(
            "SELECT {LOCATOR_COLUMNS} FROM kb_locators \
             WHERE project_id = ?1 AND page_key = ?2 \
             ORDER BY verified_at DESC, intent ASC"
        ),
        None => format!(
            "SELECT {LOCATOR_COLUMNS} FROM kb_locators WHERE project_id = ?1 \
             ORDER BY verified_at DESC, intent ASC"
        ),
    };
    let mut statement = conn.prepare(&sql)?;
    let rows = match &filter {
        Some(page) => statement.query_map(rusqlite::params![project_id, page], locator_from_row)?,
        None => statement.query_map([project_id], locator_from_row)?,
    };
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// The read payload of `GET /recipe/locators` (and the host RPC carrying it).
///
/// With `intent` + `action`, answers the single known-good `ref` (`verified`)
/// for reuse; otherwise lists every verified locator of the project, optionally
/// narrowed by `target`.
pub fn payload(
    conn: &Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
) -> Result<Value> {
    if !intent.trim().is_empty() && !action.trim().is_empty() {
        let verified = get_verified(conn, project_id, target, intent, action)?;
        return Ok(json!({
            "verified": verified.as_ref().map(Locator::to_json),
            "page_key": page_key(target),
        }));
    }
    let filter = if target.trim().is_empty() {
        None
    } else {
        Some(target)
    };
    let rows = list_verified(conn, project_id, filter)?;
    let data: Vec<Value> = rows.iter().map(Locator::to_json).collect();
    Ok(json!({ "locators": data, "total": data.len() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::LOCATOR_SCHEMA)
            .expect("locator schema");
        conn.execute_batch(crate::schema::LOCATOR_INDEXES)
            .expect("locator indexes");
        conn
    }

    fn seed(conn: &Connection, target: &str, intent: &str, action: &str, reference: &str) {
        conn.execute(
            "INSERT INTO kb_locators (project_id, page_key, intent, action, ref_value, hits, \
             verified_at, updated_at) VALUES ('p1', ?1, ?2, ?3, ?4, 1, '2026-01-01T00:00:00', \
             '2026-01-01T00:00:00')",
            rusqlite::params![page_key(target), intent, action, reference],
        )
        .expect("insert locator");
    }

    #[test]
    fn page_key_drops_volatile_url_parts() {
        assert_eq!(
            page_key("http://HMI.local/login?token=abc#frag"),
            "http://HMI.local/login"
        );
        assert_eq!(
            page_key("https://hmi.local/dashboard/"),
            "https://hmi.local/dashboard"
        );
        assert_eq!(page_key("  http://hmi.local/app  "), "http://hmi.local/app");
        assert_eq!(page_key(""), "");
    }

    #[test]
    fn a_verified_locator_is_read_back_through_a_volatile_url() {
        let conn = memory_db();
        seed(
            &conn,
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e7",
        );
        let found = get_verified(
            &conn,
            "p1",
            "http://hmi.local/login?token=zzz",
            "login submit",
            "click",
        )
        .unwrap()
        .expect("row exists");
        assert_eq!(found.ref_value, "@e7");
        assert_eq!(found.hits, 1);
    }

    #[test]
    fn the_payload_lists_or_answers_one_slot() {
        let conn = memory_db();
        seed(
            &conn,
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e7",
        );
        seed(
            &conn,
            "http://hmi.local/app",
            "open settings",
            "click",
            "@e2",
        );

        let all = payload(&conn, "p1", "", "", "").unwrap();
        assert_eq!(all["total"], 2);
        assert_eq!(all["locators"].as_array().unwrap().len(), 2);

        let one_page = payload(&conn, "p1", "http://hmi.local/app/", "", "").unwrap();
        assert_eq!(one_page["total"], 1);
        assert_eq!(one_page["locators"][0]["intent"], "open settings");

        let verified = payload(
            &conn,
            "p1",
            "http://hmi.local/login?token=x",
            "login submit",
            "click",
        )
        .unwrap();
        assert_eq!(verified["verified"]["ref"], "@e7");
        assert_eq!(verified["page_key"], "http://hmi.local/login");

        // An unknown slot answers null, not an error.
        let none = payload(&conn, "p1", "http://hmi.local/login", "nope", "click").unwrap();
        assert!(none["verified"].is_null());
    }
}

/// Idempotently create the locator table. Both the engine and the host's
/// write-back call this before recording, so the table is never assumed.
pub fn ensure(conn: &Connection) -> Result<()> {
    conn.execute_batch(crate::schema::LOCATOR_SCHEMA)?;
    conn.execute_batch(crate::schema::LOCATOR_INDEXES)?;
    Ok(())
}

/// Why a verification could not be recorded. `BadRequest` is the caller's empty
/// input (kept apart from a database failure so each side can map it).
#[derive(Debug)]
pub enum LocatorError {
    BadRequest(String),
    Db(crate::Error),
}

impl std::fmt::Display for LocatorError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LocatorError::BadRequest(text) => formatter.write_str(text),
            LocatorError::Db(error) => write!(formatter, "{error}"),
        }
    }
}

/// Record a locator a real run just acted on successfully. Empty inputs are
/// rejected rather than stored as noise; a repeated (page, intent, action)
/// raises `hits` and refreshes `verified_at`.
pub fn record_verified(
    conn: &Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
    ref_value: &str,
) -> std::result::Result<i64, LocatorError> {
    if action != "click" && action != "fill" {
        return Err(LocatorError::BadRequest(format!(
            "locator action must be click or fill, got {action}"
        )));
    }
    let page = page_key(target);
    let intent = intent.trim();
    let ref_value = ref_value.trim();
    if page.is_empty() || intent.is_empty() || ref_value.is_empty() {
        return Err(LocatorError::BadRequest(
            "locator requires a target, intent and ref".to_string(),
        ));
    }
    let now = crate::cron::stamp(chrono::Local::now().naive_local());
    conn.execute(
        "INSERT INTO kb_locators (project_id, page_key, intent, action, ref_value, hits, \
         verified_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6) \
         ON CONFLICT(project_id, page_key, intent, action) DO UPDATE SET \
         ref_value = excluded.ref_value, hits = kb_locators.hits + 1, \
         verified_at = excluded.verified_at, updated_at = excluded.updated_at",
        rusqlite::params![project_id, page, intent, action, ref_value, now],
    )
    .map_err(|error| LocatorError::Db(error.into()))?;
    Ok(conn.last_insert_rowid())
}

/// Best-effort extraction of `ref → accessible name` from an `agent-browser
/// snapshot --json` payload: walks any JSON object and picks up nodes that
/// carry both a ref-like field and a name.
pub fn parse_snapshot_names(output: &str) -> std::collections::HashMap<String, String> {
    use std::collections::HashMap;
    let mut found = HashMap::new();
    let Ok(value) = serde_json::from_str::<Value>(output) else {
        return found;
    };
    fn walk(value: &Value, out: &mut HashMap<String, String>) {
        match value {
            Value::Object(map) => {
                let ref_value = map
                    .get("ref")
                    .and_then(Value::as_str)
                    .or_else(|| map.get("id").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|r| !r.is_empty());
                let name = map
                    .get("name")
                    .and_then(Value::as_str)
                    .or_else(|| map.get("label").and_then(Value::as_str))
                    .map(str::trim)
                    .filter(|n| !n.is_empty());
                if let (Some(reference), Some(label)) = (ref_value, name) {
                    out.entry(reference.to_string())
                        .or_insert_with(|| label.to_string());
                }
                for child in map.values() {
                    walk(child, out);
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item, out);
                }
            }
            _ => {}
        }
    }
    walk(&value, &mut found);
    found
}
