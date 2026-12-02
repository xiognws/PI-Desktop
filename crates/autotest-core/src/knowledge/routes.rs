//! Knowledge HTTP routes — mounted at `/api/projects/{project_id}/knowledge`.
//!
//! Ported from `autotest/api/knowledge_routes.py`. `POST /documents` takes a
//! file, `POST /documents/text` takes pasted text, and both go through one
//! pipeline: extract → chunk → write `knowledge_records`. The original file
//! lands in `<project>/knowledge/<doc_id>/<filename>` and is deleted with the
//! document, so the project directory stays the single source of truth.
//!
//! Every response is `{ok, summary, data}` shaped exactly as the FastAPI routes
//! built it, because the workbench renders `summary` verbatim.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{Multipart, Path as UrlPath, Query, State};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};

use super::text::char_len;
use super::{chunk, extract, recipe_ingest, sha256, store};
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::project;
use crate::state::AppState;

const DEFAULT_CHUNK_CHARS: i64 = 1200;
const MAX_TEXT_CHARS: usize = 3_000_000;
const MAX_BATCH_FILES: usize = 50;

pub fn build() -> Router<Arc<AppState>> {
    Router::new()
        .route(
            "/api/projects/:project_id/knowledge/documents",
            get(list_documents).post(upload_document),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/batch",
            post(upload_batch),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/text",
            post(upload_text),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/from-specs",
            post(import_from_specs),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/stats",
            get(document_stats),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/delete-batch",
            post(delete_batch),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/:doc_id",
            patch(patch_document).delete(delete_document),
        )
        .route(
            "/api/projects/:project_id/knowledge/documents/:doc_id/chunks",
            get(list_chunks),
        )
        // Additive: the recipe book's read and rebuild routes. No existing
        // route or response shape moved to make room.
        .merge(super::recipe_routes::build())
}

/// The project directory and its database, with the knowledge tables present.
///
/// `pub(super)` because the recipe routes read and rebuild the same project and
/// must not open a second copy of this logic (or a second connection policy).
pub(super) struct ProjectContext {
    pub(super) dir: PathBuf,
    pub(super) conn: Connection,
}

pub(super) fn open_project(state: &AppState, project_id: &str) -> ApiResult<ProjectContext> {
    let paths = state.paths();
    let dir = project::require_project(&paths.workspace, project_id)?;
    let db_path = paths.project_db(project_id)?;
    let conn = if db_path.exists() {
        db::open(&db_path)?
    } else {
        db::ensure_project_db(&dir)?
    };
    store::ensure_knowledge_tables(&conn)?;
    Ok(ProjectContext { dir, conn })
}

/// `Path(filename).name`: the last path segment on either separator, because the
/// browser sends whatever the user picked and that may include a directory.
fn basename(filename: &str) -> String {
    filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(filename)
        .to_string()
}

/// `Path(filename).stem`.
fn file_stem(filename: &str) -> String {
    match filename.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_string(),
        _ => filename.to_string(),
    }
}

fn parse_tags(raw: &str) -> Vec<String> {
    raw.replace('，', ",")
        .split(',')
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty())
        .collect()
}

