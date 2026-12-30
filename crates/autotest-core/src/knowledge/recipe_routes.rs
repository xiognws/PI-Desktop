//! Read and rebuild routes for the recipe book.
//!
//! `docs/dev/llm-wiki-autotest-knowledge.md` §2.1 says the wiki view and the
//! author step are two renders of the same records. These routes are the wire
//! between them: until now the recipe tables could only be read from Rust, so
//! nothing outside the crate could show — or check — what the extractor
//! produced. Every route here is read-only except `rebuild`, which is the
//! explicit repair path for a project imported before the extractor ran.
//!
//! Additive on purpose: no existing route or response shape moved. The read
//! routes answer with the same `{ok, summary, data}` envelope the knowledge
//! routes already use, because the workbench renders `summary` verbatim.
//!
//! Nothing here searches or ranks beyond a substring filter: `q` exists so a
//! person (or the plugin) can find *one* entry by name, not so the route grows a
//! retrieval strategy the design deliberately kept out of the read path.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path as UrlPath, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};

use super::author_context::{self, AuthorContext};
use super::recipe::{self, ContractEntry, ContractFilter, ContractKind};
use super::recipe_citations;
use super::recipe_ingest;
use super::recipe_pack;
use super::routes::open_project;
use super::store;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

/// Mounted beside the knowledge routes; the prefix is the recipe book's.
pub fn build() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/projects/:project_id/recipe/contract",
            get(contract_route),
        )
        .route(
            "/api/projects/:project_id/recipe/exemplars",
            get(exemplars_route),
        )
        .route("/api/projects/:project_id/recipe/rules", get(rules_route))
        .route(
            "/api/projects/:project_id/recipe/citations",
            get(citations_route),
        )
        .route(
            "/api/projects/:project_id/recipe/context",
            get(context_route),
        )
        .route(
            "/api/projects/:project_id/recipe/rebuild",
            post(rebuild_route),
        )
        .route(
            "/api/projects/:project_id/recipe/locators",
            get(locators_route),
        )
}

/// An unknown `budget` is a client bug worth reporting, but an absurd one is
/// clamped: the prompt is rendered into the response, and a caller asking for a
/// gigabyte should get the largest prompt this route will produce, not an OOM.
const MAX_BUDGET_CHARS: usize = 200_000;

fn budget_from(query: &HashMap<String, String>) -> ApiResult<usize> {
    match query.get("budget") {
        Some(raw) => {
            let parsed = raw
                .trim()
                .parse::<i64>()
                .map_err(|_| ApiError::bad_request("budget 必须是整数".to_string()))?;
            if parsed < 1 {
                return Err(ApiError::bad_request("budget 必须大于 0".to_string()));
            }
            Ok((parsed as usize).min(MAX_BUDGET_CHARS))
        }
        None => Ok(author_context::DEFAULT_BUDGET_CHARS),
    }
}

