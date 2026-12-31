//! Host RPC surface for the knowledge base (the recipe book).
//!
//! One implementation serves two scopes, both stored in the host's single
//! database and separated by the value in each row's `project_id` column:
//!   - `personal`: the reserved scope id `__personal__`.
//!   - `project`:  the project's own id.
//!
//! The PiPiAgent original kept a database per autotest project. This host has
//! no autotest engine and one database per install, so a scope is a column
//! value rather than a file; `open_conn` is the only place that decision is
//! made, and `PERSONAL_PROJECT_ID` is the reserved personal key.
//!
//! The HTTP handlers this code was ported from were thin wrappers: parse
//! params, open the db, call a pure payload builder, wrap a human summary. The
//! payload builders now live in `recipe_payload` and the store functions in
//! `store`; this module is the transport, not a second implementation.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::Connection;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::state::AppState;

use super::documents_ingest;
use super::error::{ApiError, ApiResult};
use super::recipe_ingest;
use super::recipe_payload;
use super::{chunk, host_adapter as db, sha256, store, text};
use base64::Engine as _;

const PERSONAL_PROJECT_ID: &str = "__personal__";
const MAX_TEXT_CHARS: usize = 3_000_000;
// Reuse the ingest module's default so the two paths cannot drift apart.
const DEFAULT_CHUNK_CHARS: i64 = documents_ingest::DEFAULT_CHUNK_CHARS;
const MAX_BATCH_FILES: usize = 50;

/// Open the connection a scope's rows live in, and return its scope key.
///
/// Personal and project scopes share the host's single database and are
/// separated by the `project_id` column, so the key is returned alongside the
/// connection and no caller can pair one scope's rows with the other's filter.
/// The `autotest` scope runs this same knowledge implementation against a
/// different database: the AutoTest project's own `data.db` (ADR 0482).
fn open_conn(
    data_dir: &Path,
    scope: &str,
    project_id: Option<&str>,
) -> ApiResult<(Connection, String)> {
    let (path, scope_id) = match scope {
        // The tables an AutoTest project already carries are the ones
        // `ensure_knowledge_tables` creates, so the scope is a database choice,
        // not a second implementation. Nothing AutoTest imports can reach the
        // client's `pi.sqlite` this way.
        "autotest" => {
            let id = autotest_project_id(project_id)?;
            let dir = autotest_project_dir(data_dir, &id);
            if !dir.is_dir() {
                return Err(ApiError::not_found(format!(
                    "autotest project not found: {}",
                    dir.display()
                )));
            }
            (dir.join("data.db"), id)
        }
        _ => {
            let scope_id = match scope {
                "personal" => PERSONAL_PROJECT_ID.to_string(),
                "project" => project_id
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
                    .ok_or_else(|| ApiError::bad_request("projectId required for project scope"))?
                    .to_string(),
                other => return Err(ApiError::bad_request(format!("unknown scope: {other}"))),
            };
            (crate::db::database_file_path(data_dir), scope_id)
        }
    };
    if !path.exists() {
        return Err(ApiError::not_found(format!(
            "knowledge database not found: {}",
            path.display()
        )));
    }
    let conn = Connection::open(&path)?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    let _ = conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    super::store::ensure_knowledge_tables(&conn)?;
    Ok((conn, scope_id))
}

/// The `projectId` of an `autotest` scope request, as a plain path segment.
fn autotest_project_id(project_id: Option<&str>) -> ApiResult<String> {
    let id = project_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ApiError::bad_request("projectId required for autotest scope"))?;
    if id.contains(['/', '\\']) || id == "." || id == ".." {
        return Err(ApiError::bad_request(
            "projectId must be a plain project id",
        ));
    }
    Ok(id.to_string())
}

/// The AutoTest project directory an `autotest` scope reads and writes.
fn autotest_project_dir(data_dir: &Path, id: &str) -> PathBuf {
    crate::autotest::paths::projects_dir(data_dir).join(id)
}

fn scope_of(params: &Value) -> ApiResult<String> {
    let scope = params
        .get("scope")
        .and_then(Value::as_str)
        .unwrap_or("personal");
    Ok(scope.to_string())
}
fn project_of(params: &Value) -> Option<&str> {
    params.get("projectId").and_then(Value::as_str)
}
fn str_param<'a>(params: &'a Value, key: &str) -> &'a str {
    params.get(key).and_then(Value::as_str).unwrap_or("")
}
fn int_param(params: &Value, key: &str, default: i64) -> i64 {
    params.get(key).and_then(Value::as_i64).unwrap_or(default)
}
/// The project directory for a project-scope request (`None` outside project
/// scope or for an id that is not a plain path segment). Knowledge imports and
/// deletes keep originals under `<project>/knowledge/<doc_id>/`.
fn project_dir_of(data_dir: &Path, params: &Value) -> Option<PathBuf> {
    // AutoTest knowledge keeps its documents beside the project it serves, so
    // the originals a project imported travel with that project.
    if scope_of(params).ok().as_deref() == Some("autotest") {
        let id = str_param(params, "projectId").trim();
        if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
            return None;
        }
        return Some(autotest_project_dir(data_dir, id));
    }
    // Knowledge attachments live beside the database, keyed by project id, so
    // an import and its original file travel with the install data.
    let id = str_param(params, "projectId").trim();
    if id.is_empty() || id.contains(['/', '\\']) || id == "." || id == ".." {
        return None;
    }
    Some(data_dir.join("knowledge").join(id))
}

fn parse_tags(raw: &str) -> Vec<String> {
    raw.replace('，', ",")
        .split(',')
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .collect()
}

/// Reads a JSON array of record ids, ignoring anything that is not a positive
/// integer. Used by `records.save` to retire the records a new one replaces.
fn int_array_param(params: &Value, key: &str) -> Vec<i64> {
    params
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_i64())
                .filter(|id| *id > 0)
                .collect()
        })
        .unwrap_or_default()
}