fn new_doc_id() -> String {
    format!("doc-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

fn not_found_document(doc_id: &str) -> ApiError {
    ApiError::not_found(format!("文档不存在: {doc_id}"))
}

fn form_int(raw: &str, field: &str) -> ApiResult<i64> {
    raw.trim()
        .parse::<i64>()
        .map_err(|_| ApiError::bad_request(format!("{field} 必须是整数")))
}

fn query_int(query: &HashMap<String, String>, field: &str, default: i64) -> ApiResult<i64> {
    match query.get(field) {
        Some(raw) => form_int(raw, field),
        None => Ok(default),
    }
}

fn body_int(body: &Value, field: &str, default: i64) -> i64 {
    match body.get(field) {
        Some(Value::Number(number)) => number.as_i64().unwrap_or(default),
        Some(Value::String(raw)) => raw.trim().parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn body_str<'a>(body: &'a Value, field: &str) -> &'a str {
    body.get(field).and_then(Value::as_str).unwrap_or("")
}

struct StoreText<'a> {
    title: &'a str,
    body: &'a str,
    module: &'a str,
    tags: &'a [String],
    chunk_chars: i64,
    filename: &'a str,
    stored_path: &'a str,
    file_format: &'a str,
    size: i64,
    doc_id: &'a str,
    sha256: &'a str,
}

/// Shared tail of every import: chunk, dedupe by digest, write rows.
fn store_text(
    context: &ProjectContext,
    project_id: &str,
    input: StoreText<'_>,
) -> ApiResult<Value> {
    let chunks = chunk::chunk_text(input.body, input.chunk_chars).map_err(ApiError::bad_request)?;
    if chunks.is_empty() {
        return Err(ApiError::bad_request(
            "切分结果为空，文件里没有可入库的文本",
        ));
    }
    let chars = char_len(input.body);

    if let Some(existing) = store::find_document_by_sha(&context.conn, project_id, input.sha256)? {
        // A skip still rebuilds. The document is already in the database, so its
        // contract entries must be too — including for a document imported
        // before this step existed, which is exactly the state that left the
        // recipe book empty while the knowledge base looked fine.
        rebuild_recipe(&context.conn, project_id, &existing.doc_id)?;
        return Ok(json!({
            "doc_id": existing.doc_id,
            "filename": existing.filename,
            "format": existing.format,
            "chunks": existing.chunks,
            "chars": chars,
            "skipped": true,
        }));
    }

    let filename = if input.filename.is_empty() {
        format!("{}.md", input.title)
    } else {
        input.filename.to_string()
    };
    // A revised file arrives under a new `doc_id`, so the copy it replaces has to
    // go here — after its chunks exist, the two are indistinguishable documents.
    let replaced = replace_same_name_documents(
        &context.conn,
        &context.dir,
        project_id,
        &filename,
        input.sha256,
    )?;
    if replaced > 0 {
        tracing::info!(filename, replaced, "replaced same-named document");
    }
    let pairs: Vec<(String, String)> = chunks
        .iter()
        .map(|item| {
            let title = if item.title.is_empty() {
                input.title.to_string()
            } else {
                item.title.clone()
            };
            (title, item.content.clone())
        })
        .collect();
    store::save_document(
        &context.conn,
        store::NewDocument {
            project_id,
            filename: &filename,
            stored_path: input.stored_path,
            file_format: input.file_format,
            size: input.size,
            module: input.module,
            tags: input.tags,
            truncated: chars >= MAX_TEXT_CHARS,
            chunks: &pairs,
            doc_id: input.doc_id,
            sha256: input.sha256,
        },
    )?;

    // The recipe book is fed by the same import. Without this call the document
    // and its chunks exist and the author step quotes nothing: the gap that made
    // `rebuild_document` reachable only from tests.
    rebuild_recipe(&context.conn, project_id, input.doc_id)?;

    Ok(json!({
        "doc_id": input.doc_id,
        "filename": filename,
        "format": input.file_format,
        "chunks": chunks.len(),
        "chars": chars,
        "skipped": false,
    }))
}

/// Delete earlier copies of a document that carry the same file name, and return
/// how many were removed.
///
/// The knowledge base is content-addressed: a revised file arrives under a new
/// `doc_id`, so without this the old and the new copy sit beside each other and
/// both feed the contract — the author step then quotes two versions of one
/// requirement and no reader can tell which is current. The import path is the
/// only place that can tell "replacement" from "a second document", because it is
/// the only place that sees the file name and the digest together.
///
/// Only the same project and the same exact name is touched, and only when the
/// digest differs: an identical file never gets here, it takes the skip branch
/// above. The entries go with the document — [`store::delete_document`] deletes
/// them in the same transaction as the chunks.
fn replace_same_name_documents(
    conn: &Connection,
    project_dir: &Path,
    project_id: &str,
    filename: &str,
    sha256: &str,
) -> ApiResult<usize> {
    let ids: Vec<String> = {
        let mut statement = conn.prepare(
            "SELECT id FROM knowledge_docs WHERE project_id = ?1 AND filename = ?2 \
             AND COALESCE(sha256, '') <> ?3",
        )?;
        let rows = statement.query_map(
            rusqlite::params![project_id, filename, sha256],
            |row| row.get::<_, String>(0),
        )?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for doc_id in &ids {
        store::delete_document(conn, project_id, doc_id)?;
        remove_document_dir(project_dir, doc_id);
    }
    Ok(ids.len())
}

/// Rebuild one document's contract entries as part of its import.
///
/// The report is logged rather than returned: the import response shape is part
/// of the workbench contract and may not grow a field for this. `POST
/// /recipe/rebuild` reports the same numbers for every document when a caller
/// wants them.
fn rebuild_recipe(conn: &Connection, project_id: &str, doc_id: &str) -> ApiResult<()> {
    let report = recipe_ingest::rebuild_document(conn, project_id, doc_id)?;
    tracing::debug!(
        doc_id,
        deleted = report.deleted,
        inserted = report.inserted,
        "recipe entries rebuilt"
    );
    Ok(())
}

/// One file's full pipeline: validate → extract → dedupe → store the original →
/// chunk into the database. Single upload and batch share it.
fn ingest_file(
    state: &AppState,
    project_id: &str,
    filename: &str,
    raw: &[u8],
    module: &str,
    tags: &str,
    chunk_chars: i64,
) -> ApiResult<Value> {
    let filename = basename(filename);
    if filename.is_empty() {
        return Err(ApiError::bad_request("文件名为空"));
    }
    if !extract::is_supported(&filename) {
        let suffix = extract::suffix_of(&filename);
        let shown = if suffix.is_empty() {
            "(无扩展名)".to_string()
        } else {
            suffix
        };
        return Err(ApiError::bad_request(format!("不支持的文件类型 {shown}")));
    }
    let extracted = extract::extract_text(&filename, raw).map_err(ApiError::bad_request)?;
    let digest = sha256::hex_digest(raw);

    let context = open_project(state, project_id)?;
    if let Some(existing) = store::find_document_by_sha(&context.conn, project_id, &digest)? {
        // Same reason as the skip branch in `store_text`: an already-imported
        // document gets its recipe entries on any retry.
        rebuild_recipe(&context.conn, project_id, &existing.doc_id)?;
        return Ok(json!({
            "doc_id": existing.doc_id,
            "filename": existing.filename,
            "format": existing.format,
            "chunks": existing.chunks,
            "chars": char_len(&extracted.text),
            "truncated": extracted.truncated,
            "skipped": true,
        }));
    }

    let doc_id = new_doc_id();
    let doc_dir = context.dir.join("knowledge").join(&doc_id);
    std::fs::create_dir_all(&doc_dir)?;
    let stored = doc_dir.join(&filename);
    std::fs::write(&stored, raw)?;

    let parsed_tags = parse_tags(tags);
    let title = file_stem(&filename);
    let stored_path = stored.to_string_lossy().to_string();
    let mut result = store_text(
        &context,
        project_id,
        StoreText {
            title: &title,
            body: &extracted.text,
            module,
            tags: &parsed_tags,
            chunk_chars,
            filename: &filename,
            stored_path: &stored_path,
            file_format: &extracted.format,
            size: raw.len() as i64,
            doc_id: &doc_id,
            sha256: &digest,
        },
    )?;
    if let Value::Object(map) = &mut result {
        map.insert("truncated".to_string(), Value::from(extracted.truncated));
    }
    Ok(result)
}

/// `POST /documents` — multipart upload of one file.
pub async fn upload_document(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    mut multipart: Multipart,
) -> ApiResult<Json<Value>> {
    let mut uploaded: Option<(String, Vec<u8>)> = None;
    let mut module = String::new();
    let mut tags = String::new();
    let mut chunk_chars = DEFAULT_CHUNK_CHARS;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| ApiError::bad_request(error.to_string()))?
    {
        let name = field.name().unwrap_or_default().to_string();
        match name.as_str() {
            "file" => {
                let filename = field.file_name().unwrap_or_default().to_string();
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|error| ApiError::bad_request(error.to_string()))?;
                uploaded = Some((filename, bytes.to_vec()));
            }
            "module" => module = field.text().await.unwrap_or_default(),
            "tags" => tags = field.text().await.unwrap_or_default(),
            "chunk_chars" => {
                let raw = field.text().await.unwrap_or_default();
                chunk_chars = form_int(&raw, "chunk_chars")?;
            }
            _ => {}
        }
    }

    let Some((filename, raw)) = uploaded else {
        return Err(ApiError::bad_request("没有收到文件"));
    };
    let data = ingest_file(
        &state,
        &project_id,
        &filename,
        &raw,
        &module,
        &tags,
        chunk_chars,
    )?;
    let summary = if data["skipped"].as_bool().unwrap_or(false) {
        format!(
            "{} 与已导入的 {} 内容相同，跳过",
            basename(&filename),
            data["filename"].as_str().unwrap_or("")
        )
    } else {
        format!(
            "{} 已切分为 {} 条",
            data["filename"].as_str().unwrap_or(""),
            data["chunks"].as_i64().unwrap_or(0)
        )
    };
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": data }),
    ))
}