fn kind_from(query: &HashMap<String, String>) -> ApiResult<Option<ContractKind>> {
    let Some(raw) = query
        .get("kind")
        .map(|value| value.trim())
        .filter(|v| !v.is_empty())
    else {
        return Ok(None);
    };
    ContractKind::parse(raw).map(Some).ok_or_else(|| {
        let known = ContractKind::ALL
            .iter()
            .map(|kind| kind.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        ApiError::bad_request(format!("未知的 kind {raw}；可用：{known}"))
    })
}

/// One entry as JSON. `text` is [`ContractEntry::render`] — the exact block the
/// author prompt carries — so a caller can show what will be copied without
/// re-implementing the rendering and drifting from it.
fn entry_json(entry: &ContractEntry) -> Value {
    json!({
        "id": entry.id,
        "kind": entry.kind.as_str(),
        "name": entry.name,
        "service": entry.service,
        "did": entry.did,
        "params": entry.params,
        "returns": entry.returns,
        "errors": entry.errors,
        "source_doc_id": entry.source_doc_id,
        "char_start": entry.char_start,
        "char_end": entry.char_end,
        "span": entry.span_label(),
        "status": entry.status,
        "updated_at": entry.updated_at,
        "text": entry.render(),
    })
}

/// Kind → count, with every kind present so a caller can chart without filling
/// gaps. `Value::Object` keeps the shape readable in a `jq` pipe.
fn count_by_kind(entries: &[ContractEntry]) -> Value {
    let mut counts: HashMap<&'static str, usize> = HashMap::new();
    for kind in ContractKind::ALL {
        counts.insert(kind.as_str(), 0);
    }
    for entry in entries {
        *counts.entry(entry.kind.as_str()).or_insert(0) += 1;
    }
    let mut sorted: Vec<(&'static str, usize)> = counts.into_iter().collect();
    sorted.sort_by(|left, right| left.0.cmp(right.0));
    json!(sorted
        .into_iter()
        .map(|(kind, count)| (kind.to_string(), Value::from(count)))
        .collect::<serde_json::Map<String, Value>>())
}

/// Everything the contract view needs, without the HTTP wrapper: the handlers
/// are thin, so the shape can be tested against an in-memory database.
pub(super) fn contract_payload(
    conn: &Connection,
    project_id: &str,
    kind: Option<ContractKind>,
    needle: &str,
) -> ApiResult<Value> {
    recipe::ensure(conn)?;
    let filter = match kind {
        Some(kind) => ContractFilter::of_kind(kind),
        None => ContractFilter::default(),
    };
    let mut entries = recipe::list_contract(conn, project_id, &filter)?;
    let needle = needle.trim().to_lowercase();
    if !needle.is_empty() {
        // Substring over the fields a person would type: a name (`timeout_ms`),
        // a service (`0x22`) or a DID. Deliberately not FTS — this route answers
        // "show me the entry called …", and the entry set is small.
        entries.retain(|entry| {
            entry.name.to_lowercase().contains(&needle)
                || entry.service.to_lowercase().contains(&needle)
                || entry.did.to_lowercase().contains(&needle)
                || entry.params.iter().any(|param| {
                    param
                        .get("description")
                        .and_then(Value::as_str)
                        .map(|text| text.to_lowercase().contains(&needle))
                        .unwrap_or(false)
                })
        });
    }
    Ok(json!({
        "entries": entries.iter().map(entry_json).collect::<Vec<_>>(),
        "total": entries.len(),
        "by_kind": count_by_kind(&entries),
    }))
}

pub(super) fn exemplar_payload(conn: &Connection, project_id: &str, tag: &str) -> ApiResult<Value> {
    recipe::ensure(conn)?;
    let exemplars = recipe::list_exemplars(conn, project_id, tag)?;
    Ok(json!({
        "exemplars": exemplars.iter().map(|exemplar| json!({
            "id": exemplar.id,
            "task_tag": exemplar.task_tag,
            "title": exemplar.title,
            "source": exemplar.source,
            "verified_at": exemplar.verified_at,
            "script": exemplar.script,
            "chars": exemplar.script.chars().count(),
        })).collect::<Vec<_>>(),
        "total": exemplars.len(),
        "task_tag": tag,
    }))
}

pub(super) fn rules_payload(conn: &Connection, project_id: &str) -> ApiResult<Value> {
    recipe::ensure(conn)?;
    let rules = recipe::list_rules(conn, project_id)?;
    let chars: usize = rules.iter().map(|rule| rule.body_md.chars().count()).sum();
    Ok(json!({
        "rules": rules.iter().map(|rule| json!({
            "id": rule.id,
            "section": rule.section,
            "body_md": rule.body_md,
            "updated_at": rule.updated_at,
            "chars": rule.body_md.chars().count(),
        })).collect::<Vec<_>>(),
        "total": rules.len(),
        "chars": chars,
    }))
}

/// One section of the assembled prompt, with what the budget cost it *and* what
/// it lost. `truncated` per section is what the design's log line is missing: a
/// context can be `truncated: true` while the contract kept every entry, and only
/// the per-section drop count says which layer paid.
fn section_json(context: &AuthorContext, name: &str, available: usize) -> Option<Value> {
    let section = context.section(name)?;
    Some(json!({
        "name": section.name,
        "chars": section.chars,
        "items": section.items,
        "dropped": available.saturating_sub(section.items),
        "truncated": section.items < available,
    }))
}

pub(super) fn context_payload(
    conn: &Connection,
    project_id: &str,
    task_tag: &str,
    budget: usize,
) -> ApiResult<Value> {
    let context = author_context::build_author_context(conn, project_id, task_tag, budget)?;
    // The bundle is what the tag *offers*; the context is what fit. Reading both
    // is the only way to report a drop the budget caused.
    let bundle = recipe_pack::assemble_recipe(conn, project_id, &context.task_tag)?;

    let mut sections: Vec<Value> = Vec::new();
    for (name, available) in [
        (author_context::TASK_SECTION, Some(1usize)),
        (
            author_context::CONTRACT_SECTION,
            Some(bundle.contract.len()),
        ),
        (
            author_context::EXEMPLAR_SECTION,
            Some(bundle.exemplars.len()),
        ),
        (author_context::RULE_SECTION, Some(bundle.rules.len())),
    ] {
        if let Some(value) = section_json(&context, name, available.unwrap_or(0)) {
            sections.push(value);
        } else if name != author_context::TASK_SECTION {
            // A dropped layer is reported as present-but-empty rather than
            // omitted, so "the rules page did not fit" is visible in the answer.
            sections.push(json!({
                "name": name,
                "chars": 0,
                "items": 0,
                "dropped": available.unwrap_or(0),
                "truncated": available.unwrap_or(0) > 0,
            }));
        }
    }

    Ok(json!({
        "project_id": context.project_id,
        "task_tag": context.task_tag,
        "budget_chars": context.budget_chars,
        "chars": context.chars,
        "truncated": context.truncated,
        "contract_entries": context.items(author_context::CONTRACT_SECTION),
        "exemplars": context.items(author_context::EXEMPLAR_SECTION),
        "rules": context.items(author_context::RULE_SECTION),
        "sections": sections,
        "prompt": context.render(),
    }))
}

/// One script that cites the entry, as the wiki's right column prints it.
///
/// `verified_at` is when a run of that script last passed, and it is empty when
/// none has — the page shows the date only when there is one, so a skeleton is
/// never dressed up as verification. `line` is the engine's own line number, from
/// the same byte counting the validator's span hints use.
fn cited_script_json(script: &recipe_citations::CitedScript) -> Value {
    json!({
        "id": script.script_id,
        "title": script.title,
        "line": script.line,
        "basis": script.basis.as_str(),
        "verified_at": script.verified_at,
    })
}

/// One entry of the whole-book answer: what it is, and how many scripts name it.
fn entry_citations_json(entry: &recipe_citations::EntryCitations) -> Value {
    json!({
        "entry_id": entry.entry_id,
        "name": entry.name,
        "kind": entry.kind,
        "span": entry.span,
        "scripts": entry.scripts,
        "citations": entry.citations,
        "borrowed_scripts": entry.borrowed_scripts,
        "borrowed_citations": entry.borrowed_citations,
    })
}

/// Everything `GET …/recipe/citations` answers, without the HTTP wrapper.
///
/// Two questions, one route, because they are the same table read two ways: with
/// an `entry_id` it is §2.1 rule 3 (which scripts cite *this* entry), without one
/// it is the audit (which entries are cited at all, and is the column mostly
/// empty). The second is not a convenience — it is the only way to tell "no script
/// cites this entry" from "the index was never built", and a view that could not
/// tell them apart would have to guess.
///
/// An `entry_id` that this project does not have is a client error, not an empty
/// list: after a rebuild the ids are re-derived, so a stale id means the page is
/// looking at an entry that no longer exists and should reload. Answering `[]`
/// would read as "nothing cites it", which is a different, wrong fact.
pub(super) fn citations_payload(
    conn: &Connection,
    project_id: &str,
    entry_id: Option<i64>,
) -> ApiResult<Value> {
    recipe::ensure(conn)?;
    match entry_id {
        Some(entry_id) => {
            let entry = recipe::get_entry(conn, project_id, entry_id)?.ok_or_else(|| {
                ApiError::not_found(format!(
                    "契约条目 {entry_id} 不存在（重建后 id 会变，请刷新）"
                ))
            })?;
            let scripts = recipe_citations::scripts_for_entry(conn, project_id, entry_id)?;
            Ok(json!({
                "entry": {
                    "id": entry.id,
                    "kind": entry.kind.as_str(),
                    "name": entry.name,
                    "span": entry.span_label(),
                },
                "entry_id": entry.id,
                "scripts": scripts.iter().map(cited_script_json).collect::<Vec<_>>(),
                "total": scripts.len(),
                "scripts_citing": scripts
                    .iter()
                    .map(|script| script.script_id.as_str())
                    .collect::<std::collections::BTreeSet<_>>()
                    .len(),
            }))
        }
        None => {
            let panorama = recipe_citations::panorama(conn, project_id)?;
            Ok(json!({
                "entries": panorama.entries.iter().map(entry_citations_json).collect::<Vec<_>>(),
                "totals": {
                    "entries": panorama.cited + panorama.uncited,
                    "cited": panorama.cited,
                    "direct_cited": panorama.direct_cited,
                    "borrowed_only": panorama.borrowed_only,
                    "uncited": panorama.uncited,
                    "citation_rows": panorama.citation_rows,
                    "direct_rows": panorama.direct_rows,
                    "borrowed_rows": panorama.borrowed_rows,
                    "citing_scripts": panorama.citing_scripts,
                    "average_scripts_per_cited_entry": panorama.average_scripts_per_cited_entry,
                    "average_scripts_per_entry": panorama.average_scripts_per_entry(),
                },
            }))
        }
    }
}

/// Rebuild every document of a project. Idempotent by construction: each
/// document's entries are deleted by `(project_id, source_doc_id)` and re-derived
/// from the stored chunks, so a second call yields the same rows and a per-doc
/// `deleted == inserted` line.
///
/// The orphan sweep runs first: a rebuild is the explicit repair path, so it also
/// repairs the one thing a per-document re-extraction cannot see — entries whose
/// document is already gone. `pruned` reports what that removed, separately from
/// the per-document `deleted` counts, so a caller can tell "rewritten" from
/// "dropped because its source no longer exists".
pub(super) fn rebuild_payload(conn: &Connection, project_id: &str) -> ApiResult<Value> {
    recipe::ensure(conn)?;
    let pruned = recipe_ingest::prune_orphan_entries(conn, project_id)?;
    let documents = store::list_documents(conn, project_id)?;
    // One transaction for the whole project: see `rebuild_documents` — a commit
    // per document made the fsync, not the extraction, the cost of a rebuild.
    let targets: Vec<(&str, &Value)> = documents
        .iter()
        .filter_map(|document| {
            document
                .get("doc_id")
                .and_then(Value::as_str)
                .map(|doc_id| (doc_id, document))
        })
        .collect();
    let doc_ids: Vec<&str> = targets.iter().map(|(doc_id, _)| *doc_id).collect();
    let reports = recipe_ingest::rebuild_documents(conn, project_id, &doc_ids)?;

    let mut rows: Vec<Value> = Vec::new();
    let mut deleted = 0usize;
    let mut inserted = 0usize;
    for ((_, document), report) in targets.into_iter().zip(reports) {
        deleted += report.deleted;
        inserted += report.inserted;
        rows.push(json!({
            "doc_id": report.document_id,
            "filename": document.get("filename").cloned().unwrap_or(Value::Null),
            "chunks": document.get("chunk_count").cloned().unwrap_or(Value::Null),
            "deleted": report.deleted,
            "inserted": report.inserted,
        }));
    }
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    // The entries above were re-derived, so their ids are new: every citation row
    // written before this call now points at an id that is gone. Re-indexing is
    // therefore part of the repair, not an extra — without it the wiki's citation
    // column would empty itself on the first rebuild.
    let (citation_report, citation_orphans) = recipe_citations::rebuild(conn, project_id)?;
    Ok(json!({
        "documents": rows,
        "document_count": rows.len(),
        "deleted": deleted,
        "inserted": inserted,
        "pruned": pruned,
        "total_entries": entries.len(),
        "by_kind": count_by_kind(&entries),
        "citations": {
            "scripts": citation_report.scripts,
            "rows": citation_report.citations,
            "orphans_pruned": citation_orphans,
        },
    }))
}

/// `GET /api/projects/{project_id}/recipe/citations?entry_id=`
///
/// `entry_id` is parsed here rather than in the payload so a non-numeric value is
/// a client error with a message, not a filter that silently disappears and
/// answers the whole book instead of the one entry that was asked for.
pub async fn citations_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let entry_id = match query
        .get("entry_id")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
    {
        Some(raw) => Some(
            raw.parse::<i64>()
                .map_err(|_| ApiError::bad_request("entry_id 必须是整数".to_string()))?,
        ),
        None => None,
    };
    let context = open_project(&state, &project_id)?;
    let data = citations_payload(&context.conn, &project_id, entry_id)?;
    let summary = match entry_id {
        Some(_) => format!(
            "「{}」被 {} 个脚本引用（{} 处）",
            data["entry"]["name"].as_str().unwrap_or(""),
            data["scripts_citing"].as_i64().unwrap_or(0),
            data["total"].as_i64().unwrap_or(0)
        ),
        None => format!(
            "引用索引：{} / {} 条条目被引用，{} 处引用，{} 个脚本",
            data["totals"]["cited"].as_i64().unwrap_or(0),
            data["totals"]["entries"].as_i64().unwrap_or(0),
            data["totals"]["citation_rows"].as_i64().unwrap_or(0),
            data["totals"]["citing_scripts"].as_i64().unwrap_or(0)
        ),
    };
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": data }),
    ))
}

