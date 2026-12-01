//! Knowledge-base lookup for the workflow routes.
//!
//! `knowledge_records` is shared with the knowledge routes (which own ingestion);
//! this shim only reads it. Three tiers, narrowest first:
//!
//! 1. the CJK bigram index (`knowledge::search_index`) for a query that contains
//!    Han text or an exact identifier — `过压`, `过压保护`, `0x22`. The legacy
//!    trigram index cannot express a two-character Chinese term at all, which is
//!    why this tier exists.
//! 2. the original `knowledge_fts` phrase query for a pure-Latin query.
//! 3. `LIKE`, the same last resort as `knowledge/store.py:search_records`.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::knowledge::search_index;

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
///
/// Mixed queries ("读 DTC") would hand "读" to the trigram tokenizer and match
/// nothing, so only terms of at least 3 characters survive; if none do, the
/// whole query degrades to `LIKE`.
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

/// Reshape indexed rows into the row the `LIKE` tier produced for the same query:
/// a tag list instead of the comma-joined column, and no `score`. Clients that
/// already parsed these rows (and the contract fixtures recorded from the Python
/// service) keep seeing the same fields.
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
        // Han text and identifiers: the bigram index is the only one that can
        // answer these, and an empty answer still falls through to `LIKE`.
        let indexed = search_index::search(conn, project_id, query, module, tags, limit)?;
        if let Some(records) = indexed {
            if !records.is_empty() {
                // A query the trigram index could not express used to be answered
                // by `LIKE`, whose rows carry a tag list and no score. Keep that
                // shape: the response contract must not change with the ranking
                // that produced it.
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
        return super::store::search_knowledge(conn, project_id, query, module, tags, limit);
    };

    let mut where_clause = vec!["r.project_id = ?".to_string(), "knowledge_fts MATCH ?".to_string()];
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
    let sql = format!(
        "SELECT r.id, r.module, r.record_type, r.title, substr(r.content, 1, 400), \
         r.tags, r.source_ref, r.created_at, bm25(knowledge_fts) AS score \
         FROM knowledge_fts JOIN knowledge_records r ON r.id = knowledge_fts.rowid \
         WHERE {} ORDER BY score ASC, r.created_at DESC LIMIT ?",
        where_clause.join(" AND ")
    );

    let mut statement = match conn.prepare(&sql) {
        Ok(statement) => statement,
        // A database without FTS5 support answers "no such module": degrade
        // instead of failing the route.
        Err(_) => return super::store::search_knowledge(conn, project_id, query, module, tags, limit),
    };
    let rows = statement.query_map(rusqlite::params_from_iter(values), |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "module": row.get::<_, Option<String>>(1)?,
            "record_type": row.get::<_, Option<String>>(2)?,
            "title": row.get::<_, Option<String>>(3)?,
            "excerpt": row.get::<_, Option<String>>(4)?,
            "tags": row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            "source_ref": row.get::<_, Option<String>>(6)?,
            "created_at": row.get::<_, Option<String>>(7)?,
            "score": round4(row.get::<_, Option<f64>>(8)?.unwrap_or(0.0)),
        }))
    });
    let rows = match rows {
        Ok(rows) => rows,
        Err(_) => return super::store::search_knowledge(conn, project_id, query, module, tags, limit),
    };
    let mut out = Vec::new();
    for row in rows {
        match row {
            Ok(value) => out.push(value),
            Err(_) => return super::store::search_knowledge(conn, project_id, query, module, tags, limit),
        }
    }
    Ok(out)
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

/// Chunks store only a block index as their title; the document name has to be
/// looked up from `source_ref` (`doc:<id>#<n>`), because that name is what the
/// case text quotes.
pub fn document_name(conn: &Connection, record: &Value) -> String {
    let reference = record
        .get("source_ref")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(rest) = reference.strip_prefix("doc:") {
        let doc_id = rest.split('#').next().unwrap_or("");
        let found: Option<Option<String>> = conn
            .query_row(
                "SELECT filename FROM knowledge_docs WHERE id = ?1",
                [doc_id],
                |row| row.get(0),
            )
            .optional()
            .unwrap_or(None);
        if let Some(Some(filename)) = found {
            if !filename.is_empty() {
                return filename;
            }
        }
    }
    let title = record
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !title.is_empty() {
        return title;
    }
    if !reference.is_empty() {
        return reference;
    }
    "项目资料".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::store;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        store::ensure_knowledge_tables(&conn).expect("knowledge tables");
        conn
    }

    /// Import one document the way the knowledge routes do: chunk rows written by
    /// `save_document`, which is what maintains the shadow index.
    fn import(conn: &Connection, chunks: &[(&str, &str)]) {
        let pairs: Vec<(String, String)> = chunks
            .iter()
            .map(|(title, content)| (title.to_string(), content.to_string()))
            .collect();
        store::save_document(
            conn,
            store::NewDocument {
                project_id: "p1",
                filename: "BMS 需求.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "BMS",
                tags: &[],
                truncated: false,
                chunks: &pairs,
                doc_id: "doc-0000cccc",
                sha256: "abc",
            },
        )
        .expect("save document");
    }

    #[test]
    fn two_char_query_finds_an_imported_chunk() {
        let conn = memory_db();
        import(
            &conn,
            &[
                ("1. 保护功能", "母线电压超过 30V 时进入过压保护状态"),
                ("2. 采集功能", "采集单体电压与温度"),
            ],
        );

        let records = search_records(&conn, "p1", "过压", "", "", 20).expect("search");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["title"], json!("1. 保护功能"));
        assert_eq!(records[0]["source_ref"], json!("doc:doc-0000cccc#1"));
        // Row shape unchanged: a two-character query was answered by `LIKE`
        // before this index existed, and its rows carry a tag list, not a score.
        for key in [
            "id",
            "module",
            "record_type",
            "title",
            "excerpt",
            "tags",
            "source_ref",
            "created_at",
        ] {
            assert!(!records[0][key].is_null(), "{key} must be present");
        }
        assert_eq!(records[0]["tags"], json!([]));
        assert!(records[0].get("score").is_none());

        // A three-character query kept the FTS row shape, score included.
        let long = search_records(&conn, "p1", "过压保", "", "", 20).expect("search");
        assert_eq!(long.len(), 1);
        assert!(long[0]["score"].is_number());
        assert_eq!(long[0]["tags"], json!(""));
        assert_eq!(document_name(&conn, &records[0]), "BMS 需求.md");
    }

    #[test]
    fn latin_query_keeps_the_legacy_tier() {
        let conn = memory_db();
        import(
            &conn,
            &[("1. 保护功能", "母线电压超过 30V 时进入 overvoltage protection")],
        );
        let records = search_records(&conn, "p1", "overvoltage", "", "", 20).expect("search");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0]["title"], json!("1. 保护功能"));
    }

    #[test]
    fn an_impossible_query_falls_back_to_like() {
        let conn = memory_db();
        import(&conn, &[("1. 保护功能", "母线过压保护")]);
        // Two Han characters that live in no record: an empty bigram answer must
        // still reach the LIKE tier rather than short-circuiting to nothing.
        assert!(search_records(&conn, "p1", "绝缘", "", "", 20)
            .expect("search")
            .is_empty());
        // …and a single Han character keeps the pre-existing LIKE behaviour.
        assert_eq!(
            search_records(&conn, "p1", "压", "", "", 20)
                .expect("search")
                .len(),
            1
        );
        // An empty query lists recent records, as before.
        assert_eq!(
            search_records(&conn, "p1", "", "", "", 20)
                .expect("search")
                .len(),
            1
        );
    }
}
