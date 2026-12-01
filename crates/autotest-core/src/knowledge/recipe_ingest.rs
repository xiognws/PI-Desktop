//! Feeding the recipe book: a document becomes contract entries, a passing run
//! becomes an exemplar.
//!
//! Neither direction calls a model or the network. The only judgement in this
//! module is the `task_tag` catalogue, and that is a fixed table so the same
//! script always lands in the same bucket.
//!
//! Unit 3 of the design (§5) is the first caller; until it lands the tests are
//! the only ones, so `dead_code` is off for the module.
#![allow(dead_code)]

use rusqlite::Connection;

use crate::db;
use crate::error::ApiResult;

use super::recipe::{insert_entry, insert_exemplar};
use super::recipe_extract::{self, DocChunk};
use super::text::char_len;

/// `task_tag` catalogue. First rule whose keyword appears in the script's title
/// or body wins; `other` catches the rest. Keywords are matched case-insensitively
/// against `title\nscript`, so they are deliberately specific: `read` alone would
/// fire on `thread`, while `读取`/`read_did` do not.
///
/// The order is the design's: the narrower shapes (`fault-injection`,
/// `calibration-write`) are checked before the two broad ones, so a calibration
/// script that writes over CAN is not filed as a periodic CAN case.
pub const TASK_TAG_RULES: &[(&str, &[&str])] = &[
    (
        "fault-injection",
        &[
            "故障注入",
            "注入故障",
            "inject_fault",
            "fault_injection",
            "fault-inject",
        ],
    ),
    (
        "calibration-write",
        &[
            "标定",
            "校准",
            "刷写",
            "写入",
            "下载",
            "calibrat",
            "download",
            "write_did",
            "0x2e",
        ],
    ),
    (
        "can-periodic",
        &[
            "周期",
            "循环发送",
            "周期发送",
            "cyclic",
            "periodic",
            "0x18",
            "can_periodic",
        ],
    ),
    (
        "diag-read",
        &[
            "诊断",
            "读取",
            "读数据",
            "read_did",
            "read_data",
            "0x22",
            "0xf190",
            "vin",
        ],
    ),
];

/// The tag a script nobody could classify gets.
pub const DEFAULT_TASK_TAG: &str = "other";

/// Every tag this build can produce, in catalogue order plus the fallback.
pub fn task_tags() -> Vec<&'static str> {
    let mut tags: Vec<&'static str> = TASK_TAG_RULES.iter().map(|(tag, _)| *tag).collect();
    tags.push(DEFAULT_TASK_TAG);
    tags
}

/// Classify a script (title and body together) into a tag.
pub fn classify_task_tag(text: &str) -> &'static str {
    let haystack = text.to_lowercase();
    for (tag, keywords) in TASK_TAG_RULES {
        if keywords.iter().any(|keyword| haystack.contains(keyword)) {
            return tag;
        }
    }
    DEFAULT_TASK_TAG
}

/// What one document rebuild did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebuildReport {
    pub document_id: String,
    pub deleted: usize,
    pub inserted: usize,
}

/// Rebuild exactly one document's contract entries.
///
/// `source_doc_id` is indexed, so the delete is scoped: a re-import of one
/// document cannot disturb another document's entries. Correctness first — the
/// whole document is re-extracted rather than diffed, because a diff that is
/// wrong leaves a stale entry behind, and a stale entry is a contract the code no
/// longer honours.
///
/// Chunk offsets are reconstructed from the chunk sequence (chunks joined by
/// `\n\n`), which is the text the extractor is given. Real offsets from the
/// importer can be passed to [`recipe_extract::extract_document`] directly.
pub fn rebuild_document(
    conn: &Connection,
    project_id: &str,
    document_id: &str,
) -> ApiResult<RebuildReport> {
    let chunks = load_chunks(conn, project_id, document_id)?;
    let drafts = recipe_extract::extract_document(&chunks);
    let transaction = conn.unchecked_transaction()?;
    let deleted = transaction.execute(
        "DELETE FROM kb_contract_entries WHERE project_id = ?1 AND source_doc_id = ?2",
        rusqlite::params![project_id, document_id],
    )?;
    let mut inserted = 0usize;
    for draft in &drafts {
        if insert_entry(&transaction, project_id, document_id, draft)?.is_some() {
            inserted += 1;
        }
    }
    transaction.commit()?;
    Ok(RebuildReport {
        document_id: document_id.to_string(),
        deleted,
        inserted,
    })
}

