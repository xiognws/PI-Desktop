//! The segmented full-text index and the domain vocabulary.
//!
//! SQLite's `unicode61` tokenizer cannot answer a two-character Chinese query:
//! it indexes `过压保护` as one token, and `trigram` needs three characters. The
//! index therefore gains three additive pieces, none of which the Python build
//! ever had to know about:
//!
//! * `knowledge_records.title_seg` / `content_seg` — shadow columns holding the
//!   bigram form of the text ([`super::segment::segment`]).
//! * `knowledge_fts_seg` — an FTS5 index over those columns, kept in sync by the
//!   same three triggers the original index uses. Rows written before the
//!   columns existed are backfilled, so no database has to be re-created.
//! * `knowledge_terms` / `knowledge_synonyms` — the vocabulary a query is
//!   normalised against: exact identifiers harvested at import time, and the
//!   synonym pairs the query expands through.
//!
//! Everything here is optional at run time. A database without FTS5, or one
//! whose search runs before any import ever happened, answers `None` and the
//! caller keeps its `LIKE` fallback.

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::knowledge::error::ApiResult;
use crate::knowledge::host_adapter as db;

use super::segment::{self, QueryPlan};

/// Exact identifiers seen in imported documents. `kind` is `did`, `service`,
/// `message`, `param` or `model`; `canonical` is the form a query is expanded to.
pub const TERMS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS knowledge_terms (
    term TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'param',
    canonical TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_terms ON knowledge_terms (term, kind, canonical);
";

/// Synonym pairs. Lookup is bidirectionally aware: a row `(过压, 过电压)` makes a
/// query for either side recall both.
pub const SYNONYMS_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS knowledge_synonyms (
    term TEXT NOT NULL,
    canonical TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_synonyms ON knowledge_synonyms (term, canonical);
";

/// Seeded once, when the table is empty. `AE`, `报文`/`帧` and `ECU`/`控制器` are
/// the pairs the AutoTest corpus actually uses.
const DEFAULT_SYNONYMS: [(&str, &str); 7] = [
    ("标定", "校准"),
    ("报文", "帧"),
    ("过压", "过电压"),
    ("欠压", "欠电压"),
    ("ECU", "控制器"),
    ("DTC", "故障码"),
    ("CAN", "总线"),
];

/// Columns added to `knowledge_records` after the table shipped.
const SEG_COLUMNS: [(&str, &str); 2] = [
    (
        "title_seg",
        "ALTER TABLE knowledge_records ADD COLUMN title_seg TEXT DEFAULT ''",
    ),
    (
        "content_seg",
        "ALTER TABLE knowledge_records ADD COLUMN content_seg TEXT DEFAULT ''",
    ),
];

/// The shadow index. `unicode61` is the point: the seg columns already carry the
/// bigrams as space-separated tokens, and this tokenizer keeps `0x22` whole.
const SEG_FTS: &str = "CREATE VIRTUAL TABLE knowledge_fts_seg USING fts5(\
     title_seg, content_seg, content='knowledge_records', content_rowid='id', \
     tokenize='unicode61')";

const SEG_TRIGGERS: &str = "
CREATE TRIGGER IF NOT EXISTS knowledge_fts_seg_ai AFTER INSERT ON knowledge_records BEGIN
    INSERT INTO knowledge_fts_seg(rowid, title_seg, content_seg)
        VALUES (new.id, new.title_seg, new.content_seg);
END;
CREATE TRIGGER IF NOT EXISTS knowledge_fts_seg_ad AFTER DELETE ON knowledge_records BEGIN
    INSERT INTO knowledge_fts_seg(knowledge_fts_seg, rowid, title_seg, content_seg)
        VALUES ('delete', old.id, old.title_seg, old.content_seg);
END;
CREATE TRIGGER IF NOT EXISTS knowledge_fts_seg_au AFTER UPDATE ON knowledge_records BEGIN
    INSERT INTO knowledge_fts_seg(knowledge_fts_seg, rowid, title_seg, content_seg)
        VALUES ('delete', old.id, old.title_seg, old.content_seg);
    INSERT INTO knowledge_fts_seg(rowid, title_seg, content_seg)
        VALUES (new.id, new.title_seg, new.content_seg);
END;
";

/// Rows repaired per call. A knowledge import is already one transaction per
/// chunk; the repair runs on the next open, not in the middle of a request.
const BACKFILL_LIMIT: i64 = 500;

/// The vocabulary row the import path learns for every chunk.
const TERMS_INSERT: &str =
    "INSERT OR IGNORE INTO knowledge_terms (term, kind, canonical) VALUES (?1, ?2, ?3)";

/// Matches [`backfill`]'s predicate exactly, so a database with nothing to repair
/// answers that scan from an empty index instead of walking every chunk on every
/// open. Created after the shadow columns exist — an index over a column an old
/// database lacks would fail.
const UNSEGMENTED_INDEX: &str = "CREATE INDEX IF NOT EXISTS idx_knowledge_records_unsegmented \
     ON knowledge_records (content_seg) WHERE COALESCE(content_seg, '') = ''";

fn table_exists(conn: &Connection, name: &str) -> ApiResult<bool> {
    let found: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?1",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn has_seg_columns(columns: &[String]) -> bool {
    SEG_COLUMNS
        .iter()
        .all(|(name, _)| columns.iter().any(|column| column == name))
}

/// Create the shadow index, add the columns to an old table, and repair the rows
/// written before it existed. `false` means this database cannot answer
/// segmented queries at all (no `knowledge_records`, or a SQLite without FTS5).
///
/// The DDL runs only when something is actually missing: a search on a database
/// that is already migrated must not take a write lock, because another
/// connection (an import in progress) may hold one.
pub fn ensure(conn: &Connection) -> ApiResult<bool> {
    if !table_exists(conn, "knowledge_records")? {
        return Ok(false);
    }
    if !table_exists(conn, "knowledge_terms")? {
        conn.execute_batch(TERMS_SCHEMA)?;
    }
    if !table_exists(conn, "knowledge_synonyms")? {
        conn.execute_batch(SYNONYMS_SCHEMA)?;
    }
    seed_synonyms(conn)?;

    let mut added = false;
    let columns = db::table_columns(conn, "knowledge_records")?;
    for (name, ddl) in SEG_COLUMNS {
        if !columns.iter().any(|column| column == name) {
            conn.execute(ddl, [])?;
            added = true;
        }
    }

    let created = if table_exists(conn, "knowledge_fts_seg")? {
        false
    } else {
        create_seg_fts(conn)?
    };
    if added || created {
        rebuild(conn)?;
    }
    // Both on a database this build created and on one an older build migrated,
    // the repair scan below is answered by this index: once every row has been
    // segmented, it is an empty-index probe instead of a pass over all chunks on
    // every open. `IF NOT EXISTS` on an index that is already there is a no-op
    // that takes no write lock, which is what makes it safe to re-run per open.
    conn.execute_batch(UNSEGMENTED_INDEX)?;
    backfill(conn, BACKFILL_LIMIT)?;
    table_exists(conn, "knowledge_fts_seg")
}

/// A SQLite compiled without FTS5 answers "no such module"; the table is dropped
/// again so the next open retries instead of believing it has an index.
fn create_seg_fts(conn: &Connection) -> ApiResult<bool> {
    if conn.execute_batch(SEG_FTS).is_err() {
        let _ = conn.execute_batch("DROP TABLE IF EXISTS knowledge_fts_seg");
        return Ok(false);
    }
    conn.execute_batch(SEG_TRIGGERS)?;
    Ok(true)
}

/// `rebuild` re-reads every row of the content table, which is how rows written
/// before the triggers existed enter the index.
fn rebuild(conn: &Connection) -> ApiResult<()> {
    if table_exists(conn, "knowledge_fts_seg")? {
        conn.execute_batch("INSERT INTO knowledge_fts_seg(knowledge_fts_seg) VALUES('rebuild')")?;
    }
    Ok(())
}

fn seed_synonyms(conn: &Connection) -> ApiResult<()> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM knowledge_synonyms", [], |row| {
        row.get(0)
    })?;
    if count > 0 {
        return Ok(());
    }
    let mut statement =
        conn.prepare("INSERT OR IGNORE INTO knowledge_synonyms (term, canonical) VALUES (?1, ?2)")?;
    for (term, canonical) in DEFAULT_SYNONYMS {
        statement.execute([term, canonical])?;
    }
    Ok(())
}

