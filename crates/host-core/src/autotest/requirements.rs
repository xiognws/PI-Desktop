//! The requirement list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/requirements` (ADR 0413
//! step B): five columns per row, newest first, wrapped as
//! `{ "requirements": [...] }`. A project directory without a database answers
//! an empty list, as the engine's route does.

use std::path::Path;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};

use super::read::{open_project, require_project, ReadError};

pub fn list(data_dir: &Path, project_id: &str) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(json!({ "requirements": [] }));
    };
    let rows = autotest_db::rows::query_rows(
        &conn,
        "SELECT id, filename, size, status, created_at FROM requirements ORDER BY created_at DESC",
        [],
    )
    .map_err(|error| ReadError::Internal(format!("requirements: {error}")))?;
    Ok(json!({ "requirements": rows }))
}

/// The bare file name for a requirement: requirements are flat inside `specs/`,
/// so a path the page sends (or a browser's full name) is reduced to its last
/// segment, and `..`/`.`/empty are refused.
fn bare_name(raw: &str) -> Result<String, ReadError> {
    let name = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() || name == "." || name == ".." {
        return Err(ReadError::Invalid("文件名不合法".to_string()));
    }
    Ok(name)
}

/// `POST /api/projects/{id}/requirements/upload`: the file and its record.
///
/// The browser posts multipart text; the IPC channel carries JSON, so the page
/// base64-encodes the file and the host decodes it here. The same file name
/// replaces the previous row: the name is the identity, so a re-upload must
/// not leave two entries for one document.
pub fn upload(
    data_dir: &Path,
    project_id: &str,
    filename: &str,
    content_base64: &str,
) -> Result<Value, ReadError> {
    let dir = require_project(data_dir, project_id)?;
    let name = if filename.trim().is_empty() {
        "upload.bin".to_string()
    } else {
        bare_name(filename)?
    };
    let bytes = B64
        .decode(content_base64.trim())
        .map_err(|_| ReadError::Invalid("文件内容不是合法的 base64".to_string()))?;
    let specs_dir = dir.join("specs");
    std::fs::create_dir_all(&specs_dir).map_err(|error| {
        ReadError::Internal(format!("cannot create {}: {error}", specs_dir.display()))
    })?;
    let target = specs_dir.join(&name);
    std::fs::write(&target, &bytes).map_err(|error| {
        ReadError::Internal(format!("cannot write {}: {error}", target.display()))
    })?;
    let size = bytes.len();

    if let Some(conn) = open_project(data_dir, project_id)? {
        conn.execute("DELETE FROM requirements WHERE filename = ?1", [&name])
            .map_err(|error| ReadError::Internal(format!("requirements: {error}")))?;
        conn.execute(
            "INSERT INTO requirements (id, filename, filepath, size, status) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                format!("req_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]),
                name,
                target.to_string_lossy(),
                size as i64,
                "已上传",
            ],
        )
        .map_err(|error| ReadError::Internal(format!("requirements: {error}")))?;
    }

    Ok(json!({
        "filename": name,
        "size": size,
        "path": target.to_string_lossy(),
        "message": "上传成功",
    }))
}

/// `DELETE /api/projects/{id}/requirements/{filename}`: record and file, and
/// "not found" when there was neither to remove.
pub fn delete(data_dir: &Path, project_id: &str, filename: &str) -> Result<Value, ReadError> {
    let dir = require_project(data_dir, project_id)?;
    let name = bare_name(filename)?;
    let target = dir.join("specs").join(&name);

    let mut removed_rows = 0usize;
    if let Some(conn) = open_project(data_dir, project_id)? {
        removed_rows = conn
            .execute("DELETE FROM requirements WHERE filename = ?1", [&name])
            .map_err(|error| ReadError::Internal(format!("requirements: {error}")))?;
    }
    let file_removed = if target.is_file() {
        std::fs::remove_file(&target).map_err(|error| {
            ReadError::Internal(format!("cannot remove {}: {error}", target.display()))
        })?;
        true
    } else {
        false
    };
    if !file_removed && removed_rows == 0 {
        return Err(ReadError::NotFound(format!("需求不存在: {name}")));
    }
    Ok(json!({
        "filename": name,
        "file_removed": file_removed,
        "records_removed": removed_rows,
        "message": format!("已删除需求 {name}"),
    }))
}