/// `GET /api/projects/{project_id}/recipe/contract?kind=&q=`
pub async fn contract_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let kind = kind_from(&query)?;
    let needle = query.get("q").map(String::as_str).unwrap_or("");
    let context = open_project(&state, &project_id)?;
    let data = contract_payload(&context.conn, &project_id, kind, needle)?;
    let total = data["total"].as_i64().unwrap_or(0);
    let scope = match kind {
        Some(kind) => format!("kind={}", kind.as_str()),
        None => "全部".to_string(),
    };
    Ok(Json(json!({
        "ok": true,
        "summary": format!("契约条目 {total} 条（{scope}）"),
        "data": data,
    })))
}

/// `GET /api/projects/{project_id}/recipe/exemplars?tag=`
pub async fn exemplars_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let tag = query
        .get("tag")
        .map(|value| value.trim())
        .unwrap_or("")
        .to_string();
    let context = open_project(&state, &project_id)?;
    let data = exemplar_payload(&context.conn, &project_id, &tag)?;
    let total = data["total"].as_i64().unwrap_or(0);
    let scope = if tag.is_empty() {
        "全部".to_string()
    } else {
        format!("tag={tag}")
    };
    Ok(Json(json!({
        "ok": true,
        "summary": format!("范例 {total} 条（{scope}）"),
        "data": data,
    })))
}