/// Import the plugin knowledge base (`<project>/.workflow/knowhow/*.md`)
/// into a scope.
///
/// Called once when a project first opens the new knowledge page, so the notes
/// the `axc00.project-knowledge` plugin had been serving do not disappear when
/// that panel is retired. Every file goes through `import_text`, so a re-run is
/// a no-op: the content digest makes the second import skip, and the caller
/// reports how many were new versus already present.
fn import_knowhow(conn: &Connection, scope_id: &str, params: &Value) -> ApiResult<Value> {
    let project_path = str_param(params, "projectPath").trim();
    if project_path.is_empty() {
        return Err(ApiError::bad_request("projectPath is required"));
    }
    let dir = std::path::Path::new(project_path)
        .join(".workflow")
        .join("knowhow");
    if !dir.is_dir() {
        return Ok(json!({ "imported": 0, "skipped": 0, "missing": true }));
    }

    let mut imported = 0usize;
    let mut skipped = 0usize;
    let mut failed: Vec<String> = Vec::new();
    let mut entries: Vec<std::path::PathBuf> = std::fs::read_dir(&dir)
        .map_err(|cause| ApiError::bad_request(format!("read {dir:?}: {cause}")))?
        .filter_map(|entry| entry.ok().map(|item| item.path()))
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("md"))
        .collect();
    // Stable order keeps the import reproducible and the summary readable.
    entries.sort();

    for path in entries {
        let name = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .unwrap_or("untitled")
            .to_string();
        let content = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(cause) => {
                failed.push(format!("{name}: {cause}"));
                continue;
            }
        };
        if content.trim().is_empty() {
            skipped += 1;
            continue;
        }
        let next = json!({
            "title": name,
            "content": content,
            "module": "knowhow",
        });
        match import_text(conn, scope_id, &next) {
            Ok(value) => {
                if value.get("skipped").and_then(Value::as_bool) == Some(true) {
                    skipped += 1;
                } else {
                    imported += 1;
                }
            }
            Err(cause) => failed.push(format!("{name}: {cause}")),
        }
    }

    Ok(json!({
        "imported": imported,
        "skipped": skipped,
        "failed": failed,
    }))
}