/// `POST /documents/batch` — mixed formats, one failure does not stop the rest.
pub async fn upload_batch(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    mut multipart: Multipart,
) -> ApiResult<Json<Value>> {
    let mut uploads: Vec<(String, Vec<u8>)> = Vec::new();
    let mut module = String::new();
    let mut tags = String::new();
    let mut chunk_chars = DEFAULT_CHUNK_CHARS;

    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| ApiError::bad_request(error.to_string()))?
    {
        let name = field.name().unwrap_or_default().to_string();
        match name.as_str() {
            "files" | "file" => {
                let filename = field.file_name().unwrap_or_default().to_string();
                let bytes = field
                    .bytes()
                    .await
                    .map_err(|error| ApiError::bad_request(error.to_string()))?;
                uploads.push((filename, bytes.to_vec()));
            }
            "module" => module = field.text().await.unwrap_or_default(),
            "tags" => tags = field.text().await.unwrap_or_default(),
            "chunk_chars" => {
                let raw = field.text().await.unwrap_or_default();
                chunk_chars = form_int(&raw, "chunk_chars")?;
            }
            _ => {}
        }
    }

    if uploads.is_empty() {
        return Err(ApiError::bad_request("没有收到文件"));
    }
    if uploads.len() > MAX_BATCH_FILES {
        return Err(ApiError::bad_request(format!(
            "一次最多 {MAX_BATCH_FILES} 个文件，请分批导入"
        )));
    }

    let mut imported: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for (filename, raw) in uploads {
        let name = basename(&filename);
        match ingest_file(
            &state,
            &project_id,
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

    Ok(Json(json!({
        "ok": true,
        "summary": format!(
            "批量导入：新增 {}，跳过 {}，失败 {}",
            imported.len(),
            skipped.len(),
            failed.len()
        ),
        "data": { "imported": imported, "skipped": skipped, "failed": failed },
    })))
}

/// `POST /documents/text` — paste a paragraph (a meeting decision, a trap).
pub async fn upload_text(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let title = body_str(&body, "title").trim().to_string();
    let content = body_str(&body, "content").trim().to_string();
    if title.is_empty() || content.is_empty() {
        return Err(ApiError::bad_request("title 与 content 都不能为空"));
    }
    if char_len(&content) > MAX_TEXT_CHARS {
        return Err(ApiError::bad_request(format!(
            "单条文本超过 {MAX_TEXT_CHARS} 字符"
        )));
    }

    let context = open_project(&state, &project_id)?;
    let digest = sha256::hex_digest(format!("text:{content}").as_bytes());
    let tags = parse_tags(body_str(&body, "tags"));
    let doc_id = new_doc_id();
    let result = store_text(
        &context,
        &project_id,
        StoreText {
            title: &title,
            body: &content,
            module: body_str(&body, "module"),
            tags: &tags,
            chunk_chars: body_int(&body, "chunk_chars", DEFAULT_CHUNK_CHARS),
            filename: "",
            stored_path: "",
            file_format: "text",
            size: 0,
            doc_id: &doc_id,
            sha256: &digest,
        },
    )?;

    let summary = if result["skipped"].as_bool().unwrap_or(false) {
        format!(
            "与已入库的 {} 内容相同，跳过",
            result["filename"].as_str().unwrap_or("")
        )
    } else {
        format!(
            "「{title}」已切分为 {} 条",
            result["chunks"].as_i64().unwrap_or(0)
        )
    };
    Ok(Json(
        json!({ "ok": true, "summary": summary, "data": result }),
    ))
}

/// `GET /documents`
pub async fn list_documents(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let documents = store::list_documents(&context.conn, &project_id)?;
    let total = documents.len();
    Ok(Json(json!({
        "ok": true,
        "data": { "documents": documents, "total": total },
    })))
}

/// `POST /documents/from-specs` — chunk the project's own `specs/` directory.
/// Those files already live in the project, so `stored_path` points at the
/// original instead of at a copy.
pub async fn import_from_specs(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let specs_dir = context.dir.join("specs");
    if !specs_dir.is_dir() {
        return Ok(Json(json!({
            "ok": true,
            "summary": "还没有上传项目资料",
            "data": { "imported": [], "skipped": [], "failed": [] },
        })));
    }

    let mut entries: Vec<PathBuf> = std::fs::read_dir(&specs_dir)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    entries.sort();

    let module = body_str(&body, "module").to_string();
    let tags = parse_tags(body_str(&body, "tags"));
    let chunk_chars = body_int(&body, "chunk_chars", DEFAULT_CHUNK_CHARS);

    let mut imported: Vec<Value> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    for path in entries {
        if !path.is_file() {
            continue;
        }
        let Some(name) = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
        else {
            continue;
        };
        if !extract::is_supported(&name) {
            continue;
        }
        let outcome = (|| -> ApiResult<Value> {
            let raw = std::fs::read(&path)?;
            let extracted = extract::extract_text(&name, &raw).map_err(ApiError::bad_request)?;
            let digest = sha256::hex_digest(&raw);
            let doc_id = new_doc_id();
            let title = file_stem(&name);
            let stored_path = path.to_string_lossy().to_string();
            store_text(
                &context,
                &project_id,
                StoreText {
                    title: &title,
                    body: &extracted.text,
                    module: &module,
                    tags: &tags,
                    chunk_chars,
                    filename: &name,
                    stored_path: &stored_path,
                    file_format: &extracted.format,
                    size: raw.len() as i64,
                    doc_id: &doc_id,
                    sha256: &digest,
                },
            )
        })();
        match outcome {
            Ok(result) => {
                if result["skipped"].as_bool().unwrap_or(false) {
                    skipped.push(name);
                } else {
                    imported.push(json!({
                        "filename": name,
                        "chunks": result["chunks"],
                        "format": result["format"],
                    }));
                }
            }
            Err(error) => failed.push(json!({ "filename": name, "error": error.detail })),
        }
    }

    Ok(Json(json!({
        "ok": true,
        "summary": format!(
            "资料入库：新增 {}，跳过 {}，失败 {}",
            imported.len(),
            skipped.len(),
            failed.len()
        ),
        "data": { "imported": imported, "skipped": skipped, "failed": failed },
    })))
}

/// `GET /documents/{doc_id}/chunks`
pub async fn list_chunks(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, doc_id)): UrlPath<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let limit = query_int(&query, "limit", 20)?;
    let offset = query_int(&query, "offset", 0)?;

    let context = open_project(&state, &project_id)?;
    let document = store::get_document(&context.conn, &project_id, &doc_id)?
        .ok_or_else(|| not_found_document(&doc_id))?;
    let page = store::list_document_chunks(&context.conn, &project_id, &doc_id, limit, offset)?;

    let total = page["total"].as_i64().unwrap_or(0);
    let on_page = page["chunks"].as_array().map(Vec::len).unwrap_or(0);
    let filename = document
        .get("filename")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut data = serde_json::Map::new();
    data.insert("document".to_string(), document);
    if let Value::Object(rest) = page {
        for (key, value) in rest {
            data.insert(key, value);
        }
    }
    Ok(Json(json!({
        "ok": true,
        "summary": format!("{filename} 共 {total} 条切分，本页 {on_page} 条"),
        "data": Value::Object(data),
    })))
}

