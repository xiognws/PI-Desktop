//! Knowledge tables, queries and the full-text index.
//!
//! Ported from `autotest/knowledge/store.py`. Two things are kept apart:
//!
//! * `knowledge_docs` records which file was imported and how many chunks it
//!   became. The file itself lives in `<project>/knowledge/<doc_id>/<filename>`.
//! * the chunks are rows in `knowledge_records` (`record_type='doc-chunk'`,
//!   `source_ref='doc:<doc_id>#<n>'`), so the existing search/model kept working
//!   without a second data model.
//!
//! The DDL is copied verbatim from the Python service: these tables are shared
//! with a database a Python build may have created, so a column type or default
//! may not drift.

use chrono::Local;
use rusqlite::Connection;
use serde_json::{json, Value};

use crate::knowledge::error::ApiResult;
use crate::knowledge::host_adapter as db;

pub const DOC_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS knowledge_docs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    stored_path TEXT NOT NULL,
    format TEXT DEFAULT '',
    size INTEGER DEFAULT 0,
    module TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    chunk_count INTEGER DEFAULT 0,
    truncated INTEGER DEFAULT 0,
    sha256 TEXT DEFAULT '',
    created_at TEXT
);
";

// `knowledge_records` is declared by the workflow store in Python; the Rust
// schema module has no such table yet, and the knowledge routes cannot insert a
// chunk without it. Same DDL, `IF NOT EXISTS`, so both halves can create it.
pub const RECORDS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS knowledge_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    module TEXT DEFAULT '',
    record_type TEXT NOT NULL,
    title TEXT DEFAULT '',
    content TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    source_ref TEXT DEFAULT '',
    created_at TEXT,
    status TEXT DEFAULT 'active',
    superseded_by INTEGER
);
";

const FTS_TAIL: &str = "
CREATE TRIGGER IF NOT EXISTS knowledge_fts_ai AFTER INSERT ON knowledge_records BEGIN
    INSERT INTO knowledge_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;
CREATE TRIGGER IF NOT EXISTS knowledge_fts_ad AFTER DELETE ON knowledge_records BEGIN
    INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content)
        VALUES ('delete', old.id, old.title, old.content);
END;
CREATE TRIGGER IF NOT EXISTS knowledge_fts_au AFTER UPDATE ON knowledge_records BEGIN
    INSERT INTO knowledge_fts(knowledge_fts, rowid, title, content)
        VALUES ('delete', old.id, old.title, old.content);
    INSERT INTO knowledge_fts(rowid, title, content) VALUES (new.id, new.title, new.content);
END;
";