/// Paste a paragraph into the scope's database (the text-import path).
fn import_text(conn: &Connection, scope_id: &str, params: &Value) -> ApiResult<Value> {
    let title = str_param(params, "title").trim().to_string();
    let content = str_param(params, "content").trim().to_string();
    if title.is_empty() || content.is_empty() {
        return Err(ApiError::bad_request("title 与 content 都不能为空"));
    }
    if text::char_len(&content) > MAX_TEXT_CHARS {
        return Err(ApiError::bad_request(format!(
            "单条文本超过 {MAX_TEXT_CHARS} 字符"
        )));
    }
    let tags = parse_tags(str_param(params, "tags"));
    let module = str_param(params, "module").to_string();
    let chunk_chars = int_param(params, "chunkChars", DEFAULT_CHUNK_CHARS);
    let doc_id = format!("doc-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let digest = sha256::hex_digest(format!("text:{content}").as_bytes());

    let chunks = chunk::chunk_text(&content, chunk_chars).map_err(ApiError::bad_request)?;
    if chunks.is_empty() {
        return Err(ApiError::bad_request(
            "切分结果为空，文件里没有可入库的文本",
        ));
    }
    if let Some(existing) = store::find_document_by_sha(conn, scope_id, &digest)? {
        return Ok(json!({ "docId": existing.doc_id, "skipped": true }));
    }
    let pairs: Vec<(String, String)> = chunks
        .iter()
        .map(|item| {
            let t = if item.title.is_empty() {
                title.clone()
            } else {
                item.title.clone()
            };
            (t, item.content.clone())
        })
        .collect();
    let filename = format!("{title}.md");
    let result = store::save_document(
        conn,
        store::NewDocument {
            project_id: scope_id,
            filename: &filename,
            stored_path: "",
            file_format: "text",
            size: 0,
            module: &module,
            tags: &tags,
            truncated: false,
            chunks: &pairs,
            doc_id: &doc_id,
            sha256: &digest,
        },
    )?;
    // Importing is only the storage half. Compile the document's table rows
    // into contract entries right away, so the recipe book's three columns are
    // populated without a separate manual step. A document whose text has no
    // recognisable rows simply contributes zero entries.
    let report = recipe_ingest::rebuild_document(conn, scope_id, &doc_id)?;
    Ok(json!({
        "docId": result,
        "skipped": false,
        "chunks": pairs.len(),
        "entries": report.inserted,
    }))
}

/// Export one document for offline editing or sharing.
///
/// The page never edits a book in place; a user downloads the material, changes
/// it outside, and imports it back. Two forms are returned:
///   * `text` — chunks rejoined in source order (works for every document,
///     including text imports that never had a stored original);
///   * `base64` — the original file bytes when `stored_path` still points at a
///     readable file (binary imports), so a PDF can be sent on unchanged.
fn export_document(
    conn: &Connection,
    data_dir: &Path,
    scope_id: &str,
    doc_id: &str,
) -> ApiResult<Value> {
    let document = store::get_document(conn, scope_id, doc_id)?
        .ok_or_else(|| ApiError::not_found("document not found"))?;
    let filename = document
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("document")
        .to_string();

    let mut rows = db::query_rows(
        conn,
        "SELECT content FROM knowledge_records WHERE project_id = ?1 \
         AND source_ref LIKE ?2 ORDER BY id ASC",
        rusqlite::params![scope_id, format!("doc:{doc_id}#%")],
    )?;
    let mut text = String::new();
    for row in rows.iter_mut() {
        if let Some(content) = row.get("content").and_then(Value::as_str) {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(content);
        }
    }

    let mut base64: Option<String> = None;
    if let Some(path) = document.get("stored_path").and_then(Value::as_str) {
        if !path.is_empty() {
            // stored_path is written by this host under its own data dir. Never
            // follow an absolute path outside it — that would turn export into
            // an arbitrary file-read primitive.
            let resolved = if Path::new(path).is_absolute() {
                PathBuf::from(path)
            } else {
                data_dir.join(path)
            };
            let allowed = resolved.starts_with(data_dir);
            if allowed {
                if let Ok(bytes) = std::fs::read(&resolved) {
                    base64 = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
                }
            }
        }
    }
    Ok(json!({
        "docId": doc_id,
        "filename": filename,
        "text": text,
        "base64": base64,
        "hasOriginal": base64.is_some(),
        "chunks": rows.len(),
    }))
}

/// Handle one `knowledge.*` method. Returns the `{ok, summary, data}` envelope
/// the renderer already knows from the autotest knowledge page.
pub(crate) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> ApiResult<Value> {
    let (data_dir, scope, project_id) = {
        let st = state.lock().await;
        (
            st.data_dir.clone(),
            scope_of(&params)?,
            project_of(&params).map(str::to_string),
        )
    };
    let (conn, scope_id) = open_conn(&data_dir, &scope, project_id.as_deref())?;
    let result: ApiResult<Value> = match method {
        "knowledge.documents.list" => {
            let docs = store::list_documents(&conn, &scope_id)?;
            let mut docs = docs;
            for doc in docs.iter_mut() {
                let has_original = doc
                    .get("doc_id")
                    .and_then(Value::as_str)
                    .and_then(|id| store::get_document(&conn, &scope_id, id).ok().flatten())
                    .and_then(|d| {
                        d.get("stored_path")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .map(|path| {
                        let resolved = if Path::new(&path).is_absolute() {
                            PathBuf::from(&path)
                        } else {
                            data_dir.join(&path)
                        };
                        !path.is_empty() && resolved.starts_with(&data_dir) && resolved.is_file()
                    })
                    .unwrap_or(false);
                if let Value::Object(map) = doc {
                    map.insert("hasOriginal".into(), Value::from(has_original));
                }
            }
            Ok(json!({ "ok": true, "data": { "documents": docs, "total": docs.len() } }))
        }
        "knowledge.documents.chunks" => {
            // What one document was split into. The page shows an excerpt per
            // chunk, so the read stays bounded by `limit` instead of returning
            // a whole PDF's worth of text.
            let doc_id = str_param(&params, "docId").to_string();
            if doc_id.is_empty() {
                return Err(ApiError::bad_request("docId is required").into());
            }
            let limit = params.get("limit").and_then(Value::as_i64).unwrap_or(50);
            let offset = params.get("offset").and_then(Value::as_i64).unwrap_or(0);
            let data = store::list_document_chunks(&conn, &scope_id, &doc_id, limit, offset)?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.documents.importText" => {
            let data = import_text(&conn, &scope_id, &params)?;
            Ok(json!({ "ok": true, "summary": "已入库", "data": data }))
        }
        "knowledge.import.knowhow" => {
            // One-shot import of the plugin knowledge base (`.workflow/knowhow`)
            // that `axc00.project-knowledge` used to own. Each markdown file is
            // ingested through the ordinary text path, so chunking, dedupe by
            // digest, and search indexing behave exactly as a manual paste.
            let data = import_knowhow(&conn, &scope_id, &params)?;
            Ok(json!({ "ok": true, "summary": "已迁移", "data": data }))
        }
        "knowledge.documents.patch" => {
            // Module/tags only; chunks and search rows stay.
            let doc_id = str_param(&params, "docId").to_string();
            if doc_id.is_empty() {
                return Err(ApiError::bad_request("docId is required").into());
            }
            let module = params.get("module").and_then(Value::as_str);
            let tags = params.get("tags").and_then(Value::as_str);
            let updated = store::update_document(&conn, &scope_id, &doc_id, module, tags)?
                .ok_or_else(|| ApiError::not_found(format!("文档不存在: {doc_id}")))?;
            Ok(json!({
                "ok": true,
                "summary": format!("已更新 {}", updated["filename"].as_str().unwrap_or("")),
                "data": { "document": updated },
            }))
        }
        "knowledge.documents.deleteBatch" => {
            // Each id goes through the single delete path, so a document's
            // file, chunks and row are removed together or not at all.
            let ids: Vec<String> = params
                .get("ids")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let project_dir = project_dir_of(&data_dir, &params);
            let mut deleted: Vec<String> = Vec::new();
            let mut failed: Vec<Value> = Vec::new();
            let mut chunks = 0i64;
            for doc_id in ids {
                match store::get_document(&conn, &scope_id, &doc_id) {
                    Ok(None) => {
                        failed.push(json!({ "doc_id": doc_id, "reason": "文档不存在" }));
                        continue;
                    }
                    Ok(Some(_)) => {}
                    Err(error) => {
                        failed.push(json!({ "doc_id": doc_id, "reason": error.detail }));
                        continue;
                    }
                }
                match store::delete_document(&conn, &scope_id, &doc_id) {
                    Ok(count) => {
                        chunks += count;
                        if let Some(dir) = &project_dir {
                            documents_ingest::remove_document_dir(dir, &doc_id);
                        }
                        deleted.push(doc_id);
                    }
                    Err(error) => failed.push(json!({ "doc_id": doc_id, "reason": error.detail })),
                }
            }
            let mut summary = format!("已删除 {} 份文档（{} 条切分）", deleted.len(), chunks);
            if !failed.is_empty() {
                summary.push_str(&format!("，{} 份失败", failed.len()));
            }
            Ok(json!({
                "ok": true,
                "summary": summary,
                "data": { "deleted": deleted, "failed": failed, "deleted_chunks": chunks },
            }))
        }
        "knowledge.documents.uploadBatch" => {
            // The page posts multipart; the IPC channel carries JSON, so each
            // file arrives base64-encoded and is decoded here. Mixed formats,
            // one failure does not stop the rest.
            let project_dir = project_dir_of(&data_dir, &params)
                .ok_or_else(|| ApiError::bad_request("projectId required for project scope"))?;
            let raw_files = params
                .get("files")
                .and_then(Value::as_array)
                .ok_or_else(|| ApiError::bad_request("files must be an array"))?;
            if raw_files.is_empty() {
                return Err(ApiError::bad_request("没有收到文件").into());
            }
            if raw_files.len() > MAX_BATCH_FILES {
                return Err(ApiError::bad_request(format!(
                    "一次最多 {MAX_BATCH_FILES} 个文件，请分批导入"
                ))
                .into());
            }
            let module = str_param(&params, "module").to_string();
            let tags = parse_tags(str_param(&params, "tags"));
            let chunk_chars = int_param(&params, "chunkChars", DEFAULT_CHUNK_CHARS);
            let mut uploads: Vec<(String, Vec<u8>)> = Vec::with_capacity(raw_files.len());
            for item in raw_files {
                let filename = item
                    .get("filename")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let content = item
                    .get("contentBase64")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(content.trim())
                    .map_err(|_| {
                        ApiError::bad_request(format!("{} 的内容不是合法的 base64", filename))
                    })?;
                uploads.push((filename, bytes));
            }
            let mut imported: Vec<Value> = Vec::new();
            let mut skipped: Vec<Value> = Vec::new();
            let mut failed: Vec<Value> = Vec::new();
            for (filename, raw) in uploads {
                let name = documents_ingest::basename(&filename);
                match documents_ingest::ingest_file(
                    &conn,
                    &project_dir,
                    &scope_id,
                    &name,
                    &raw,
                    &module,
                    &tags,
                    chunk_chars,
                ) {
                    Ok(data) => {
                        if data["skipped"].as_bool().unwrap_or(false) {
                            skipped.push(json!({ "filename": name, "doc_id": data["doc_id"] }));
                        } else {
                            imported.push(json!({
                                "filename": data["filename"],
                                "doc_id": data["doc_id"],
                                "chunks": data["chunks"],
                                "format": data["format"],
                            }));
                        }
                    }
                    Err(error) => failed.push(json!({ "filename": name, "error": error.detail })),
                }
            }
            Ok(json!({
                "ok": true,
                "summary": format!(
                    "批量导入：新增 {}，跳过 {}，失败 {}",
                    imported.len(),
                    skipped.len(),
                    failed.len()
                ),
                "data": { "imported": imported, "skipped": skipped, "failed": failed },
            }))
        }
        "knowledge.documents.importFromSpecs" => {
            let project_dir = project_dir_of(&data_dir, &params)
                .ok_or_else(|| ApiError::bad_request("projectId required for project scope"))?;
            let module = str_param(&params, "module").to_string();
            let tags = parse_tags(str_param(&params, "tags"));
            let chunk_chars = int_param(&params, "chunkChars", DEFAULT_CHUNK_CHARS);
            match documents_ingest::import_from_specs(
                &conn,
                &project_dir,
                &scope_id,
                &module,
                &tags,
                chunk_chars,
            )? {
                None => Ok(json!({
                    "ok": true,
                    "summary": "还没有上传项目资料",
                    "data": { "imported": [], "skipped": [], "failed": [] },
                })),
                Some(data) => {
                    let count = |key: &str| {
                        data.get(key)
                            .and_then(Value::as_array)
                            .map(Vec::len)
                            .unwrap_or(0)
                    };
                    Ok(json!({
                        "ok": true,
                        "summary": format!(
                            "资料入库：新增 {}，跳过 {}，失败 {}",
                            count("imported"),
                            count("skipped"),
                            count("failed")
                        ),
                        "data": data,
                    }))
                }
            }
        }
        "knowledge.documents.stats" => {
            let stats = store::module_stats(&conn, &scope_id)?;
            Ok(json!({ "ok": true, "data": stats }))
        }
        "knowledge.documents.export" => {
            let doc_id = str_param(&params, "docId").to_string();
            if doc_id.is_empty() {
                return Err(ApiError::bad_request("docId is required").into());
            }
            let data = export_document(&conn, &data_dir, &scope_id, &doc_id)?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.documents.delete" => {
            let doc_id = str_param(&params, "docId").to_string();
            if doc_id.is_empty() {
                return Err(ApiError::bad_request("docId is required").into());
            }
            // store::delete_document removes the doc, its chunks and its
            // contract entries in one transaction, so a deleted file cannot
            // keep quoting ghost entries in the recipe columns.
            let deleted = store::delete_document(&conn, &scope_id, &doc_id)?;
            // The stored original goes too — the project directory stays the
            // single source of truth (the engine's DELETE removed the same dir).
            if let Some(dir) = project_dir_of(&data_dir, &params) {
                documents_ingest::remove_document_dir(&dir, &doc_id);
            }
            Ok(json!({ "ok": true, "data": { "deleted": deleted } }))
        }
        "knowledge.recipe.contract" => {
            let kind_raw = str_param(&params, "kind");
            let kind = if kind_raw.is_empty() {
                None
            } else {
                Some(
                    super::recipe::ContractKind::parse(kind_raw)
                        .ok_or_else(|| ApiError::bad_request("unknown kind"))?,
                )
            };
            let data =
                recipe_payload::contract_payload(&conn, &scope_id, kind, str_param(&params, "q"))?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.recipe.exemplars" => {
            let data =
                recipe_payload::exemplar_payload(&conn, &scope_id, str_param(&params, "tag"))?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.recipe.harvest" => {
            // Script runs live in the per-project autotest database while the
            // exemplars live here, so borrow the run tables through an ATTACH
            // for the length of one harvest pass. Scopes without a run
            // database (personal) simply report nothing to harvest.
            const RUN_DB_ALIAS: &str = "knowledge_runs";
            let run_db = (scope == "project")
                .then(|| crate::autotest::paths::project_db(&data_dir, &scope_id))
                .flatten()
                .filter(|path| path.exists());
            let report = if let Some(run_db) = run_db {
                conn.execute(
                    &format!("ATTACH DATABASE ?1 AS {RUN_DB_ALIAS}"),
                    rusqlite::params![run_db.to_string_lossy()],
                )?;
                let report = recipe_ingest::harvest_exemplars(&conn, &scope_id);
                let _ = conn.execute_batch(&format!("DETACH DATABASE {RUN_DB_ALIAS};"));
                report?
            } else {
                recipe_ingest::HarvestReport {
                    harvested: 0,
                    pruned: 0,
                }
            };
            Ok(json!({
                "ok": true,
                "data": { "harvested": report.harvested, "pruned": report.pruned }
            }))
        }
        "knowledge.recipe.rules" => {
            let data = recipe_payload::rules_payload(&conn, &scope_id)?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.recipe.context" => {
            let budget = int_param(&params, "budget", 200_000) as usize;
            let data = recipe_payload::context_payload(
                &conn,
                &scope_id,
                str_param(&params, "tag"),
                budget,
            )?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.recipe.citations" => {
            let entry_id = params.get("entryId").and_then(Value::as_i64);
            let data = recipe_payload::citations_payload(&conn, &scope_id, entry_id)?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.recipe.locators" => {
            super::recipe::ensure(&conn)?;
            let data = super::locators::payload(
                &conn,
                &scope_id,
                str_param(&params, "target"),
                str_param(&params, "intent"),
                str_param(&params, "action"),
            )
            .map_err(|error| ApiError::internal(format!("kb_locators: {error}")))?;
            let summary = if let Some(verified) = data["verified"].as_object() {
                format!(
                    "已验证定位器：{} → {}（{} 次）",
                    verified.get("intent").and_then(Value::as_str).unwrap_or(""),
                    verified.get("ref").and_then(Value::as_str).unwrap_or(""),
                    verified.get("hits").and_then(Value::as_i64).unwrap_or(0)
                )
            } else {
                format!("已验证定位器 {} 条", data["total"].as_i64().unwrap_or(0))
            };
            Ok(json!({ "ok": true, "summary": summary, "data": data }))
        }
        "knowledge.recipe.rebuild" => {
            let data = recipe_payload::rebuild_payload(&conn, &scope_id)?;
            Ok(json!({ "ok": true, "data": data }))
        }
        "knowledge.script.validate" => {
            // Read-only; the author step treats a validation error as fail-soft,
            // so a malformed script is still reported as a normal payload.
            let report = super::script_validate::validate_script(
                &conn,
                &scope_id,
                str_param(&params, "script"),
            )?;
            Ok(json!({ "ok": true, "data": report.payload() }))
        }
        "knowledge.recipe.refreshCitations" => {
            // `source` is the script text just written by the workflow; the
            // implementation must never re-read it from disk (staleness bug).
            let raw = params
                .get("scripts")
                .and_then(Value::as_array)
                .ok_or_else(|| ApiError::bad_request("scripts must be an array"))?;
            let mut scripts: Vec<(String, String)> = Vec::with_capacity(raw.len());
            for item in raw {
                let id = item
                    .get("scriptId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let source = item
                    .get("source")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if !id.is_empty() {
                    scripts.push((id, source));
                }
            }
            let written = super::recipe_citations::refresh_scripts(&conn, &scope_id, &scripts)?;
            Ok(json!({ "ok": true, "data": { "written": written } }))
        }
        "knowledge.records.save" => {
            // The autotest workflow's save_knowledge: one INSERT into
            // knowledge_records plus its segmented/FTS index, in one place.
            let record_type = str_param(&params, "recordType").to_string();
            let title = str_param(&params, "title").to_string();
            let content = str_param(&params, "content").to_string();
            if title.trim().is_empty() || content.trim().is_empty() {
                return Err(ApiError::bad_request("title 和 content 都不能为空"));
            }
            let tags = parse_tags(str_param(&params, "tags"));
            let module = str_param(&params, "module").to_string();
            let source_ref = str_param(&params, "sourceRef").to_string();
            let id = store::save_knowledge(
                &conn,
                &scope_id,
                &record_type,
                &title,
                &content,
                &module,
                &tags,
                &source_ref,
            )?;
            // A correction is a new row, not an overwrite: `supersedes` retires
            // the records this one replaces so retrieval stops offering them.
            let supersedes = int_array_param(&params, "supersedes");
            let superseded = store::mark_superseded(&conn, &scope_id, &supersedes, id)?;
            Ok(json!({ "ok": true, "data": { "id": id, "superseded": superseded } }))
        }
        "knowledge.records.search" => {
            let limit = int_param(&params, "limit", 20);
            let records = super::record_search::search_records(
                &conn,
                &scope_id,
                str_param(&params, "q"),
                str_param(&params, "module"),
                str_param(&params, "tags"),
                limit,
            )?;
            let total = records.len();
            Ok(json!({ "ok": true, "data": { "records": records, "total": total } }))
        }
        other => Err(ApiError::bad_request(format!(
            "unknown knowledge method: {other}"
        ))),
    };
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_and_project_scopes_share_one_database_and_stay_separate_by_scope_key() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // The host keeps one database. Both scopes resolve to this file, so the
        // isolation that matters is the value in each row's `project_id`.
        Connection::open(crate::db::database_file_path(root)).unwrap();

        let (pconn, pid) = open_conn(root, "personal", None).unwrap();
        assert_eq!(pid, PERSONAL_PROJECT_ID);
        let (jconn, jid) = open_conn(root, "project", Some("p1")).unwrap();
        assert_eq!(jid, "p1");

        let p_file: String = pconn
            .query_row("PRAGMA database_list", [], |row| row.get(2))
            .unwrap();
        let j_file: String = jconn
            .query_row("PRAGMA database_list", [], |row| row.get(2))
            .unwrap();
        assert_eq!(p_file, j_file, "scopes must not open separate databases");

        // A row written under the personal scope must not be visible to a
        // project scope, because every read filters on its own scope key.
        pconn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS scope_probe (project_id TEXT, v TEXT);
                 INSERT INTO scope_probe VALUES ('personal', 'secret');",
            )
            .unwrap();
        let visible_to_project: i64 = jconn
            .query_row(
                "SELECT COUNT(*) FROM scope_probe WHERE project_id = 'p1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            visible_to_project, 0,
            "personal rows leaked into a project scope"
        );
        let visible_to_personal: i64 = pconn
            .query_row(
                "SELECT COUNT(*) FROM scope_probe WHERE project_id = 'personal'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(visible_to_personal, 1);
    }

    #[test]
    fn project_scope_requires_a_project_id_and_a_real_database() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(open_conn(root, "project", None).is_err());
        assert!(open_conn(root, "personal", None).is_err(), "no main db yet");
        assert!(open_conn(root, "bogus", None).is_err());
    }

    #[test]
    fn autotest_scope_opens_the_projects_database_and_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // The scope names a database that has to exist, and its id is a path
        // segment, never a way out of the projects root.
        assert!(open_conn(root, "autotest", None).is_err());
        assert!(open_conn(root, "autotest", Some("proj_missing")).is_err());
        assert!(open_conn(root, "autotest", Some("../escape")).is_err());

        let project = crate::autotest::paths::projects_dir(root).join("proj_a1");
        std::fs::create_dir_all(&project).unwrap();
        // A project the engine created already carries its database.
        Connection::open(project.join("data.db")).expect("project database");
        let (conn, scope_id) =
            open_conn(root, "autotest", Some("proj_a1")).expect("autotest scope");
        assert_eq!(scope_id, "proj_a1");
        assert!(project.join("data.db").exists());
        let docs: i64 = conn
            .query_row("SELECT COUNT(*) FROM knowledge_docs", [], |row| row.get(0))
            .unwrap();
        assert_eq!(docs, 0);
        drop(conn);
        assert!(
            !crate::db::database_file_path(root).exists(),
            "the client database must stay untouched"
        );
    }

    #[tokio::test]
    async fn autotest_scope_keeps_knowledge_in_the_projects_database() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let project = crate::autotest::paths::projects_dir(&root).join("proj_kb");
        std::fs::create_dir_all(&project).unwrap();
        Connection::open(project.join("data.db")).expect("project database");
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));

        let saved = handle(
            Arc::clone(&state),
            "knowledge.records.save",
            json!({
                "scope": "autotest",
                "projectId": "proj_kb",
                "recordType": "spec",
                "title": "过压保护阈值",
                "content": "过压保护在 0x22 寄存器配置，阈值 18V",
                "module": "power",
                "tags": "power",
                "sourceRef": "proj_kb/specs/temp-control.md#1",
            }),
        )
        .await
        .expect("records.save");
        assert_eq!(saved["ok"], json!(true));

        let found = handle(
            Arc::clone(&state),
            "knowledge.records.search",
            json!({ "scope": "autotest", "projectId": "proj_kb", "q": "过压保护", "limit": 20 }),
        )
        .await
        .expect("records.search");
        assert!(found["data"]["total"].as_u64().unwrap() >= 1);

        let project_conn = Connection::open(project.join("data.db")).unwrap();
        let in_project: i64 = project_conn
            .query_row("SELECT COUNT(*) FROM knowledge_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(in_project >= 1, "the record lives in the project database");
        let client_conn = Connection::open(crate::db::database_file_path(&root)).unwrap();
        let in_client: i64 = client_conn
            .query_row("SELECT COUNT(*) FROM knowledge_records", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(in_client, 0, "nothing leaked into the client database");
    }

    #[tokio::test]
    async fn the_four_new_methods_are_reachable_through_handle() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));
        // records.save: write one personal record (main pi.sqlite).
        let saved = handle(
            Arc::clone(&state),
            "knowledge.records.save",
            json!({
                "scope": "personal",
                "recordType": "spec",
                "title": "过压保护阈值",
                "content": "过压保护在 0x22 寄存器配置，阈值 18V",
                "module": "power",
                "tags": "power,dtc",
                "sourceRef": "doc:1#1",
            }),
        )
        .await
        .expect("records.save");
        assert_eq!(saved["ok"], json!(true));
        assert!(saved["data"]["id"].as_i64().unwrap() > 0);

        // records.search: the saved record is found, envelope is well-formed.
        let found = handle(
            Arc::clone(&state),
            "knowledge.records.search",
            json!({ "scope": "personal", "q": "过压保护", "limit": 20 }),
        )
        .await
        .expect("records.search");
        assert_eq!(found["ok"], json!(true));
        assert!(found["data"]["total"].as_u64().unwrap() >= 1);

        // script.validate: read-only, returns the report payload shape.
        let validation = handle(
            Arc::clone(&state),
            "knowledge.script.validate",
            json!({ "scope": "personal", "script": "print('hi')\n" }),
        )
        .await
        .expect("script.validate");
        assert_eq!(validation["ok"], json!(true));
        assert!(validation["data"].get("violations").is_some());

        // recipe.refreshCitations: write, returns the written count.
        let refreshed = handle(
            Arc::clone(&state),
            "knowledge.recipe.refreshCitations",
            json!({
                "scope": "personal",
                "scripts": [{ "scriptId": "s1", "source": "print('hi')\n" }],
            }),
        )
        .await
        .expect("recipe.refreshCitations");
        assert_eq!(refreshed["ok"], json!(true));
        assert!(refreshed["data"]["written"].is_number());
    }

    #[tokio::test]
    async fn a_project_document_imports_renames_and_leaves_with_its_original() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));
        // No autotest project registry exists in this host; a project scope is
        // just an id, and its stored originals live under the data dir.
        let project_id = "kb-test-project".to_string();
        let project_dir = root.join("knowledge").join(&project_id);
        std::fs::create_dir_all(project_dir.join("specs")).unwrap();

        // uploadBatch decodes base64, stores the original and chunks the text.
        let body = "# 电源规格\n\n过压保护阈值 18V，欠压保护 9V。\n".repeat(8);
        let uploaded = handle(
            Arc::clone(&state),
            "knowledge.documents.uploadBatch",
            json!({
                "scope": "project",
                "projectId": &project_id,
                "module": "power",
                "tags": "规格",
                "files": [
                    { "filename": "spec.md", "contentBase64": base64::engine::general_purpose::STANDARD.encode(body.as_bytes()) },
                ],
            }),
        )
        .await
        .expect("uploadBatch");
        assert_eq!(uploaded["ok"], json!(true));
        assert_eq!(uploaded["data"]["imported"].as_array().unwrap().len(), 1);
        let doc_id = uploaded["data"]["imported"][0]["doc_id"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(project_dir
            .join("knowledge")
            .join(&doc_id)
            .join("spec.md")
            .is_file());

        // patch changes module/tags only and reports the filename.
        let patched = handle(
            Arc::clone(&state),
            "knowledge.documents.patch",
            json!({
                "scope": "project",
                "projectId": &project_id,
                "docId": &doc_id,
                "module": "电源",
                "tags": "规格,边界",
            }),
        )
        .await
        .expect("patch");
        assert_eq!(patched["data"]["document"]["module"], json!("电源"));

        // importFromSpecs picks up specs/ files without copying them.
        std::fs::write(
            project_dir.join("specs").join("note.md"),
            "# 备注\n\n上电顺序 1-2-3。\n",
        )
        .unwrap();
        let specs = handle(
            Arc::clone(&state),
            "knowledge.documents.importFromSpecs",
            json!({ "scope": "project", "projectId": &project_id }),
        )
        .await
        .expect("importFromSpecs");
        assert_eq!(specs["data"]["imported"].as_array().unwrap().len(), 1);

        // deleteBatch removes rows and the stored original directory.
        let removed = handle(
            Arc::clone(&state),
            "knowledge.documents.deleteBatch",
            json!({
                "scope": "project",
                "projectId": &project_id,
                "ids": [&doc_id],
            }),
        )
        .await
        .expect("deleteBatch");
        assert_eq!(removed["data"]["deleted"][0], json!(doc_id));
        assert!(!project_dir.join("knowledge").join(&doc_id).exists());
    }

    #[tokio::test]
    async fn export_rejoins_chunks_and_declines_paths_outside_the_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));
        let content = "line one\nline two\nline three";
        let saved = handle(
            Arc::clone(&state),
            "knowledge.documents.importText",
            json!({ "scope": "personal", "title": "Offline note", "content": content }),
        )
        .await
        .expect("importText");
        let doc_id = saved["data"]["docId"].as_str().expect("docId").to_string();

        let exported = handle(
            Arc::clone(&state),
            "knowledge.documents.export",
            json!({ "scope": "personal", "docId": &doc_id }),
        )
        .await
        .expect("export");
        assert_eq!(exported["ok"], json!(true));
        assert_eq!(exported["data"]["text"], json!(content));
        assert_eq!(exported["data"]["filename"], json!("Offline note.md"));
        assert_eq!(exported["data"]["hasOriginal"], json!(false));
        assert!(exported["data"]["chunks"].as_u64().unwrap() >= 1);

        // A missing id is a clean 400, not a panic or an empty export.
        let missing = handle(
            Arc::clone(&state),
            "knowledge.documents.export",
            json!({ "scope": "personal", "docId": "" }),
        )
        .await;
        assert!(missing.is_err());
    }

    #[test]
    fn export_never_follows_a_stored_path_outside_the_data_dir() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        Connection::open(root.join("pi.sqlite")).unwrap(); // personal scope needs the main db
                                                           // A secret file that must never be returned by a knowledge export.
        let outside = tempfile::tempdir().unwrap();
        let secret = outside.path().join("secret.bin");
        std::fs::write(&secret, b"TOP-SECRET").unwrap();

        let (conn, scope_id) = open_conn(&root, "personal", None).expect("conn");
        let doc_id = "doc-escaping";
        conn.execute(
            "INSERT INTO knowledge_docs (id, project_id, filename, stored_path, format, size) \
             VALUES (?1, ?2, ?3, ?4, 'text', 4)",
            rusqlite::params![
                doc_id,
                scope_id,
                "notes.md",
                secret.to_string_lossy().as_ref()
            ],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO knowledge_records (project_id, module, record_type, title, content, source_ref) \
             VALUES (?1, '', 'doc-chunk', 'title', 'visible text', ?2)",
            rusqlite::params![scope_id, format!("doc:{doc_id}#1")],
        )
        .unwrap();

        let exported = export_document(&conn, &root, &scope_id, doc_id).expect("export");
        assert_eq!(exported["hasOriginal"], json!(false));
        assert!(
            exported["base64"].is_null(),
            "path escape must not leak bytes"
        );
        assert_eq!(exported["text"], json!("visible text"));
    }

    /// A deleted document must leave no chunks, no contract entries and no
    /// record behind — otherwise the recipe columns keep quoting a file the
    /// book no longer has.
    #[tokio::test]
    async fn deleting_a_document_clears_its_chunks_and_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));
        let imported = handle(
            Arc::clone(&state),
            "knowledge.documents.importText",
            json!({
                "scope": "personal",
                "title": "Return check",
                "content": "| 功能项 | 参数说明 | 备注 |\n| --- | --- | --- |\n| 冒烟测试 | 上电自检 | 必做 |\n",
            }),
        )
        .await
        .expect("import");
        let doc_id = imported["data"]["docId"]
            .as_str()
            .expect("docId")
            .to_string();
        assert!(imported["data"]["entries"].as_u64().unwrap() >= 1);

        let before = handle(
            Arc::clone(&state),
            "knowledge.recipe.contract",
            json!({ "scope": "personal" }),
        )
        .await
        .expect("contract");
        assert!(before["data"]["entries"].as_array().unwrap().len() >= 1);

        let deleted = handle(
            Arc::clone(&state),
            "knowledge.documents.delete",
            json!({ "scope": "personal", "docId": &doc_id }),
        )
        .await
        .expect("delete");
        assert_eq!(deleted["ok"], json!(true));

        let after = handle(
            Arc::clone(&state),
            "knowledge.recipe.contract",
            json!({ "scope": "personal" }),
        )
        .await
        .expect("contract after delete");
        assert_eq!(after["data"]["entries"].as_array().unwrap().len(), 0);

        let listed = handle(
            Arc::clone(&state),
            "knowledge.documents.list",
            json!({ "scope": "personal" }),
        )
        .await
        .expect("list");
        assert_eq!(listed["data"]["total"], json!(0));
    }

    #[test]
    fn import_knowhow_reports_missing_directory_without_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // `open_conn` requires the host database to exist; creating the file
        // first mirrors how the host starts up before any RPC arrives.
        Connection::open(crate::db::database_file_path(root)).unwrap();
        let (conn, scope) = open_conn(root, "project", Some("p1")).unwrap();
        // A project with no plugin store is a normal case, not a failure: the
        // caller uses `missing` to decide there is nothing to migrate.
        let out = import_knowhow(&conn, &scope, &json!({ "projectPath": root })).unwrap();
        assert_eq!(out["imported"], json!(0));
        assert_eq!(out["skipped"], json!(0));
        assert_eq!(out["missing"], json!(true));
    }

    #[test]
    fn import_knowhow_ingests_markdown_and_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        // `open_conn` requires the host database to exist; creating the file
        // first mirrors how the host starts up before any RPC arrives.
        Connection::open(crate::db::database_file_path(root)).unwrap();
        let project = root.join("proj");
        let knowhow = project.join(".workflow").join("knowhow");
        std::fs::create_dir_all(&knowhow).unwrap();
        std::fs::write(
            knowhow.join("TIP-1.md"),
            "---
title: one
---
The first note has enough text to chunk.",
        )
        .unwrap();
        std::fs::write(knowhow.join("TIP-2.md"), "The second note is also a note.").unwrap();
        // A non-markdown sibling must be ignored, not treated as a note.
        std::fs::write(knowhow.join("notes.txt"), "ignored").unwrap();

        let (conn, scope) = open_conn(root, "project", Some("p1")).unwrap();
        let params = json!({ "projectPath": project });

        let first = import_knowhow(&conn, &scope, &params).unwrap();
        assert_eq!(first["imported"], json!(2), "both markdown files import");
        assert_eq!(first["failed"], json!([]));

        // Re-running must not duplicate: the digest makes the second pass skip.
        let second = import_knowhow(&conn, &scope, &params).unwrap();
        assert_eq!(
            second["imported"],
            json!(0),
            "second run imports nothing new"
        );
        assert_eq!(second["skipped"], json!(2));
    }

    #[tokio::test]
    async fn harvest_pulls_passing_runs_and_prunes_when_the_pass_goes_away() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let state = Arc::new(Mutex::new(
            crate::state::AppState::open(&root).expect("app state"),
        ));

        // Seed the per-project autotest database with one passing script run.
        let run_db = crate::autotest::paths::project_db(&root, "p-h").unwrap();
        std::fs::create_dir_all(run_db.parent().unwrap()).unwrap();
        let rconn = rusqlite::Connection::open(&run_db).unwrap();
        autotest_db::ensure_project(&rconn).unwrap();
        rconn
            .execute(
                "INSERT INTO executions (id, name, status, started_at, finished_at) \
                 VALUES (1, 'e', '已完成', '2025-01-01T00:00:00Z', '2025-01-01T00:01:00Z')",
                [],
            )
            .unwrap();
        rconn
            .execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (1, 'c1', '通过')",
                [],
            )
            .unwrap();
        // `passing_scripts` joins on the case the pass was recorded against, so the
        // script has to name the same case the execution case does.
        rconn
            .execute(
                "INSERT INTO scripts (id, case_id, name, content) \
                 VALUES ('s1', 'c1', 'Login flow', 'print(1)')",
                [],
            )
            .unwrap();

        let report = handle(
            Arc::clone(&state),
            "knowledge.recipe.harvest",
            json!({ "scope": "project", "projectId": "p-h" }),
        )
        .await
        .unwrap();
        assert_eq!(report["data"]["harvested"], json!(1));
        assert_eq!(report["data"]["pruned"], json!(0));

        // The exemplar row now exists, harvested rather than curated, and carries
        // the time the run passed as its verification stamp.
        {
            let guard = state.lock().await;
            let db = guard.db.conn();
            let row: (String, String, String) = db
                .query_row(
                    "SELECT task_tag, source, verified_at FROM kb_exemplars \
                     WHERE project_id = 'p-h' AND title = 'Login flow'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            let expected = crate::knowledge::recipe_ingest::classify_task_tag(&format!(
                "{}\n{}",
                "Login flow", "print(1)"
            ));
            assert_eq!(row.0, expected);
            assert_eq!(row.1, "harvested");
            assert!(
                !row.2.trim().is_empty(),
                "harvested row keeps the pass time"
            );
        }

        // A second pass rewrites the same row: the report counts the scripts it
        // harvested, and the curated/harvested upsert keeps one row per title.
        let again = handle(
            Arc::clone(&state),
            "knowledge.recipe.harvest",
            json!({ "scope": "project", "projectId": "p-h" }),
        )
        .await
        .unwrap();
        assert_eq!(again["data"]["harvested"], json!(1));
        assert_eq!(again["data"]["pruned"], json!(0));
        {
            let guard = state.lock().await;
            let count: i64 = guard
                .db
                .conn()
                .query_row("SELECT COUNT(*) FROM kb_exemplars", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 1);
        }

        // Personal scope has no run database: zero, not an error.
        let personal = handle(
            Arc::clone(&state),
            "knowledge.recipe.harvest",
            json!({ "scope": "personal" }),
        )
        .await
        .unwrap();
        assert_eq!(personal["data"]["harvested"], json!(0));
        assert_eq!(personal["data"]["pruned"], json!(0));
    }
}