/// `GET /api/projects/{project_id}/recipe/rules`
pub async fn rules_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let data = rules_payload(&context.conn, &project_id)?;
    let total = data["total"].as_i64().unwrap_or(0);
    let chars = data["chars"].as_i64().unwrap_or(0);
    Ok(Json(json!({
        "ok": true,
        "summary": format!("规则页 {total} 段，{chars} 字符"),
        "data": data,
    })))
}

/// `GET /api/projects/{project_id}/recipe/context?tag=&budget=`
pub async fn context_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let tag = query.get("tag").map(String::as_str).unwrap_or("");
    let budget = budget_from(&query)?;
    let context = open_project(&state, &project_id)?;
    let data = context_payload(&context.conn, &project_id, tag, budget)?;
    let summary = format!(
        "{tag} 上下文：{chars} / {budget} 字符，{sections} 段，{}",
        if data["truncated"].as_bool().unwrap_or(false) {
            "已按预算裁剪"
        } else {
            "未裁剪"
        },
        tag = data["task_tag"].as_str().unwrap_or(""),
        chars = data["chars"].as_i64().unwrap_or(0),
        budget = data["budget_chars"].as_i64().unwrap_or(0),
        sections = data["sections"].as_array().map(Vec::len).unwrap_or(0),
    );
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": data }),
    ))
}