/// Indexes the read paths actually use. Every one of them is a `project_id`-scoped
/// lookup, and without an index each is a full scan of every chunk in the project:
/// the document list, the chunk pages, the delete and rebuild sweeps
/// (`source_ref LIKE 'doc:<id>#%'` still scans, but with the project prefix), and
/// the module filter. Safe to re-run: `IF NOT EXISTS` on an index that is already
/// there is a no-op that takes no write lock.
///
/// Nothing here may reference `sha256`: it runs before [`ensure_knowledge_tables`]
/// has added that column to a database written by an older build.
const INDEXES: &str = "
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_project ON knowledge_docs (project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_name ON knowledge_docs (project_id, filename);
CREATE INDEX IF NOT EXISTS idx_knowledge_records_project ON knowledge_records (project_id, source_ref);
CREATE INDEX IF NOT EXISTS idx_knowledge_records_module ON knowledge_records (project_id, module, created_at);
";

/// Indexes over `sha256`, created only after the column is guaranteed to exist.
/// The last one is the repair scan's own predicate: once every document has a
/// digest, [`backfill_sha`]'s `WHERE sha256 = ''` is answered by an empty index
/// instead of walking `knowledge_docs` on every open.
const SHA_INDEXES: &str = "
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_digest ON knowledge_docs (project_id, sha256);
CREATE INDEX IF NOT EXISTS idx_knowledge_docs_unhashed ON knowledge_docs (sha256) WHERE sha256 = '';
";

/// `datetime.now().isoformat(timespec="seconds")`.
pub fn now() -> String {
    Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

fn fts_exists(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge_fts'",
        [],
        |row| row.get::<_, String>(0),
    )
    .is_ok()
}

/// Build the FTS5 index and backfill the rows already in the database. A SQLite
/// without FTS5 leaves no index behind, and search degrades to LIKE — the same
/// outcome as the Python service, so the failure is swallowed rather than
/// turned into a 500 on a knowledge import.
fn create_fts(conn: &Connection) {
    let body = "title, content, content='knowledge_records', content_rowid='id'";
    for tokenizer in ["trigram", "unicode61"] {
        let sql = format!(
            "CREATE VIRTUAL TABLE knowledge_fts USING fts5({body}, tokenize='{tokenizer}')"
        );
        if conn.execute_batch(&sql).is_ok() {
            let _ = conn.execute_batch(FTS_TAIL);
            let _ =
                conn.execute_batch("INSERT INTO knowledge_fts(knowledge_fts) VALUES('rebuild')");
            return;
        }
        let _ = conn.execute_batch("DROP TABLE IF EXISTS knowledge_fts");
    }
    let _ = conn.execute_batch("DROP TABLE IF EXISTS knowledge_fts");
}

/// Idempotent: create the tables, add the dedupe column an old database lacks,
/// and build the index when it is missing.
pub fn ensure_knowledge_tables(conn: &Connection) -> ApiResult<()> {
    conn.execute_batch(DOC_SCHEMA)?;
    conn.execute_batch(RECORDS_SCHEMA)?;
    conn.execute_batch(INDEXES)?;
    let columns = db::table_columns(conn, "knowledge_docs")?;
    if !columns.iter().any(|name| name == "sha256") {
        conn.execute(
            "ALTER TABLE knowledge_docs ADD COLUMN sha256 TEXT DEFAULT ''",
            [],
        )?;
    }
    // Knowledge lifecycle: the database is the authority, so a record is never
    // overwritten in place. A correction inserts a new row and points the old one
    // at it, which keeps history readable and lets retrieval hide stale answers.
    let record_columns = db::table_columns(conn, "knowledge_records")?;
    if !record_columns.iter().any(|name| name == "status") {
        conn.execute(
            "ALTER TABLE knowledge_records ADD COLUMN status TEXT DEFAULT 'active'",
            [],
        )?;
    }
    if !record_columns.iter().any(|name| name == "superseded_by") {
        conn.execute(
            "ALTER TABLE knowledge_records ADD COLUMN superseded_by INTEGER",
            [],
        )?;
    }
    // Only after the column exists: an index over `sha256` fails on the table an
    // older build left behind.
    conn.execute_batch(SHA_INDEXES)?;
    if !fts_exists(conn) {
        create_fts(conn);
    }
    // The CJK bigram shadow index and the vocabulary tables. Additive: an old
    // database keeps its rows and gets the new columns plus a one-pass backfill.
    super::search_index::ensure(conn)?;
    // The recipe book's three tables. Created here, written by the deterministic
    // extractors, read by the author step; an old database simply gains them.
    super::recipe::ensure(conn)?;
    backfill_sha(conn, 200)?;
    Ok(())
}

/// Recompute the digest for documents stored before the dedupe column existed.
/// The original bytes are still at `stored_path`, so one pass fixes them; the
/// limit keeps the work bounded on a large database.
pub fn backfill_sha(conn: &Connection, limit: i64) -> ApiResult<i64> {
    let mut statement =
        conn.prepare("SELECT id, stored_path FROM knowledge_docs WHERE sha256 = '' LIMIT ?1")?;
    let rows = statement
        .query_map([limit], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut filled = 0;
    for (doc_id, stored_path) in rows {
        if stored_path.is_empty() {
            continue;
        }
        let Ok(bytes) = std::fs::read(&stored_path) else {
            continue;
        };
        conn.execute(
            "UPDATE knowledge_docs SET sha256 = ?1 WHERE id = ?2",
            rusqlite::params![super::sha256::hex_digest(&bytes), doc_id],
        )?;
        filled += 1;
    }
    Ok(filled)
}

#[derive(Debug, Clone)]
pub struct ExistingDoc {
    pub doc_id: String,
    pub filename: String,
    pub chunks: i64,
    pub format: String,
}

/// A document already imported with the same bytes, so a second upload becomes
/// a skip instead of duplicate chunks.
pub fn find_document_by_sha(
    conn: &Connection,
    project_id: &str,
    sha256: &str,
) -> ApiResult<Option<ExistingDoc>> {
    if sha256.is_empty() {
        return Ok(None);
    }
    let mut statement = conn.prepare(
        "SELECT id, filename, chunk_count, format FROM knowledge_docs \
         WHERE project_id = ?1 AND sha256 = ?2 ORDER BY created_at DESC LIMIT 1",
    )?;
    let mut rows = statement.query(rusqlite::params![project_id, sha256])?;
    match rows.next()? {
        Some(row) => Ok(Some(ExistingDoc {
            doc_id: row.get(0)?,
            filename: row.get(1)?,
            chunks: row.get(2)?,
            format: row.get(3)?,
        })),
        None => Ok(None),
    }
}

pub struct NewDocument<'a> {
    pub project_id: &'a str,
    pub filename: &'a str,
    pub stored_path: &'a str,
    pub file_format: &'a str,
    pub size: i64,
    pub module: &'a str,
    pub tags: &'a [String],
    pub truncated: bool,
    pub chunks: &'a [(String, String)],
    pub doc_id: &'a str,
    pub sha256: &'a str,
}

/// Write the document row and its chunks. Both happen in one transaction: a
/// half-written document would show a chunk count that does not exist.
pub fn save_document(conn: &Connection, document: NewDocument<'_>) -> ApiResult<String> {
    let tags_text = document
        .tags
        .iter()
        .filter(|tag| !tag.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(",");
    let created_at = now();
    // One transaction, as the doc comment promises: without it every chunk commits
    // (and fsyncs) on its own, and a failure halfway leaves a document whose
    // `chunk_count` names rows that do not exist. The row writer is opened once
    // for the whole document: a probe of the table shape and a prepared vocabulary
    // insert per chunk costs more than the chunk row itself.
    let transaction = conn.unchecked_transaction()?;
    transaction.execute(
        "INSERT INTO knowledge_docs (id, project_id, filename, stored_path, format, size, \
         module, tags, chunk_count, truncated, sha256, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
        rusqlite::params![
            document.doc_id,
            document.project_id,
            document.filename,
            document.stored_path,
            document.file_format,
            document.size,
            document.module,
            tags_text,
            document.chunks.len() as i64,
            i64::from(document.truncated),
            document.sha256,
            created_at,
        ],
    )?;
    {
        let mut writer = super::search_index::RowWriter::open(&transaction)?;
        for (index, (title, content)) in document.chunks.iter().enumerate() {
            transaction.execute(
                "INSERT INTO knowledge_records (project_id, module, record_type, title, content, \
                 tags, source_ref, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                rusqlite::params![
                    document.project_id,
                    document.module,
                    "doc-chunk",
                    title,
                    content,
                    tags_text,
                    format!("doc:{}#{}", document.doc_id, index + 1),
                    created_at,
                ],
            )?;
            if let Some(writer) = writer.as_mut() {
                writer.index(transaction.last_insert_rowid(), title, content)?;
            }
        }
    }
    transaction.commit()?;
    Ok(document.doc_id.to_string())
}

pub fn list_documents(conn: &Connection, project_id: &str) -> ApiResult<Vec<Value>> {
    let mut documents = db::query_rows(
        conn,
        "SELECT id AS doc_id, filename, format, size, module, tags, chunk_count, truncated, \
         created_at, sha256 FROM knowledge_docs WHERE project_id = ?1 ORDER BY created_at DESC",
        [project_id],
    )?;
    for document in documents.iter_mut() {
        let truncated = document
            .get("truncated")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            != 0;
        if let Value::Object(map) = document {
            map.insert("truncated".to_string(), Value::from(truncated));
        }
    }
    Ok(documents)
}

pub fn get_document(conn: &Connection, project_id: &str, doc_id: &str) -> ApiResult<Option<Value>> {
    let mut document = db::query_one(
        conn,
        "SELECT id AS doc_id, filename, format, size, module, tags, chunk_count, truncated, \
         created_at, sha256, stored_path FROM knowledge_docs WHERE project_id = ?1 AND id = ?2",
        rusqlite::params![project_id, doc_id],
    )?;
    if let Some(Value::Object(map)) = document.as_mut() {
        let truncated = map.get("truncated").and_then(Value::as_i64).unwrap_or(0) != 0;
        map.insert("truncated".to_string(), Value::from(truncated));
    }
    Ok(document)
}

const EXCERPT_CHARS: usize = 1_200;

/// What a document was split into: sequence, title, excerpt, real length.
pub fn list_document_chunks(
    conn: &Connection,
    project_id: &str,
    doc_id: &str,
    limit: i64,
    offset: i64,
) -> ApiResult<Value> {
    let limit = limit.clamp(1, 100);
    let offset = offset.max(0);
    let total: i64 = conn.query_row(
        "SELECT COUNT(*) FROM knowledge_records WHERE project_id = ?1 AND source_ref LIKE ?2",
        rusqlite::params![project_id, format!("doc:{doc_id}#%")],
        |row| row.get(0),
    )?;
    let mut rows = db::query_rows(
        conn,
        "SELECT title, content, source_ref, tags, created_at FROM knowledge_records \
         WHERE project_id = ?1 AND source_ref LIKE ?2 ORDER BY id ASC LIMIT ?3 OFFSET ?4",
        rusqlite::params![project_id, format!("doc:{doc_id}#%"), limit, offset],
    )?;

    let mut chunks = Vec::with_capacity(rows.len());
    for row in rows.iter_mut() {
        let content = row
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let length = super::text::char_len(&content);
        let excerpt = if length <= EXCERPT_CHARS {
            content
        } else {
            format!("{}…", super::text::slice_chars(&content, 0, EXCERPT_CHARS))
        };
        chunks.push(json!({
            "title": row.get("title").cloned().unwrap_or(Value::Null),
            "excerpt": excerpt,
            "chars": length,
            "source_ref": row.get("source_ref").cloned().unwrap_or(Value::Null),
            "tags": row.get("tags").cloned().unwrap_or(Value::Null),
            "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
        }));
    }
    Ok(json!({
        "chunks": chunks,
        "total": total,
        "limit": limit,
        "offset": offset,
    }))
}

/// Delete a document, its chunks and its contract entries; the caller removes
/// the stored file.
///
/// One transaction, because the three deletes are one fact. A document row
/// without its chunks leaves the knowledge base empty; chunks without the row
/// are unreachable orphans; entries without either keep quoting text nobody can
/// open, which is the ghost contract entry this unit exists to prevent. The
/// cascade is written here rather than as a trigger because
/// `kb_contract_entries` is created lazily by [`super::recipe::ensure`] — an old
/// project database may never have had it, and a trigger would have to exist in
/// every such database too.
pub fn delete_document(conn: &Connection, project_id: &str, doc_id: &str) -> ApiResult<i64> {
    let transaction = conn.unchecked_transaction()?;
    let deleted = transaction.execute(
        "DELETE FROM knowledge_records WHERE project_id = ?1 AND source_ref LIKE ?2",
        rusqlite::params![project_id, format!("doc:{doc_id}#%")],
    )?;
    if super::recipe::table_exists(&transaction, "kb_contract_entries")? {
        transaction.execute(
            "DELETE FROM kb_contract_entries WHERE project_id = ?1 AND source_doc_id = ?2",
            rusqlite::params![project_id, doc_id],
        )?;
    }
    transaction.execute(
        "DELETE FROM knowledge_docs WHERE project_id = ?1 AND id = ?2",
        rusqlite::params![project_id, doc_id],
    )?;
    transaction.commit()?;
    Ok(deleted as i64)
}

/// Metadata only: `None` means "leave this column alone", `Some("")` clears it.
pub fn update_document(
    conn: &Connection,
    project_id: &str,
    doc_id: &str,
    module: Option<&str>,
    tags: Option<&str>,
) -> ApiResult<Option<Value>> {
    let mut assigns: Vec<&str> = Vec::new();
    let mut values: Vec<String> = Vec::new();
    if let Some(module) = module {
        assigns.push("module = ?");
        values.push(module.to_string());
    }
    if let Some(tags) = tags {
        assigns.push("tags = ?");
        values.push(tags.to_string());
    }
    if assigns.is_empty() {
        return get_document(conn, project_id, doc_id);
    }
    values.push(project_id.to_string());
    values.push(doc_id.to_string());
    conn.execute(
        &format!(
            "UPDATE knowledge_docs SET {} WHERE project_id = ? AND id = ?",
            assigns.join(", ")
        ),
        rusqlite::params_from_iter(values.iter()),
    )?;
    get_document(conn, project_id, doc_id)
}

/// Documents and chunks per module. An empty module is reported as "未分组":
/// early imports had no module, and dropping them would make the totals wrong.
pub fn module_stats(conn: &Connection, project_id: &str) -> ApiResult<Value> {
    let rows = db::query_rows(
        conn,
        "SELECT COALESCE(NULLIF(module, ''), '未分组') AS module, COUNT(*) AS docs, \
         COALESCE(SUM(chunk_count), 0) AS chunks FROM knowledge_docs WHERE project_id = ?1 \
         GROUP BY 1 ORDER BY docs DESC, module ASC",
        [project_id],
    )?;
    let mut modules = Vec::with_capacity(rows.len());
    let mut docs_total = 0i64;
    let mut chunks_total = 0i64;
    for row in rows {
        let docs = row.get("docs").and_then(Value::as_i64).unwrap_or(0);
        let chunks = row.get("chunks").and_then(Value::as_i64).unwrap_or(0);
        docs_total += docs;
        chunks_total += chunks;
        modules.push(json!({
            "module": row.get("module").cloned().unwrap_or(Value::Null),
            "docs": docs,
            "chunks": chunks,
        }));
    }
    Ok(json!({
        "modules": modules,
        "total": { "docs": docs_total, "chunks": chunks_total },
    }))
}

/// Insert one knowledge record and maintain its segment/FTS shadow index.
/// Ported from the autotest workflow's `save_knowledge`: the workflow now calls
/// this through `knowledge.records.save` so a project database has one writer.
/// A no-op index on a database that never ran the knowledge migration is
/// preserved (`index_record` itself decides that).
pub fn save_knowledge(
    conn: &Connection,
    project_id: &str,
    record_type: &str,
    title: &str,
    content: &str,
    module: &str,
    tags: &[String],
    source_ref: &str,
) -> ApiResult<i64> {
    conn.execute(
        "INSERT INTO knowledge_records (project_id, module, record_type, title, content, tags, source_ref, created_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        rusqlite::params![
            project_id,
            module,
            record_type,
            title,
            content,
            tags.join(","),
            source_ref,
            now()
        ],
    )?;
    let record_id = conn.last_insert_rowid();
    super::search_index::index_record(conn, record_id, title, content)?;
    Ok(record_id)
}

