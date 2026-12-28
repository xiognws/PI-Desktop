//! Move the legacy `kv/projectMemory` entries into the durable memory store.
//!
//! Before the project memory entry point became a view over `memories`, each
//! project stored one `kv` row in the `projectMemory` namespace holding either
//! `{"content","updatedAt"}` or `{"format":"entries-v1","content","entries",
//! "updatedAt"}`. The rows now live in `memories` with `scope = 'project'`,
//! `source = 'user'`, so a user upgrading keeps what they wrote.
//!
//! The migration is idempotent: a project that already has owned rows is left
//! alone, and the imported `kv` row is kept (unread) rather than deleted, so a
//! downgrade still finds the last state it wrote.

use super::*;
use crate::memory::content_hash;
use rusqlite::Connection;
use serde_json::Value;
use std::path::Path;

pub(crate) fn migrate_v50_to_v51(conn: &Connection, _path: &Path) -> Result<()> {
    migrate(conn)?;
    conn.execute_batch("PRAGMA user_version = 51")?;
    Ok(())
}

/// Import every legacy `kv/projectMemory` row into the memory store.
pub(crate) fn migrate(conn: &Connection) -> Result<()> {
    let rows: Vec<(String, String, i64)> = {
        let mut statement = conn.prepare(
            "SELECT key, value_json, updated_at FROM kv WHERE ns = 'projectMemory'",
        )?;
        let mapped = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (key, value_json, updated_at) in rows {
        let Some(project_path) = super::repositories::normalize_project_path(&key) else {
            continue;
        };
        if has_owned_rows(conn, &project_path)? {
            continue;
        }
        let value: Value = match serde_json::from_str(&value_json) {
            Ok(value) => value,
            Err(_) => continue,
        };
        let entries = legacy_entries(&value);
        for (index, (id, title, body)) in entries.into_iter().enumerate() {
            let created_at = updated_at.saturating_add(index as i64);
            insert_entry(conn, &id, &project_path, &title, &body, created_at)?;
        }
    }
    Ok(())
}

/// A project that already owns memory rows was written by the new entry point.
fn has_owned_rows(conn: &Connection, project_path: &str) -> Result<bool> {
    let count: i64 = conn.query_row(
        "SELECT count(*) FROM memories
          WHERE scope = 'project' AND project_path = ?1 AND source = 'user'",
        params![project_path],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

/// Read the entry list, falling back to the older single-content shape.
/// The stored entry id is carried through so panel references survive the move.
fn legacy_entries(value: &Value) -> Vec<(String, String, String)> {
    if let Some(entries) = value.get("entries").and_then(Value::as_array) {
        let parsed: Vec<(String, String, String)> = entries
            .iter()
            .filter_map(|entry| {
                let body = entry.get("content").and_then(Value::as_str)?.trim();
                if body.is_empty() {
                    return None;
                }
                let title = entry
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                Some((id, title, body.to_string()))
            })
            .collect();
        if !parsed.is_empty() {
            return parsed;
        }
    }
    match value.get("content").and_then(Value::as_str) {
        Some(content) if !content.trim().is_empty() => {
            vec![(String::new(), String::new(), content.trim().to_string())]
        }
        _ => Vec::new(),
    }
}
/// True when some `memories` row already uses this id.
fn id_taken(conn: &Connection, id: &str) -> Result<bool> {
    let taken: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM memories WHERE id = ?1)",
        params![id],
        |row| row.get(0),
    )?;
    Ok(taken)
}

/// Insert one imported entry, satisfying the memory table's title/body bounds.
fn insert_entry(
    conn: &Connection,
    entry_id: &str,
    project_path: &str,
    title: &str,
    body: &str,
    created_at: i64,
) -> Result<()> {
    let title = super::repositories::project_memory_row_title(title, body);
    let body: String = body.chars().take(MAX_BODY_CHARS).collect();
    if body.trim().is_empty() {
        return Ok(());
    }
    // Reuse the entry id recorded in the old kv payload when nobody owns it yet,
    // so anything that referenced that id keeps working after the upgrade.
    let id = if entry_id.is_empty() || id_taken(conn, entry_id)? {
        uuid::Uuid::new_v4().to_string()
    } else {
        entry_id.to_string()
    };
    conn.execute(
        "INSERT INTO memories (
            id, scope, project_path, session_id, kind, title, body, tags, source,
            confidence, pinned, content_hash, use_count, created_at, updated_at,
            last_used_at, valid_from, valid_until, superseded_by
         ) VALUES (?1, 'project', ?2, NULL, 'fact', ?3, ?4, '[]', 'user',
            0.7, 0, ?5, 0, ?6, ?6, NULL, ?6, NULL, NULL)",
        params![
            id,
            project_path,
            title,
            body,
            content_hash(&title, &body),
            created_at
        ],
    )?;
    conn.execute(
        "INSERT INTO memories_fts (rowid, title, body, tags)
         SELECT rowid, title, body, tags FROM memories WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

/// `memories.body` is capped at 8000 characters by a `CHECK` constraint.
const MAX_BODY_CHARS: usize = 8000;