/// `POST /api/projects/{project_id}/recipe/rebuild`
pub async fn rebuild_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let data = rebuild_payload(&context.conn, &project_id)?;
    let summary = format!(
        "配方重建：{} 份文档，重写 {} 条契约条目",
        data["document_count"].as_i64().unwrap_or(0),
        data["total_entries"].as_i64().unwrap_or(0)
    );
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": data }),
    ))
}

/// `GET /api/projects/{project_id}/recipe/locators?target=&intent=&action=`
///
/// The read side of the verified-locator library. With `intent` + `action`
/// supplied, answers the single known-good `ref` for that control on that page
/// (`data.verified`) — this is what an agent-browser script author or a repair
/// step reads to *reuse* a locator a real run already proved. Without them,
/// lists all verified locators for the project (optionally narrowed by `target`)
/// so the workbench can show what has been learned.
pub async fn locators_route(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    // `open_project` opens the project database; ensure the locator table exists
    // for projects created before this library shipped.
    super::recipe::ensure(&context.conn)?;
    let data = locators_payload(
        &context.conn,
        &project_id,
        query.get("target").map(String::as_str).unwrap_or(""),
        query.get("intent").map(String::as_str).unwrap_or(""),
        query.get("action").map(String::as_str).unwrap_or(""),
    )?;
    let summary = if let Some(verified) = data["verified"].as_object() {
        format!(
            "已验证定位器：{} → {}（{} 次）",
            verified["intent"], verified["ref"], verified["hits"]
        )
    } else {
        format!("已验证定位器 {} 条", data["total"].as_i64().unwrap_or(0))
    };
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": data }),
    ))
}

/// The pure read half, shared by the route and its tests. With `intent` +
/// `action`, returns the single known-good `ref` (`verified`) for reuse;
/// otherwise lists all verified locators (optionally narrowed by `target`).
pub fn locators_payload(
    conn: &rusqlite::Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
) -> ApiResult<Value> {
    // One builder, in `autotest_db::locators`: the host's
    // `knowledge.recipe.locators` RPC answers the same payload builder.
    Ok(autotest_db::locators::payload(
        conn, project_id, target, intent, action,
    )?)
}