/// Marks earlier records as replaced by `superseded_by`.
///
/// Only records of the same project are touched, so a caller cannot retire
/// another project's knowledge by guessing ids. Rows that are already
/// superseded are left alone, which makes the call idempotent. Returns how many
/// rows changed.
pub fn mark_superseded(
    conn: &Connection,
    project_id: &str,
    record_ids: &[i64],
    superseded_by: i64,
) -> ApiResult<usize> {
    let mut changed = 0;
    for id in record_ids {
        changed += conn.execute(
            "UPDATE knowledge_records SET status = 'superseded', superseded_by = ?1 \
             WHERE id = ?2 AND project_id = ?3 AND COALESCE(superseded_by, 0) = 0",
            rusqlite::params![superseded_by, id, project_id],
        )?;
    }
    Ok(changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
            .expect("project schema");
        ensure_knowledge_tables(&conn).expect("knowledge tables");
        conn
    }

    fn chunks() -> Vec<(String, String)> {
        vec![
            (
                "电池管理系统需求".to_string(),
                "电池管理系统需求".to_string(),
            ),
            ("1. 功能需求".to_string(), "- 采集单体电压".to_string()),
        ]
    }

    #[test]
    fn saving_then_listing_round_trips() {
        let conn = memory_db();
        save_document(
            &conn,
            NewDocument {
                project_id: "p1",
                filename: "BMS 需求.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "BMS",
                tags: &["需求".to_string()],
                truncated: false,
                chunks: &chunks(),
                doc_id: "doc-0000aaaa",
                sha256: "abc",
            },
        )
        .expect("save");

        let documents = list_documents(&conn, "p1").expect("list");
        assert_eq!(documents.len(), 1);
        assert_eq!(documents[0]["filename"], json!("BMS 需求.md"));
        assert_eq!(documents[0]["chunk_count"], json!(2));
        assert_eq!(documents[0]["truncated"], json!(false));
        assert_eq!(documents[0]["tags"], json!("需求"));

        let found = find_document_by_sha(&conn, "p1", "abc")
            .expect("lookup")
            .expect("row");
        assert_eq!(found.chunks, 2);
        assert!(find_document_by_sha(&conn, "p1", "").unwrap().is_none());

        let page = list_document_chunks(&conn, "p1", "doc-0000aaaa", 20, 0).expect("chunks");
        assert_eq!(page["total"], json!(2));
        assert_eq!(page["chunks"][1]["title"], json!("1. 功能需求"));
        assert_eq!(page["chunks"][1]["chars"], json!(8));
        assert_eq!(page["chunks"][1]["source_ref"], json!("doc:doc-0000aaaa#2"));

        let stats = module_stats(&conn, "p1").expect("stats");
        assert_eq!(stats["total"], json!({"docs": 1, "chunks": 2}));

        let updated = update_document(&conn, "p1", "doc-0000aaaa", Some(""), Some("标签"))
            .expect("update")
            .expect("row");
        assert_eq!(updated["module"], json!(""));
        assert_eq!(updated["tags"], json!("标签"));

        assert_eq!(
            delete_document(&conn, "p1", "doc-0000aaaa").expect("delete"),
            2
        );
        assert_eq!(list_documents(&conn, "p1").expect("list").len(), 0);
    }

    #[test]
    fn empty_module_is_grouped_as_ungrouped() {
        let conn = memory_db();
        save_document(
            &conn,
            NewDocument {
                project_id: "p1",
                filename: "a.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "",
                tags: &[],
                truncated: false,
                chunks: &chunks(),
                doc_id: "doc-0000bbbb",
                sha256: "",
            },
        )
        .expect("save");
        let stats = module_stats(&conn, "p1").expect("stats");
        assert_eq!(stats["modules"][0]["module"], json!("未分组"));
    }

    /// One document plus one contract entry quoting it: the pair a delete has to
    /// take down together.
    fn document_with_an_entry(conn: &Connection, doc_id: &str) {
        save_document(
            conn,
            NewDocument {
                project_id: "p1",
                filename: "需求.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "",
                tags: &[],
                truncated: false,
                chunks: &chunks(),
                doc_id,
                sha256: doc_id,
            },
        )
        .expect("save");
        super::super::recipe::ensure(conn).expect("recipe tables");
        conn.execute(
            "INSERT INTO kb_contract_entries (project_id, kind, name, source_doc_id, \
             char_start, char_end) VALUES ('p1', 'param', ?1, ?2, 0, 6)",
            rusqlite::params![format!("entry-of-{doc_id}"), doc_id],
        )
        .expect("insert entry");
    }

    fn entry_count(conn: &Connection, doc_id: &str) -> i64 {
        conn.query_row(
            "SELECT COUNT(*) FROM kb_contract_entries WHERE project_id = 'p1' \
             AND source_doc_id = ?1",
            [doc_id],
            |row| row.get(0),
        )
        .expect("count entries")
    }

    #[test]
    fn deleting_a_document_takes_its_contract_entries_with_it() {
        let conn = memory_db();
        document_with_an_entry(&conn, "doc-0000aaaa");
        document_with_an_entry(&conn, "doc-0000bbbb");
        assert_eq!(entry_count(&conn, "doc-0000aaaa"), 1);

        delete_document(&conn, "p1", "doc-0000aaaa").expect("delete");

        // Not one row of the deleted document survives...
        assert_eq!(entry_count(&conn, "doc-0000aaaa"), 0, "ghost entry left");
        assert!(get_document(&conn, "p1", "doc-0000aaaa")
            .expect("get")
            .is_none());
        let chunks_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_records WHERE source_ref LIKE 'doc:doc-0000aaaa#%'",
                [],
                |row| row.get(0),
            )
            .expect("count chunks");
        assert_eq!(chunks_left, 0);

        // ...and the neighbour is untouched: the cascade is scoped by doc id.
        assert_eq!(entry_count(&conn, "doc-0000bbbb"), 1);
        assert_eq!(list_documents(&conn, "p1").expect("list").len(), 1);
    }

    #[test]
    fn a_failed_entry_delete_rolls_the_whole_document_delete_back() {
        let conn = memory_db();
        document_with_an_entry(&conn, "doc-0000aaaa");
        // The only way to make the second statement of the transaction fail after
        // the first has run: a trigger that refuses the entry delete.
        conn.execute_batch(
            "CREATE TRIGGER refuse_entry_delete BEFORE DELETE ON kb_contract_entries \
             BEGIN SELECT RAISE(ABORT, 'refused by test'); END;",
        )
        .expect("trigger");

        assert!(
            delete_document(&conn, "p1", "doc-0000aaaa").is_err(),
            "the delete must report the failure, not swallow it"
        );

        // Half-deleted is the state this test exists to forbid: chunks already
        // gone while the document row and its entry stay.
        assert_eq!(list_documents(&conn, "p1").expect("list").len(), 1);
        assert_eq!(entry_count(&conn, "doc-0000aaaa"), 1);
        let chunks_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_records WHERE source_ref LIKE 'doc:doc-0000aaaa#%'",
                [],
                |row| row.get(0),
            )
            .expect("count chunks");
        assert_eq!(chunks_left, 2, "the chunk delete rolled back with the rest");
    }

    #[test]
    fn a_failed_chunk_insert_leaves_no_partial_document() {
        // The document row and every chunk commit together or not at all: the
        // comment on `save_document` says one transaction, and without it the row
        // would claim a `chunk_count` the table cannot produce.
        let conn = memory_db();
        conn.execute_batch(
            "CREATE TRIGGER refuse_second_chunk BEFORE INSERT ON knowledge_records \
             WHEN NEW.title = '会失败' BEGIN SELECT RAISE(ABORT, 'refused by test'); END;",
        )
        .expect("trigger");

        let bad_chunks = vec![
            ("第一块".to_string(), "内容".to_string()),
            ("会失败".to_string(), "内容".to_string()),
        ];
        let result = save_document(
            &conn,
            NewDocument {
                project_id: "p1",
                filename: "半写.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "",
                tags: &[],
                truncated: false,
                chunks: &bad_chunks,
                doc_id: "doc-0000dddd",
                sha256: "dddd",
            },
        );
        assert!(result.is_err(), "the failure must be reported");

        let docs: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_docs WHERE id = 'doc-0000dddd'",
                [],
                |row| row.get(0),
            )
            .expect("count docs");
        assert_eq!(docs, 0, "the document row rolled back with its chunks");
        let chunks_left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM knowledge_records WHERE source_ref LIKE 'doc:doc-0000dddd#%'",
                [],
                |row| row.get(0),
            )
            .expect("count chunks");
        assert_eq!(chunks_left, 0, "no chunk survives a failed document save");
    }

    #[test]
    fn deleting_a_document_of_a_project_without_a_recipe_book_still_works() {
        // A project database created before unit 2 has no `kb_contract_entries`;
        // the cascade must not turn a plain delete into a "no such table" error.
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
            .expect("project schema");
        ensure_knowledge_tables(&conn).expect("knowledge tables");
        save_document(
            &conn,
            NewDocument {
                project_id: "p1",
                filename: "旧.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "",
                tags: &[],
                truncated: false,
                chunks: &chunks(),
                doc_id: "doc-0000cccc",
                sha256: "cccc",
            },
        )
        .expect("save");

        assert_eq!(
            delete_document(&conn, "p1", "doc-0000cccc").expect("delete"),
            2
        );
        assert_eq!(list_documents(&conn, "p1").expect("list").len(), 0);
    }

    #[test]
    fn a_database_without_the_sha256_column_still_migrates() {
        // The `knowledge_docs` table as an older build declared it: no `sha256`.
        // Every index over that column must be created only after the `ALTER`, or
        // the whole migration fails on the user's existing projects.
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
            .expect("project schema");
        conn.execute_batch(
            "CREATE TABLE knowledge_docs (
                id TEXT PRIMARY KEY, project_id TEXT NOT NULL, filename TEXT NOT NULL,
                stored_path TEXT NOT NULL, format TEXT DEFAULT '', size INTEGER DEFAULT 0,
                module TEXT DEFAULT '', tags TEXT DEFAULT '', chunk_count INTEGER DEFAULT 0,
                truncated INTEGER DEFAULT 0, created_at TEXT
            );
            INSERT INTO knowledge_docs (id, project_id, filename, stored_path)
            VALUES ('doc-old', 'p1', 'old.md', '');",
        )
        .expect("legacy docs table");

        ensure_knowledge_tables(&conn).expect("legacy database migrates");

        let columns = db::table_columns(&conn, "knowledge_docs").expect("columns");
        assert!(columns.iter().any(|name| name == "sha256"));
        // The digest is backfilled to the empty string for a row whose file is gone,
        // and the repair scan's index is in place.
        let digest: String = conn
            .query_row(
                "SELECT COALESCE(sha256, '<null>') FROM knowledge_docs WHERE id = 'doc-old'",
                [],
                |row| row.get(0),
            )
            .expect("digest");
        assert_eq!(digest, "");
        let unhashed_index: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' \
                 AND name='idx_knowledge_docs_unhashed'",
                [],
                |row| row.get(0),
            )
            .expect("index");
        assert_eq!(unhashed_index, 1);

        // A second open is a no-op: it must stay green on the repaired database.
        ensure_knowledge_tables(&conn).expect("second open");
    }

    #[test]
    fn a_repaired_database_answers_the_repair_scans_from_indexes() {
        let conn = memory_db();
        save_document(
            &conn,
            NewDocument {
                project_id: "p1",
                filename: "a.md",
                stored_path: "",
                file_format: "text",
                size: 0,
                module: "",
                tags: &[],
                truncated: false,
                chunks: &chunks(),
                doc_id: "doc-0000eeee",
                sha256: "eeee",
            },
        )
        .expect("save");

        // Nothing left to repair: both probes must be index lookups, not scans.
        for sql in [
            "EXPLAIN QUERY PLAN SELECT id, stored_path FROM knowledge_docs \
             WHERE sha256 = '' LIMIT 200",
            "EXPLAIN QUERY PLAN SELECT id, COALESCE(title, ''), COALESCE(content, '') \
             FROM knowledge_records WHERE COALESCE(content_seg, '') = '' \
               AND (COALESCE(content, '') <> '' OR COALESCE(title, '') <> '') LIMIT 500",
        ] {
            let mut statement = conn.prepare(sql).expect("plan");
            let plans: Vec<String> = statement
                .query_map([], |row| row.get::<_, String>(3))
                .expect("plans")
                .collect::<Result<Vec<_>, _>>()
                .expect("collect");
            let joined = plans.join(" | ");
            assert!(
                joined.contains("USING INDEX") || joined.contains("USING COVERING INDEX"),
                "repair scan must be indexed, got: {joined}"
            );
        }
    }
}