/// Fill `title_seg`/`content_seg` for rows written before the columns existed.
/// The update fires the sync trigger, so the FTS row follows without a rebuild.
pub fn backfill(conn: &Connection, limit: i64) -> ApiResult<i64> {
    let columns = db::table_columns(conn, "knowledge_records")?;
    if !has_seg_columns(&columns) {
        return Ok(0);
    }
    let rows = conn
        .prepare(
            "SELECT id, COALESCE(title, ''), COALESCE(content, '') FROM knowledge_records \
             WHERE COALESCE(content_seg, '') = '' \
               AND (COALESCE(content, '') <> '' OR COALESCE(title, '') <> '') \
             LIMIT ?1",
        )?
        .query_map([limit], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    let mut filled = 0;
    for (id, title, content) in rows {
        conn.execute(
            "UPDATE knowledge_records SET title_seg = ?1, content_seg = ?2 WHERE id = ?3",
            rusqlite::params![segment::segment(&title), segment::segment(&content), id],
        )?;
        filled += 1;
    }
    Ok(filled)
}

/// Index one row after it was inserted, and harvest its identifiers.
///
/// The insert paths keep their original column list on purpose: `knowledge_records`
/// is shared with a Python build that knows nothing about the shadow columns, and
/// a database that never ran [`ensure`] has neither. In that case this is a no-op
/// and the next [`ensure`] backfills the row instead.
pub fn index_record(
    conn: &Connection,
    record_id: i64,
    title: &str,
    content: &str,
) -> ApiResult<()> {
    match RowWriter::open(conn)? {
        Some(mut writer) => writer.index(record_id, title, content),
        None => Ok(()),
    }
}

/// The statements one caller reuses across many rows. A document is one row per
/// chunk, and probing the table shape plus preparing the vocabulary insert once
/// per chunk costs more than writing the row itself.
pub(crate) struct RowWriter<'conn> {
    conn: &'conn Connection,
    terms: rusqlite::Statement<'conn>,
}