/// `GET /documents/stats`
pub async fn document_stats(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let stats = store::module_stats(&context.conn, &project_id)?;
    Ok(Json(json!({ "ok": true, "data": stats })))
}

/// `PATCH /documents/{doc_id}` — module/tags only; chunks and search rows stay.
pub async fn patch_document(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, doc_id)): UrlPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let module = body.get("module").and_then(Value::as_str);
    let tags = body.get("tags").and_then(Value::as_str);

    let context = open_project(&state, &project_id)?;
    let updated = store::update_document(&context.conn, &project_id, &doc_id, module, tags)?
        .ok_or_else(|| not_found_document(&doc_id))?;
    Ok(Json(json!({
        "ok": true,
        "summary": format!("已更新 {}", updated["filename"].as_str().unwrap_or("")),
        "data": { "document": updated },
    })))
}

fn remove_document_dir(project_dir: &Path, doc_id: &str) {
    // Only a generated document directory is removed: the id is a path segment,
    // so an id from the request must never reach a directory that is not its own.
    if !doc_id.starts_with("doc-") {
        return;
    }
    let knowledge_dir = project_dir.join("knowledge");
    let doc_dir = knowledge_dir.join(doc_id);
    let (Ok(resolved_doc), Ok(resolved_knowledge)) =
        (doc_dir.canonicalize(), knowledge_dir.canonicalize())
    else {
        return;
    };
    if resolved_doc.parent() == Some(resolved_knowledge.as_path()) && resolved_doc.is_dir() {
        let _ = std::fs::remove_dir_all(&resolved_doc);
    }
}

