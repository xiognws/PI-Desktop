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

use crate::knowledge::error::{ApiError, ApiResult};
use crate::knowledge::host_adapter as db;

use super::recipe::{self, insert_entry, insert_exemplar};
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

/// One tag as a catalogue entry: the machine name, what a person reads, and the
/// one sentence that says when a task lands here.
///
/// The tag list itself is derived from [`TASK_TAG_RULES`] so the two cannot
/// drift; this table only supplies the prose. `keywords` is carried along so a
/// UI can explain *why* a script was filed here without re-reading the rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskTag {
    pub tag: &'static str,
    pub label: &'static str,
    pub applies_when: &'static str,
    pub keywords: &'static [&'static str],
}

/// Display name and applicability, one row per rule plus the fallback.
///
/// The order is documentation only — precedence comes from [`TASK_TAG_RULES`],
/// which is checked top-down and stops at the first hit.
pub const TASK_TAG_LABELS: &[(&str, &str, &str)] = &[
    (
        "fault-injection",
        "故障注入",
        "用例主动制造异常（断线、越界值、错误应答）并检查被测件是否按文档降级。",
    ),
    (
        "calibration-write",
        "标定写入",
        "用例会改变被测件状态（写 DID、刷写、下载标定），运行前需要备份、运行后需要恢复。",
    ),
    (
        "can-periodic",
        "周期报文",
        "用例关心周期发送与超时判定（cyclic CAN），不是一问一答的诊断请求。",
    ),
    (
        "diag-read",
        "诊断读取",
        "用例只读取被测件已有的数据（DID、故障码、VIN），不改变状态。",
    ),
    (
        "other",
        "其他",
        "以上都不像；仍按通用 pytest 规则生成，但契约与范例只能靠通用排序挑选。",
    ),
];

/// The tag a script nobody could classify gets.
pub const DEFAULT_TASK_TAG: &str = "other";

fn label_for(tag: &'static str) -> (&'static str, &'static str) {
    TASK_TAG_LABELS
        .iter()
        .find(|(name, _, _)| *name == tag)
        .map(|(_, label, applies_when)| (*label, *applies_when))
        // A rule without prose still has to be listed: the catalogue is what the
        // UI enumerates, and silently dropping a tag would hide a whole bucket.
        .unwrap_or((tag, "尚未补充适用范围说明。"))
}

/// Every tag this build can produce, in precedence order, with its display name
/// and one-line applicability. `other` is always last, which is also the order
/// [`classify`] checks them in.
pub fn task_tags() -> Vec<TaskTag> {
    let mut tags: Vec<TaskTag> = TASK_TAG_RULES
        .iter()
        .map(|(tag, keywords)| {
            let (label, applies_when) = label_for(tag);
            TaskTag {
                tag,
                label,
                applies_when,
                keywords,
            }
        })
        .collect();
    let (label, applies_when) = label_for(DEFAULT_TASK_TAG);
    tags.push(TaskTag {
        tag: DEFAULT_TASK_TAG,
        label,
        applies_when,
        keywords: &[],
    });
    tags
}

/// A tag the catalogue knows, or `other`.
///
/// A caller can hand the assembly any string (a UI field, a stored run). An
/// unknown tag would query exemplars under a name nothing is ever filed under
/// and produce an empty-looking recipe, so it is folded into the fallback once,
/// here, rather than at every read.
pub fn canonical_tag(raw: &str) -> &'static str {
    let wanted = raw.trim();
    TASK_TAG_RULES
        .iter()
        .map(|(tag, _)| *tag)
        .chain(std::iter::once(DEFAULT_TASK_TAG))
        .find(|tag| *tag == wanted)
        .unwrap_or(DEFAULT_TASK_TAG)
}

