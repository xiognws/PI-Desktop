//! Document imports for the knowledge base: file bytes → extract → dedupe →
//! chunks → recipe book.
//!
//! Ported from the engine's `knowledge/routes.rs` (`ingest_file`, `store_text`,
//! `replace_same_name_documents`, `rebuild_recipe`, `import_from_specs`). Same
//! stages, same messages, same rules: content addressing by sha256, a revised
//! file replacing the copies that carried the same name, the original kept under
//! `<project>/knowledge/<doc_id>/<filename>`, and the contract entries rebuilt in
//! the same import so the recipe book is never behind the knowledge base.

use std::path::Path;

use rusqlite::Connection;
use serde_json::{json, Value};

use super::error::{ApiError, ApiResult};
use super::{chunk, extract, recipe_ingest, sha256, store, text};

/// The same default the pages send (`chunk_chars = 1200`).
pub const DEFAULT_CHUNK_CHARS: i64 = 1200;
const MAX_TEXT_CHARS: usize = 3_000_000;

/// `Path(filename).name`: the last path segment on either separator.
pub fn basename(filename: &str) -> String {
    filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(filename)
        .to_string()
}

/// `Path(filename).stem`.
pub fn file_stem(filename: &str) -> String {
    match filename.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem.to_string(),
        _ => filename.to_string(),
    }
}

fn new_doc_id() -> String {
    format!("doc-{}", &uuid::Uuid::new_v4().simple().to_string()[..8])
}

fn rebuild_recipe(conn: &Connection, scope_id: &str, doc_id: &str) -> ApiResult<()> {
    recipe_ingest::rebuild_document(conn, scope_id, doc_id)?;
    Ok(())
}

/// Remove the stored original of a document, if it is a generated document
/// directory. The id is a path segment, so an id from a request must never
/// reach a directory that is not its own (`doc-` prefix + one level under
/// `knowledge/`).
pub fn remove_document_dir(project_dir: &Path, doc_id: &str) {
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

/// Delete earlier copies of a document that carry the same file name, and
/// return how many were removed. Only the same scope and the same exact name
/// is touched, and only when the digest differs (an identical file takes the
/// skip branch before this runs).
fn replace_same_name_documents(
    conn: &Connection,
    project_dir: &Path,
    scope_id: &str,
    filename: &str,
    sha256: &str,
) -> ApiResult<usize> {
    let ids: Vec<String> = {
        let mut statement = conn.prepare(
            "SELECT id FROM knowledge_docs WHERE project_id = ?1 AND filename = ?2 \
             AND COALESCE(sha256, '') <> ?3",
        )?;
        let rows = statement.query_map(rusqlite::params![scope_id, filename, sha256], |row| {
            row.get::<_, String>(0)
        })?;
        rows.collect::<Result<Vec<_>, _>>()?
    };
    for doc_id in &ids {
        store::delete_document(conn, scope_id, doc_id)?;
        remove_document_dir(project_dir, doc_id);
    }
    Ok(ids.len())
}

/// Shared tail of every import: chunk, dedupe by digest, write rows, rebuild
/// the recipe entries.
fn store_text(
    conn: &Connection,
    project_dir: &Path,
    scope_id: &str,
    input: StoreText<'_>,
) -> ApiResult<Value> {
    let chunks = chunk::chunk_text(input.body, input.chunk_chars).map_err(ApiError::bad_request)?;
    if chunks.is_empty() {
        return Err(ApiError::bad_request(
            "切分结果为空，文件里没有可入库的文本",
        ));
    }
    let chars = text::char_len(input.body);

    if let Some(existing) = store::find_document_by_sha(conn, scope_id, input.sha256)? {
        // A skip still heals the same-name copies and still rebuilds the
        // contract entries: an import of this exact file may have stored it
        // and failed before the version it replaces was removed.
        replace_same_name_documents(
            conn,
            project_dir,
            scope_id,
            &existing.filename,
            input.sha256,
        )?;
        rebuild_recipe(conn, scope_id, &existing.doc_id)?;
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
        conn,
        store::NewDocument {
            project_id: scope_id,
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
    // Only now that the new copy is stored may the version it replaces go.
    replace_same_name_documents(conn, project_dir, scope_id, &filename, input.sha256)?;
    rebuild_recipe(conn, scope_id, input.doc_id)?;

    Ok(json!({
        "doc_id": input.doc_id,
        "filename": filename,
        "format": input.file_format,
        "chunks": chunks.len(),
        "chars": chars,
        "skipped": false,
    }))
}

/// One file's full pipeline: validate → extract → dedupe → store the original →
/// chunk into the database.
pub fn ingest_file(
    conn: &Connection,
    project_dir: &Path,
    scope_id: &str,
    filename: &str,
    raw: &[u8],
    module: &str,
    tags: &[String],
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

    if let Some(existing) = store::find_document_by_sha(conn, scope_id, &digest)? {
        rebuild_recipe(conn, scope_id, &existing.doc_id)?;
        return Ok(json!({
            "doc_id": existing.doc_id,
            "filename": existing.filename,
            "format": existing.format,
            "chunks": existing.chunks,
            "chars": text::char_len(&extracted.text),
            "truncated": extracted.truncated,
            "skipped": true,
        }));
    }

    let doc_id = new_doc_id();
    let doc_dir = project_dir.join("knowledge").join(&doc_id);
    std::fs::create_dir_all(&doc_dir)?;
    let stored = doc_dir.join(&filename);
    std::fs::write(&stored, raw)?;

    let title = file_stem(&filename);
    let stored_path = stored.to_string_lossy().to_string();
    let mut result = store_text(
        conn,
        project_dir,
        scope_id,
        StoreText {
            title: &title,
            body: &extracted.text,
            module,
            tags,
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

/// Chunk the project's own `specs/` directory: those files already live in the
/// project, so `stored_path` points at the original. `None` when there is no
/// `specs/` directory yet.
pub fn import_from_specs(
    conn: &Connection,
    project_dir: &Path,
    scope_id: &str,
    module: &str,
    tags: &[String],
    chunk_chars: i64,
) -> ApiResult<Option<Value>> {
    let specs_dir = project_dir.join("specs");
    if !specs_dir.is_dir() {
        return Ok(None);
    }
    let mut entries: Vec<std::path::PathBuf> = std::fs::read_dir(&specs_dir)?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    entries.sort();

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
                conn,
                project_dir,
                scope_id,
                StoreText {
                    title: &title,
                    body: &extracted.text,
                    module,
                    tags,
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
    Ok(Some(json!({
        "imported": imported,
        "skipped": skipped,
        "failed": failed,
    })))
}