/// `POST /documents/delete-batch` — each id goes through the single delete path,
/// so a document's file, chunks and row are removed together or not at all.
pub async fn delete_batch(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ids: Vec<String> = body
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

    let context = open_project(&state, &project_id)?;
    let mut deleted: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut chunks = 0i64;
    for doc_id in ids {
        match store::get_document(&context.conn, &project_id, &doc_id) {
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
        match store::delete_document(&context.conn, &project_id, &doc_id) {
            Ok(count) => {
                chunks += count;
                remove_document_dir(&context.dir, &doc_id);
                deleted.push(doc_id);
            }
            Err(error) => failed.push(json!({ "doc_id": doc_id, "reason": error.detail })),
        }
    }

    let mut summary = format!("已删除 {} 份文档（{} 条切分）", deleted.len(), chunks);
    if !failed.is_empty() {
        summary.push_str(&format!("，{} 份失败", failed.len()));
    }
    Ok(Json(json!({
        "ok": true,
        "summary": summary,
        "data": { "deleted": deleted, "failed": failed, "deleted_chunks": chunks },
    })))
}

/// `DELETE /documents/{doc_id}` — deleting an unknown id removes nothing and
/// still answers 200 with 0, exactly as the Python route did.
pub async fn delete_document(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, doc_id)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    let context = open_project(&state, &project_id)?;
    let deleted = store::delete_document(&context.conn, &project_id, &doc_id)?;
    remove_document_dir(&context.dir, &doc_id);
    Ok(Json(json!({
        "ok": true,
        "summary": format!("已删除 {deleted} 条切分记录"),
        "data": { "doc_id": doc_id, "deleted_chunks": deleted },
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::recipe::{self, ContractFilter, ContractKind};

    fn memory_project() -> ProjectContext {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        store::ensure_knowledge_tables(&conn).expect("knowledge tables");
        ProjectContext {
            dir: PathBuf::from("."),
            conn,
        }
    }

    const BODY: &str = "\
## 接口说明

| 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- |
| timeout_ms | int | 1~5000 | 应答超时，默认 500 |

DID 0xF190 读取 VIN，返回 17 字节 ASCII。
";

    fn store(context: &ProjectContext, sha: &str) -> Value {
        store_text(
            context,
            "p1",
            StoreText {
                title: "需求",
                body: BODY,
                module: "",
                tags: &[],
                chunk_chars: DEFAULT_CHUNK_CHARS,
                filename: "需求.docx",
                stored_path: "",
                file_format: "docx",
                size: BODY.len() as i64,
                doc_id: "doc-import",
                sha256: sha,
            },
        )
        .expect("store text")
    }

    #[test]
    fn importing_a_document_fills_its_contract_entries() {
        let context = memory_project();
        let stored = store(&context, "sha-1");
        assert_eq!(stored["skipped"], json!(false));

        let entries = recipe::list_contract(&context.conn, "p1", &ContractFilter::default())
            .expect("entries");
        assert!(
            !entries.is_empty(),
            "the import path must feed the recipe book, not just the chunks: {stored}"
        );
        assert!(
            entries.iter().any(|entry| entry.kind == ContractKind::Param
                && entry.name == "timeout_ms"
                && entry.params[0]["range"] == json!("1~5000")),
            "the table row survives as a spanned entry: {entries:?}"
        );
        assert!(
            entries.iter().any(|entry| entry.did == "0xf190"),
            "the DID in prose is an entry too: {entries:?}"
        );

        // Every entry points into this document's own chunk text.
        for entry in &entries {
            assert_eq!(entry.source_doc_id, "doc-import");
            assert!(entry.char_end > entry.char_start);
        }

        // A second upload of the same bytes is a skip, and it rebuilds the same
        // entries — the repair path for a document imported before this wiring
        // existed. Rows are rewritten (new ids), so the invariant is the content:
        // one row per (kind, name) at the same span, nothing duplicated.
        let before: Vec<(String, String, i64, i64)> = entries
            .iter()
            .map(|e| (e.kind.as_str().to_string(), e.name.clone(), e.char_start, e.char_end))
            .collect();
        let again = store(&context, "sha-1");
        assert_eq!(again["skipped"], json!(true));
        let after: Vec<(String, String, i64, i64)> = recipe::list_contract(
            &context.conn,
            "p1",
            &ContractFilter::default(),
        )
        .expect("entries")
        .iter()
        .map(|e| (e.kind.as_str().to_string(), e.name.clone(), e.char_start, e.char_end))
        .collect();
        assert_eq!(before, after, "a skipped import must not disturb the book");
    }

    fn store_as(context: &ProjectContext, doc_id: &str, filename: &str, sha: &str, body: &str) {
        store_text(
            context,
            "p1",
            StoreText {
                title: "需求",
                body,
                module: "",
                tags: &[],
                chunk_chars: DEFAULT_CHUNK_CHARS,
                filename,
                stored_path: "",
                file_format: "docx",
                size: body.len() as i64,
                doc_id,
                sha256: sha,
            },
        )
        .expect("store text");
    }

    #[test]
    fn reimporting_a_revised_file_replaces_the_copy_with_its_name() {
        let context = memory_project();
        store_as(&context, "doc-old", "需求.docx", "sha-old", BODY);
        store_as(&context, "doc-other", "其他.docx", "sha-other", BODY);
        assert_eq!(store::list_documents(&context.conn, "p1").expect("list").len(), 2);

        // Same name, different bytes — what a user uploads after editing the file.
        let revised = format!("{BODY}\nDID 0xF187 读取零件号，返回 12 字节。\n");
        store_as(&context, "doc-new", "需求.docx", "sha-new", &revised);

        // One document per name, and it is the new one: the old copy is gone, not
        // sitting beside it. This is the coexistence a rebuild could not fix.
        let documents = store::list_documents(&context.conn, "p1").expect("list");
        let names: Vec<&str> = documents
            .iter()
            .filter_map(|document| document["filename"].as_str())
            .collect();
        assert_eq!(names.len(), 2, "{documents:?}");
        assert!(names.contains(&"需求.docx"));
        assert!(
            documents
                .iter()
                .any(|document| document["doc_id"] == json!("doc-new")),
            "{documents:?}"
        );
        assert!(
            !documents
                .iter()
                .any(|document| document["doc_id"] == json!("doc-old")),
            "the replaced copy must not survive: {documents:?}"
        );

        // The contract holds no row of the old document — not even a stale one
        // that merely lost its place in the list.
        let stale: i64 = context
            .conn
            .query_row(
                "SELECT COUNT(*) FROM kb_contract_entries WHERE source_doc_id = 'doc-old'",
                [],
                |row| row.get(0),
            )
            .expect("count stale");
        assert_eq!(stale, 0);

        let entries = recipe::list_contract(&context.conn, "p1", &ContractFilter::default())
            .expect("entries");
        assert!(
            entries.iter().any(|entry| entry.did == "0xf187"),
            "the revised text is in the book: {entries:?}"
        );
        for entry in &entries {
            assert!(
                entry.source_doc_id == "doc-new" || entry.source_doc_id == "doc-other",
                "entry from a document that is gone: {entry:?}"
            );
            // Every span still quotes the text of the document it names.
            let text = if entry.source_doc_id == "doc-new" {
                &revised
            } else {
                BODY
            };
            let quoted: String = text
                .chars()
                .skip(entry.char_start as usize)
                .take((entry.char_end - entry.char_start) as usize)
                .collect();
            assert!(!quoted.trim().is_empty(), "span quotes nothing: {entry:?}");
        }
    }

    #[test]
    fn a_different_name_with_the_same_body_is_a_second_document() {
        // The replacement rule keys on the file name only: two documents that
        // differ in name but not content are two documents, and neither import
        // removes the other.
        let context = memory_project();
        store_as(&context, "doc-a", "甲.docx", "sha-1", BODY);
        store_as(&context, "doc-b", "乙.docx", "sha-2", BODY);
        let documents = store::list_documents(&context.conn, "p1").expect("list");
        assert_eq!(documents.len(), 2, "{documents:?}");
    }
}