/// Classify a script or a prompt into a tag.
///
/// First rule whose keyword appears wins; `other` catches the rest. This is the
/// whole "task shape" retrieval entry of the design (§3) — no model, no HTTP,
/// and the same text always lands in the same bucket.
pub fn classify(prompt_or_script_text: &str) -> &'static str {
    let haystack = prompt_or_script_text.to_lowercase();
    for (tag, keywords) in TASK_TAG_RULES {
        if keywords.iter().any(|keyword| haystack.contains(keyword)) {
            return tag;
        }
    }
    DEFAULT_TASK_TAG
}

/// The pre-catalogue name, kept because the harvest path and the existing tests
/// call it. It is the same function; both names cannot disagree.
pub fn classify_task_tag(text: &str) -> &'static str {
    classify(text)
}

/// What one document rebuild did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RebuildReport {
    pub document_id: String,
    pub deleted: usize,
    pub inserted: usize,
}

/// Rebuild each named document's contract entries inside one transaction.
///
/// `source_doc_id` is indexed, so each delete is scoped: rebuilding one document
/// cannot disturb another document's entries. Correctness first — every document
/// is re-extracted whole rather than diffed, because a diff that is wrong leaves
/// a stale entry behind, and a stale entry is a contract the code no longer
/// honours.
///
/// The reason this exists next to [`rebuild_document`] is measured, not
/// stylistic: a commit on this host costs ~200 ms (write-filter driver in the
/// fsync path), so one transaction per document dominated a six-document
/// rebuild (1.3–2.0 s for 55 rows, of which the rows were a fraction). One
/// transaction for the whole batch removes that multiplier without changing a
/// single row. A repair pass is also all-or-nothing on purpose: a half-rebuilt
/// book is the state it exists to fix.
///
/// Chunk offsets are reconstructed from the chunk sequence (chunks joined by
/// `\n\n`), which is the text the extractor is given.
pub fn rebuild_documents(
    conn: &Connection,
    project_id: &str,
    document_ids: &[&str],
) -> ApiResult<Vec<RebuildReport>> {
    let transaction = conn.unchecked_transaction()?;
    let mut reports = Vec::with_capacity(document_ids.len());
    for document_id in document_ids {
        let chunks = load_chunks(&transaction, project_id, document_id)?;
        let drafts = recipe_extract::extract_document(&chunks);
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
        reports.push(RebuildReport {
            document_id: (*document_id).to_string(),
            deleted,
            inserted,
        });
    }
    transaction.commit()?;
    Ok(reports)
}

/// Rebuild exactly one document's contract entries — the import path, where the
/// document is the unit of work and one commit per import is the floor.
pub fn rebuild_document(
    conn: &Connection,
    project_id: &str,
    document_id: &str,
) -> ApiResult<RebuildReport> {
    rebuild_documents(conn, project_id, &[document_id])?
        .pop()
        .ok_or_else(|| ApiError::internal("rebuild produced no report".to_string()))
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

/// Delete the project's entries whose source document has no chunk left.
///
/// An entry is a quotation; when the last chunk of the document it quotes is
/// gone there is nothing left to quote, and the author step would copy a fact no
/// reader can open. Deleting by `source_doc_id` on document delete (see
/// [`super::store::delete_document`]) keeps that from happening going forward;
/// this sweep is for the rows an earlier build already orphaned — a delete path
/// without the cascade, a database restored from a partial copy.
///
/// One statement, so the count it returns is exactly the number of rows removed
/// and cannot drift from what was actually deleted. A row whose document still
/// has at least one chunk is never touched, even if the document row is missing:
/// the chunks are what the extractor read.
pub fn prune_orphan_entries(conn: &Connection, project_id: &str) -> ApiResult<usize> {
    recipe::ensure(conn)?;
    let removed = conn.execute(
        "DELETE FROM kb_contract_entries \
         WHERE project_id = ?1 AND NOT EXISTS ( \
             SELECT 1 FROM knowledge_records \
             WHERE knowledge_records.project_id = kb_contract_entries.project_id \
               AND knowledge_records.source_ref \
                   LIKE 'doc:' || kb_contract_entries.source_doc_id || '#%')",
        rusqlite::params![project_id],
    )?;
    Ok(removed)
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