impl<'conn> RowWriter<'conn> {
    /// `None` when this database has no shadow columns: the caller writes its rows
    /// the way it always did and the next [`ensure`] backfills them.
    pub(crate) fn open(conn: &'conn Connection) -> ApiResult<Option<Self>> {
        let columns = db::table_columns(conn, "knowledge_records")?;
        if !has_seg_columns(&columns) {
            return Ok(None);
        }
        if !table_exists(conn, "knowledge_terms")? {
            conn.execute_batch(TERMS_SCHEMA)?;
        }
        let terms = conn.prepare(TERMS_INSERT)?;
        Ok(Some(Self { conn, terms }))
    }

    pub(crate) fn index(&mut self, record_id: i64, title: &str, content: &str) -> ApiResult<()> {
        self.conn.execute(
            "UPDATE knowledge_records SET title_seg = ?1, content_seg = ?2 WHERE id = ?3",
            rusqlite::params![
                segment::segment(title),
                segment::segment(content),
                record_id
            ],
        )?;
        learn_terms(&mut self.terms, title, content)
    }
}

fn learn_terms(
    statement: &mut rusqlite::Statement<'_>,
    title: &str,
    content: &str,
) -> ApiResult<()> {
    for text in [title, content] {
        for term in segment::extract_terms(text) {
            statement.execute(rusqlite::params![term.term, term.kind, term.canonical])?;
        }
    }
    Ok(())
}

