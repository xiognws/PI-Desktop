//! Three-tier knowledge-record search, ported from the autotest workflow's
//! `knowledge_bridge` + `workflow/store::search_knowledge`. The workflow now
//! calls this over `knowledge.records.search` so the project database has one
//! reader implementation, the same one the personal knowledge page uses.
//!
//! Tiers, narrowest first:
//!   1. CJK bigram index (`search_index::search`) for Han text / identifiers;
//!   2. the `knowledge_fts` phrase query for a pure-Latin query;
//!   3. `LIKE` as the last resort.
//!
//! Row shape is a wire contract: the bigram tier reshapes to the LIKE tier's
//! shape (tag list, no `score`) when the query the trigram index answered was
//! not itself an FTS phrase. Do not "simplify" that — fixtures and the workbench
//! render these fields.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use super::error::ApiResult;
use super::{search_index, text};

fn fts_ready(conn: &Connection) -> bool {
    let found: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge_fts'",
            [],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    found.is_some()
}

/// A safe FTS phrase query, or `None` when the terms are too short to index.
fn fts_query(query: &str) -> Option<String> {
    let tokens: Vec<&str> = query
        .split_whitespace()
        .filter(|token| token.chars().count() >= 3)
        .collect();
    if tokens.is_empty() {
        return None;
    }
    Some(
        tokens
            .iter()
            .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// Reshape indexed rows into the row the `LIKE` tier produced for the same
/// query: tag list instead of comma-joined column, and no `score`.
fn like_shape(records: Vec<Value>) -> Vec<Value> {
    records
        .into_iter()
        .map(|record| match record {
            Value::Object(mut map) => {
                map.remove("score");
                let tags = map
                    .get("tags")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .split(',')
                    .filter(|tag| !tag.is_empty())
                    .map(Value::from)
                    .collect::<Vec<_>>();
                map.insert("tags".to_string(), Value::Array(tags));
                Value::Object(map)
            }
            other => other,
        })
        .collect()
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

/// Tier 3: `LIKE` over `knowledge_records` — the same last resort the Python
/// service used, ported verbatim so the row shape stays byte-compatible.
pub fn search_knowledge(
    conn: &Connection,
    project_id: &str,
    query: &str,
    module: &str,
    tags: &str,
    limit: i64,
) -> ApiResult<Vec<Value>> {
    let mut where_clause = vec![
        "project_id = ?".to_string(),
        // Superseded records stay in the table as history but never surface as
        // current knowledge.
        "COALESCE(superseded_by, 0) = 0".to_string(),
    ];
    let mut values: Vec<rusqlite::types::Value> = vec![project_id.to_string().into()];
    if !module.is_empty() {
        where_clause.push("module = ?".to_string());
        values.push(module.to_string().into());
    }
    if !tags.is_empty() {
        where_clause.push("tags LIKE ?".to_string());
        values.push(format!("%{tags}%").into());
    }
    if !query.is_empty() {
        where_clause.push("(title LIKE ? OR content LIKE ?)".to_string());
        values.push(format!("%{query}%").into());
        values.push(format!("%{query}%").into());
    }
    values.push(limit.into());
    let sql = format!(
        "SELECT id, module, record_type, title, content, tags, source_ref, created_at \
         FROM knowledge_records WHERE {} ORDER BY created_at DESC LIMIT ?",
        where_clause.join(" AND ")
    );
    let excerpt_terms: Vec<&str> = query.split_whitespace().collect();
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(rusqlite::params_from_iter(values), |row| {
        let tags_text: Option<String> = row.get(5)?;
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "module": row.get::<_, Option<String>>(1)?,
            "record_type": row.get::<_, Option<String>>(2)?,
            "title": row.get::<_, Option<String>>(3)?,
            "excerpt": text::excerpt_around(
                &row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                &excerpt_terms,
                text::SEARCH_EXCERPT_CHARS,
            ),
            "tags": tags_text
                .unwrap_or_default()
                .split(',')
                .filter(|item| !item.is_empty())
                .map(|item| item.to_string())
                .collect::<Vec<_>>(),
            "source_ref": row.get::<_, Option<String>>(6)?,
            "created_at": row.get::<_, Option<String>>(7)?,
        }))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// Search one scope's knowledge records across all three tiers.
pub fn search_records(
    conn: &Connection,
    project_id: &str,
    query: &str,
    module: &str,
    tags: &str,
    limit: i64,
) -> ApiResult<Vec<Value>> {
    let limit = limit.clamp(1, 200);
    if !query.is_empty() {
        let indexed = search_index::search(conn, project_id, query, module, tags, limit)?;
        if let Some(records) = indexed {
            if !records.is_empty() {
                return Ok(if fts_query(query).is_none() {
                    like_shape(records)
                } else {
                    records
                });
            }
        }
    }
    let fts = if !query.is_empty() && fts_ready(conn) {
        fts_query(query)
    } else {
        None
    };
    let Some(fts) = fts else {
        return search_knowledge(conn, project_id, query, module, tags, limit);
    };

    let mut where_clause = vec![
        "r.project_id = ?".to_string(),
        "knowledge_fts MATCH ?".to_string(),
        "COALESCE(r.superseded_by, 0) = 0".to_string(),
    ];
    let mut values: Vec<rusqlite::types::Value> = vec![project_id.to_string().into(), fts.into()];
    if !module.is_empty() {
        where_clause.push("r.module = ?".to_string());
        values.push(module.to_string().into());
    }
    if !tags.is_empty() {
        where_clause.push("r.tags LIKE ?".to_string());
        values.push(format!("%{tags}%").into());
    }
    values.push(limit.into());
    let query_terms: Vec<&str> = query
        .split_whitespace()
        .filter(|token| !token.trim().is_empty())
        .collect();
    let sql = format!(
        "SELECT r.id, r.module, r.record_type, r.title, r.content, \
         r.tags, r.source_ref, r.created_at, bm25(knowledge_fts) AS score \
         FROM knowledge_fts JOIN knowledge_records r ON r.id = knowledge_fts.rowid \
         WHERE {} ORDER BY score ASC, r.created_at DESC LIMIT ?",
        where_clause.join(" AND ")
    );

    let mut statement = match conn.prepare(&sql) {
        Ok(statement) => statement,
        Err(_) => return search_knowledge(conn, project_id, query, module, tags, limit),
    };
    let rows = statement.query_map(rusqlite::params_from_iter(values), |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "module": row.get::<_, Option<String>>(1)?,
            "record_type": row.get::<_, Option<String>>(2)?,
            "title": row.get::<_, Option<String>>(3)?,
            "excerpt": text::excerpt_around(
                &row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                &query_terms,
                text::SEARCH_EXCERPT_CHARS,
            ),
            "tags": row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            "source_ref": row.get::<_, Option<String>>(6)?,
            "created_at": row.get::<_, Option<String>>(7)?,
            "score": round4(row.get::<_, Option<f64>>(8)?.unwrap_or(0.0)),
        }))
    });
    let rows = match rows {
        Ok(rows) => rows,
        Err(_) => return search_knowledge(conn, project_id, query, module, tags, limit),
    };
    let mut out = Vec::new();
    for row in rows {
        match row {
            Ok(value) => out.push(value),
            Err(_) => return search_knowledge(conn, project_id, query, module, tags, limit),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA;

    fn seeded() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(PROJECT_KNOWLEDGE_SCHEMA).unwrap();
        super::super::store::ensure_knowledge_tables(&conn).unwrap();
        conn
    }

    #[test]
    fn like_tier_finds_a_record_and_returns_a_tag_list() {
        let conn = seeded();
        let id = super::super::store::save_knowledge(
            &conn,
            "p1",
            "spec",
            "过压保护阈值",
            "过压保护在 0x22 寄存器配置，阈值 18V",
            "power",
            &["power".to_string(), "dtc".to_string()],
            "doc:1#1",
        )
        .unwrap();
        assert!(id > 0);
        let rows = search_records(&conn, "p1", "过压保护", "", "", 20).unwrap();
        assert!(!rows.is_empty(), "LIKE/bigram tier should find the record");
        assert!(rows[0].get("excerpt").is_some());
    }

    #[test]
    fn search_is_scoped_to_one_project() {
        let conn = seeded();
        super::super::store::save_knowledge(&conn, "p1", "spec", "alpha", "one", "", &[], "")
            .unwrap();
        let rows = search_records(&conn, "p2", "alpha", "", "", 20).unwrap();
        assert!(rows.is_empty(), "another project's record must not leak");
    }

    #[test]
    fn superseded_records_drop_out_of_search() {
        let conn = seeded();
        let old = super::super::store::save_knowledge(
            &conn,
            "p1",
            "rule",
            "阈值取 18V",
            "过压保护阈值取 18V",
            "",
            &[],
            "",
        )
        .unwrap();
        let new = super::super::store::save_knowledge(
            &conn,
            "p1",
            "rule",
            "阈值取 20V",
            "过压保护阈值改为 20V，18V 会误报",
            "",
            &[],
            "",
        )
        .unwrap();
        assert_eq!(
            search_records(&conn, "p1", "过压保护", "", "", 20)
                .unwrap()
                .len(),
            2
        );

        assert_eq!(
            super::super::store::mark_superseded(&conn, "p1", &[old], new).unwrap(),
            1
        );

        let rows = search_records(&conn, "p1", "过压保护", "", "", 20).unwrap();
        assert_eq!(rows.len(), 1, "the retired record must not surface");
        assert!(rows[0].to_string().contains("20V"));

        // Retiring the same record twice is a no-op, not an error.
        assert_eq!(
            super::super::store::mark_superseded(&conn, "p1", &[old], new).unwrap(),
            0
        );
    }

    #[test]
    fn superseding_cannot_reach_another_project() {
        let conn = seeded();
        let foreign =
            super::super::store::save_knowledge(&conn, "p2", "rule", "beta", "beta", "", &[], "")
                .unwrap();
        let mine =
            super::super::store::save_knowledge(&conn, "p1", "rule", "alpha", "alpha", "", &[], "")
                .unwrap();

        assert_eq!(
            super::super::store::mark_superseded(&conn, "p1", &[foreign], mine).unwrap(),
            0,
            "a guessed id from another project must not be retired"
        );
        assert_eq!(
            search_records(&conn, "p2", "beta", "", "", 20)
                .unwrap()
                .len(),
            1
        );
    }
}