/// A document's chunks in import order, each with the code-point offset of its
/// content inside the reconstructed document text.
fn load_chunks(conn: &Connection, project_id: &str, document_id: &str) -> ApiResult<Vec<DocChunk>> {
    let mut statement = conn.prepare(
        "SELECT COALESCE(content, '') FROM knowledge_records \
         WHERE project_id = ?1 AND source_ref LIKE ?2 ORDER BY id ASC",
    )?;
    let rows = statement.query_map(
        rusqlite::params![project_id, format!("doc:{document_id}#%")],
        |row| row.get::<_, String>(0),
    )?;
    let mut chunks = Vec::new();
    let mut offset = 0usize;
    for row in rows {
        let content = row?;
        let start = offset;
        offset += char_len(&content) + 2;
        chunks.push(DocChunk {
            content,
            char_start: start,
        });
    }
    Ok(chunks)
}

/// A script whose most recent recorded run passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PassingScript {
    pub script_id: String,
    pub title: String,
    pub script: String,
    pub verified_at: String,
}

/// What one harvest pass did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HarvestReport {
    pub harvested: usize,
    pub pruned: usize,
}

/// Scripts with a passing run, newest pass first.
///
/// `execution_cases.result` is the pre-existing verdict column (`通过` for a pass,
/// see `exec::finish_run`), and `executions.finished_at` is when that verdict was
/// produced — so `verified_at` is a real timestamp, not the import time.
fn passing_scripts(conn: &Connection, project_id: &str) -> ApiResult<Vec<PassingScript>> {
    let has_project = db::table_columns(conn, "scripts")?
        .iter()
        .any(|column| column == "project_id");
    let mut sql = String::from(
        "SELECT s.id, s.name, COALESCE(s.content, ''), \
         MAX(COALESCE(e.finished_at, e.started_at, '')) AS passed_at \
         FROM scripts s \
         JOIN execution_cases ec ON (ec.case_id = s.case_id OR ec.case_id = s.id) \
         JOIN executions e ON e.id = ec.execution_id \
         WHERE ec.result = '通过' AND COALESCE(s.content, '') <> ''",
    );
    if has_project {
        sql.push_str(" AND s.project_id = ?1");
    }
    sql.push_str(" GROUP BY s.id, s.name, s.content ORDER BY passed_at DESC, s.name ASC");

    let mut statement = conn.prepare(&sql)?;
    let map = |row: &rusqlite::Row<'_>| {
        Ok(PassingScript {
            script_id: row.get(0)?,
            title: row.get(1)?,
            script: row.get(2)?,
            verified_at: row.get(3)?,
        })
    };
    let rows = if has_project {
        statement
            .query_map([project_id], map)?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        statement
            .query_map([], map)?
            .collect::<Result<Vec<_>, _>>()?
    };
    Ok(rows)
}

/// Harvest the project's passing scripts as exemplars, and drop harvested rows
/// whose script no longer passes.
///
/// Only a passing run qualifies: an exemplar is presented to the author step as
/// "this works, copy it", which is a claim the database has to be able to back.
pub fn harvest_exemplars(conn: &Connection, project_id: &str) -> ApiResult<HarvestReport> {
    let scripts = passing_scripts(conn, project_id)?;
    let transaction = conn.unchecked_transaction()?;
    let mut kept: Vec<String> = Vec::new();
    for script in &scripts {
        let tag = classify_task_tag(&format!("{}\n{}", script.title, script.script));
        insert_exemplar(
            &transaction,
            project_id,
            tag,
            &script.title,
            &script.script,
            "harvested",
            Some(&script.verified_at),
        )?;
        kept.push(script.title.clone());
    }
    let pruned = prune_harvested(&transaction, project_id, &kept)?;
    transaction.commit()?;
    Ok(HarvestReport {
        harvested: scripts.len(),
        pruned,
    })
}

fn prune_harvested(conn: &Connection, project_id: &str, kept: &[String]) -> ApiResult<usize> {
    let mut statement = conn
        .prepare("SELECT title FROM kb_exemplars WHERE project_id = ?1 AND source = 'harvested'")?;
    let titles = statement
        .query_map([project_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    let mut removed = 0usize;
    for title in titles {
        if kept.iter().any(|keep| keep == &title) {
            continue;
        }
        removed += conn.execute(
            "DELETE FROM kb_exemplars WHERE project_id = ?1 AND title = ?2 AND source = 'harvested'",
            rusqlite::params![project_id, title],
        )?;
    }
    Ok(removed)
}