/// Query-time vocabulary: the synonym pairs and identifier aliases that mean the
/// same thing as `text`. Both directions are returned, and the caller de-dupes,
/// so one canonical form never counts twice in the ranking.
fn vocabulary(conn: &Connection, text: &str) -> ApiResult<Vec<String>> {
    let mut out = Vec::new();
    let mut synonyms = conn.prepare(
        "SELECT term, canonical FROM knowledge_synonyms \
         WHERE term = ?1 COLLATE NOCASE OR canonical = ?1 COLLATE NOCASE",
    )?;
    let rows = synonyms.query_map([text], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (term, canonical) = row?;
        out.push(term);
        out.push(canonical);
    }
    let mut terms = conn.prepare(
        "SELECT DISTINCT canonical FROM knowledge_terms \
         WHERE term = ?1 COLLATE NOCASE OR canonical = ?1 COLLATE NOCASE",
    )?;
    let rows = terms.query_map([text], |row| row.get::<_, String>(0))?;
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

/// `("过压" OR ("过电" AND "电压")) AND "0x22"` for the query `过压 0x22`.
fn build_match(conn: &Connection, plan: &QueryPlan) -> ApiResult<Option<String>> {
    let mut groups = Vec::new();
    for text in plan.texts() {
        let mut alternatives = vec![text.to_string()];
        for extra in vocabulary(conn, text)? {
            let extra = extra.trim().to_string();
            if extra.is_empty() {
                continue;
            }
            if !alternatives
                .iter()
                .any(|known| known.eq_ignore_ascii_case(&extra))
            {
                alternatives.push(extra);
            }
        }
        if let Some(group) = segment::any_of(&alternatives) {
            groups.push(group);
        }
    }
    Ok(segment::all_of(&groups))
}

/// Indexed search for a query the legacy trigram index cannot express.
///
/// `Ok(None)` means "not this index" — a pure-Latin query (which the trigram
/// index already owns), a lone Han character, or a database without FTS5. The
/// caller answers it the way it always did.
pub fn search(
    conn: &Connection,
    project_id: &str,
    query: &str,
    module: &str,
    tags: &str,
    limit: i64,
) -> ApiResult<Option<Vec<Value>>> {
    let plan = segment::plan_query(query);
    if plan.parts.is_empty() || !plan.wants_segmented_index() {
        return Ok(None);
    }
    if !ensure(conn)? {
        return Ok(None);
    }
    let Some(matcher) = build_match(conn, &plan)? else {
        return Ok(None);
    };
    run(
        conn,
        project_id,
        &matcher,
        module,
        tags,
        plan.texts(),
        limit,
    )
}

fn run(
    conn: &Connection,
    project_id: &str,
    matcher: &str,
    module: &str,
    tags: &str,
    terms: Vec<&str>,
    limit: i64,
) -> ApiResult<Option<Vec<Value>>> {
    let mut where_clause = vec![
        "r.project_id = ?".to_string(),
        "knowledge_fts_seg MATCH ?".to_string(),
        "COALESCE(r.superseded_by, 0) = 0".to_string(),
    ];
    let mut values: Vec<rusqlite::types::Value> =
        vec![project_id.to_string().into(), matcher.to_string().into()];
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
        "SELECT r.id, r.module, r.record_type, r.title, r.content, \
         r.tags, r.source_ref, r.created_at, bm25(knowledge_fts_seg) AS score \
         FROM knowledge_fts_seg JOIN knowledge_records r ON r.id = knowledge_fts_seg.rowid \
         WHERE {} ORDER BY score ASC, r.created_at DESC LIMIT ?",
        where_clause.join(" AND ")
    );

    let mut statement = match conn.prepare(&sql) {
        Ok(statement) => statement,
        // A database without FTS5 (or one whose table vanished under us) answers
        // "no such module"/"no such table": degrade instead of failing the route.
        Err(error) => {
            tracing::debug!(%error, "segmented knowledge index unavailable");
            return Ok(None);
        }
    };
    let rows = match statement.query_map(rusqlite::params_from_iter(values), |row| {
        Ok(json!({
            "id": row.get::<_, i64>(0)?,
            "module": row.get::<_, Option<String>>(1)?,
            "record_type": row.get::<_, Option<String>>(2)?,
            "title": row.get::<_, Option<String>>(3)?,
            "excerpt": super::text::excerpt_around(
                &row.get::<_, Option<String>>(4)?.unwrap_or_default(),
                &terms,
                super::text::SEARCH_EXCERPT_CHARS,
            ),
            "tags": row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            "source_ref": row.get::<_, Option<String>>(6)?,
            "created_at": row.get::<_, Option<String>>(7)?,
            "score": round4(row.get::<_, Option<f64>>(8)?.unwrap_or(0.0)),
        }))
    }) {
        Ok(rows) => rows,
        Err(error) => {
            tracing::debug!(%error, "segmented knowledge query failed");
            return Ok(None);
        }
    };
    let mut out = Vec::new();
    for row in rows {
        match row {
            Ok(value) => out.push(value),
            Err(error) => {
                tracing::debug!(%error, "segmented knowledge row failed");
                return Ok(None);
            }
        }
    }
    Ok(Some(out))
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::store;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
            .expect("project schema");
        store::ensure_knowledge_tables(&conn).expect("knowledge tables");
        conn
    }

    /// A row inserted the way every writer inserts it: the original column list,
    /// no shadow columns. `ensure` has to fill them in.
    fn insert_record(conn: &Connection, title: &str, content: &str) -> i64 {
        conn.execute(
            "INSERT INTO knowledge_records (project_id, module, record_type, title, content, \
             tags, source_ref, created_at) VALUES ('p1', '', 'doc-chunk', ?1, ?2, '', ?3, \
             '2026-11-30T00:00:00')",
            rusqlite::params![title, content, format!("doc:doc-1#{title}")],
        )
        .expect("insert record");
        conn.last_insert_rowid()
    }

    fn titles(conn: &Connection, query: &str) -> Vec<String> {
        let records = search(conn, "p1", query, "", "", 20)
            .expect("search")
            .expect("segmented index should express this query");
        records
            .iter()
            .map(|record| record["title"].as_str().unwrap_or_default().to_string())
            .collect()
    }

    #[test]
    fn two_char_han_query_matches_inside_a_four_char_term() {
        let conn = memory_db();
        insert_record(&conn, "过压保护", "母线电压超过 30V 时进入过压保护状态");
        insert_record(&conn, "欠压保护", "电压低于 18V 时进入欠压保护状态");

        // The whole point: `过压` is a bigram of `过压保护`, so it matches.
        assert_eq!(titles(&conn, "过压"), vec!["过压保护".to_string()]);
        // …without dragging in the neighbour that only shares one character.
        assert_eq!(titles(&conn, "欠压"), vec!["欠压保护".to_string()]);
    }

    #[test]
    fn long_han_query_requires_every_bigram() {
        let conn = memory_db();
        insert_record(&conn, "过压保护", "母线电压超过 30V 时进入过压保护状态");
        insert_record(&conn, "过压", "只提到过压两个字");

        assert_eq!(titles(&conn, "过压保护"), vec!["过压保护".to_string()]);
        // All three bigrams are required, so the shorter record drops out.
        assert!(!titles(&conn, "过压保护").contains(&"过压".to_string()));
    }

    #[test]
    fn exact_identifier_hit_is_unique() {
        let conn = memory_db();
        insert_record(&conn, "DID 0x22", "读取 0x22 故障码数量");
        insert_record(&conn, "DID 0x2210", "读取 0x2210 扩展数据");

        let hit = titles(&conn, "0x22");
        assert_eq!(hit, vec!["DID 0x22".to_string()]);
        // A LIKE search would have matched `0x2210` as well; the token index does not.
        assert!(!hit.contains(&"DID 0x2210".to_string()));
    }

    #[test]
    fn synonyms_expand_in_both_directions() {
        let conn = memory_db();
        insert_record(&conn, "过电压", "母线过电压时切断输出");
        insert_record(&conn, "过压", "母线过压时切断输出");

        let forward = titles(&conn, "过压");
        assert!(forward.contains(&"过电压".to_string()));
        assert!(forward.contains(&"过压".to_string()));

        let backward = titles(&conn, "过电压");
        assert!(backward.contains(&"过压".to_string()));
        assert!(backward.contains(&"过电压".to_string()));

        // A latin synonym works the same way: 控制器 expands to ECU.
        insert_record(&conn, "唤醒", "ECU 收到唤醒帧后上电");
        assert!(titles(&conn, "控制器").contains(&"唤醒".to_string()));
    }

    #[test]
    fn legacy_rows_are_backfilled() {
        // A database as an older build left it: no shadow columns, one row.
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
            .expect("project schema");
        conn.execute_batch(store::RECORDS_SCHEMA)
            .expect("legacy records table");
        conn.execute(
            "INSERT INTO knowledge_records (project_id, module, record_type, title, content, \
             tags, source_ref, created_at) VALUES ('p1', '', 'doc-chunk', '过压保护', \
             '母线过压保护测试', '', 'doc:doc-1#1', '2026-11-30T00:00:00')",
            [],
        )
        .expect("legacy row");

        store::ensure_knowledge_tables(&conn).expect("migration");

        let (title_seg, content_seg): (String, String) = conn
            .query_row(
                "SELECT title_seg, content_seg FROM knowledge_records WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("seg columns");
        assert_eq!(title_seg, "过压 压保 保护");
        assert_eq!(content_seg, "母线 线过 过压 压保 保护 护测 测试");
        // …and the backfilled row is searchable without a rebuild.
        assert_eq!(titles(&conn, "过压"), vec!["过压保护".to_string()]);
    }

    #[test]
    fn latin_text_is_not_shredded_into_bigrams() {
        let conn = memory_db();
        insert_record(&conn, "过压保护", "母线过压保护动作");
        insert_record(
            &conn,
            "log",
            "2026-11-30 12:00:01 ERROR [CAN] frame 0x18FEF100 timeout",
        );

        // A Han query never picks up a Latin log line.
        assert_eq!(titles(&conn, "过压"), vec!["过压保护".to_string()]);
        // A log line is matched only by its own tokens, whole.
        assert_eq!(titles(&conn, "0x18FEF100"), vec!["log".to_string()]);
        assert!(segment::tokens("0x18FEF100") == vec!["0x18FEF100".to_string()]);

        // A pure-Latin query is left to the trigram index, which already answered it.
        assert!(search(&conn, "p1", "OVP", "", "", 20)
            .expect("search")
            .is_none());
    }

    #[test]
    fn a_hit_past_the_head_still_shows_in_the_excerpt() {
        let conn = memory_db();
        let padding = "前置说明。".repeat(200); // 1000 chars before the hit
        insert_record(
            &conn,
            "长条目",
            &format!("{padding}DID 0x2210 读取扩展数据"),
        );

        let records = search(&conn, "p1", "0x2210", "", "", 20)
            .expect("search")
            .expect("indexed");
        let excerpt = records[0]["excerpt"].as_str().unwrap_or_default();
        assert!(excerpt.contains("0x2210"), "hit must be visible: {excerpt}");
        assert!(excerpt.chars().count() <= 402, "excerpt stays bounded");
    }

    #[test]
    fn index_record_harvests_identifiers() {
        let conn = memory_db();
        let id = insert_record(
            &conn,
            "DID 0x22",
            "读取 0x22 数据；服务 0x2E 写入；型号 DH1798",
        );
        index_record(
            &conn,
            id,
            "DID 0x22",
            "读取 0x22 数据；服务 0x2E 写入；型号 DH1798",
        )
        .expect("index row");

        let kinds: Vec<String> = conn
            .prepare("SELECT kind FROM knowledge_terms ORDER BY kind")
            .expect("query")
            .query_map([], |row| row.get::<_, String>(0))
            .expect("rows")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect");
        assert!(kinds.contains(&"did".to_string()));
        assert!(kinds.contains(&"service".to_string()));
        assert!(kinds.contains(&"model".to_string()));
        // `$22` and `0x22` resolve to one canonical key.
        assert_eq!(segment::extract_terms("DID 34")[0].canonical, "0x22");
    }
}
