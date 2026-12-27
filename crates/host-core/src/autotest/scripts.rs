//! The script list, read by the host.
//!
//! Same shape as the engine's `GET /api/projects/{id}/scripts`, field for field
//! (ADR 0413 step B): the nine columns the list shows, `case_missing` for a
//! script whose case was deleted (it stays listed — it may already carry
//! hand-written assertions, so it is an asset, not an orphan to remove), the
//! assertion state and count read from the file's own bytes, and the virtual
//! workspace URI the editor opens the file through.

use std::path::Path;

use serde_json::{json, Value};

use super::read::{open_or_create_project, open_project, ReadError};

/// The URI the workbench opens scripts under; the file path on disk is not the
/// address the page edits.
const VIRTUAL_WORKSPACE_URI: &str = "file:///workspace/scripts";

pub fn list(data_dir: &Path, project_id: &str) -> Result<Value, ReadError> {
    let empty = || {
        json!({
            "scripts": [],
            "total": 0,
            "orphan_total": 0,
            "asserted_total": 0,
            "skeleton_total": 0,
            "workspace_uri": VIRTUAL_WORKSPACE_URI,
        })
    };
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Ok(empty());
    };

    // `resources` is created by the project schema and added to an older file by
    // the migration in `autotest_db::ensure_project`, which `open_project` just
    // ran — the list can always select it.
    let rows = autotest_db::rows::query_rows(
        &conn,
        "SELECT id, case_id, name, language, status, filepath, resources, created_at, updated_at \
         FROM scripts ORDER BY updated_at DESC",
        [],
    )
    .map_err(|error| ReadError::Internal(format!("scripts: {error}")))?;
    let case_ids: Vec<String> =
        autotest_db::rows::query_rows(&conn, "SELECT id FROM test_cases", [])
            .map_err(|error| ReadError::Internal(format!("test_cases ids: {error}")))?
            .into_iter()
            .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();

    let mut scripts = Vec::with_capacity(rows.len());
    let mut orphan_total = 0i64;
    let mut asserted_total = 0i64;
    let mut skeleton_total = 0i64;
    for row in rows {
        let mut script = row;
        let case_ref = script
            .get("case_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let case_missing = !case_ref.is_empty() && !case_ids.contains(&case_ref);
        if case_missing {
            orphan_total += 1;
        }
        let filepath = script
            .get("filepath")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let status = autotest_db::script_state::classify(
            &autotest_db::script_state::read_script_text(&filepath),
        );
        if status.state == "asserted" {
            asserted_total += 1;
        }
        if status.state == "skeleton" {
            skeleton_total += 1;
        }
        let name = script
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Value::Object(ref mut map) = script {
            map.insert("case_missing".to_string(), Value::from(case_missing));
            map.insert("assertion_state".to_string(), Value::from(status.state));
            map.insert(
                "assert_count".to_string(),
                Value::from(status.asserts as i64),
            );
            map.insert(
                "file_uri".to_string(),
                Value::from(format!("{VIRTUAL_WORKSPACE_URI}/{name}")),
            );
            map.insert(
                "workspace_uri".to_string(),
                Value::from(VIRTUAL_WORKSPACE_URI),
            );
        }
        scripts.push(script);
    }

    Ok(json!({
        "scripts": scripts,
        "total": scripts.len(),
        "orphan_total": orphan_total,
        "asserted_total": asserted_total,
        "skeleton_total": skeleton_total,
        "workspace_uri": VIRTUAL_WORKSPACE_URI,
    }))
}

// ---------------------------------------------------------------------------
// Writes (ADR 0413 step D2)
//
// The engine's `POST /api/projects/{id}/scripts`, `PUT …/content` and
// `PUT …/resources`. The file on disk is the truth and the row's `filepath`
// points at it; a save refreshes the citation index from the bytes just written
// (the host owns that index, see `knowledge.recipe.refreshCitations`).
// ---------------------------------------------------------------------------

/// The engine's `validate_project_name`: a display name is a single path segment
/// of letters, digits, `_` and `-`; anything else falls back to the project id.
fn sanitize_project_name(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains('\0')
    {
        return None;
    }
    if !trimmed
        .chars()
        .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    Some(trimmed.to_string())
}

/// Where a script file goes: `<dataDir>/AutoTest/frameworks/target/<display name>`,
/// the engine's `script_target_dir` rule. Without the framework checkout there is
/// nowhere to put it — the same `REPO_MISSING` conflict the engine answers.
fn script_target_dir(
    data_dir: &Path,
    project_dir: &Path,
    project_id: &str,
) -> Result<std::path::PathBuf, ReadError> {
    if !super::paths::checkout_ready(data_dir) {
        return Err(ReadError::Conflict(
            "REPO_MISSING: 框架仓库尚未下载，请先下载框架仓库".to_string(),
        ));
    }
    let display = std::fs::read_to_string(project_dir.join("project.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|config| {
            config
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| project_id.to_string());
    let display = sanitize_project_name(&display).unwrap_or_else(|| project_id.to_string());
    Ok(super::paths::repo_dir(data_dir)
        .join("target")
        .join(display))
}

fn io_fail(action: &str, path: &Path, error: std::io::Error) -> ReadError {
    ReadError::Internal(format!("{action} {}: {error}", path.display()))
}

/// The citation index is refreshed from the saved bytes, never re-read from
/// disk: a wrong line number in the wiki is worse than none.
fn refresh_citations(
    conn: &rusqlite::Connection,
    project_id: &str,
    script_id: &str,
    source: &str,
) -> Result<usize, ReadError> {
    crate::knowledge::recipe_citations::refresh_scripts(
        conn,
        project_id,
        &[(script_id.to_string(), source.to_string())],
    )
    .map_err(|error| ReadError::Internal(format!("citations: {}", error.detail)))
}

/// `POST /api/projects/{id}/scripts` — writes the file and the row together.
pub fn create(data_dir: &Path, project_id: &str, body: &Value) -> Result<Value, ReadError> {
    let project_dir = super::read::require_project(data_dir, project_id)?;
    let conn = open_or_create_project(data_dir, project_id)?;
    let script_id = format!("script_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("untitled.py")
        .to_string();
    let scripts_dir = script_target_dir(data_dir, &project_dir, project_id)?;
    std::fs::create_dir_all(&scripts_dir)
        .map_err(|error| io_fail("cannot create", &scripts_dir, error))?;
    let script_path = scripts_dir.join(&name);
    let content = body.get("content").and_then(Value::as_str).unwrap_or("");
    std::fs::write(&script_path, content)
        .map_err(|error| io_fail("cannot write", &script_path, error))?;
    let absolute = script_path.canonicalize().unwrap_or(script_path);

    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, status, filepath) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        rusqlite::params![
            script_id,
            body.get("case_id").and_then(Value::as_str).unwrap_or(""),
            name,
            body.get("language")
                .and_then(Value::as_str)
                .unwrap_or("python"),
            body.get("status").and_then(Value::as_str).unwrap_or("就绪"),
            absolute.to_string_lossy(),
        ],
    )
    .map_err(|error| ReadError::Internal(format!("scripts insert: {error}")))?;
    let citations = refresh_citations(&conn, project_id, &script_id, content)?;

    let mut response = body.clone();
    if let Value::Object(ref mut map) = response {
        map.insert("id".to_string(), Value::from(script_id));
        map.insert("message".to_string(), Value::from("创建成功"));
        map.insert("citations".to_string(), Value::from(citations as i64));
    }
    Ok(response)
}

/// `PUT /api/projects/{id}/scripts/{script_id}/content`
pub fn save_content(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
    content: &str,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let row = autotest_db::rows::query_one(
        &conn,
        "SELECT filepath FROM scripts WHERE id = ?1",
        [script_id],
    )
    .map_err(|error| ReadError::Internal(format!("scripts: {error}")))?
    .ok_or_else(|| ReadError::NotFound("脚本不存在".to_string()))?;
    let filepath = row
        .get("filepath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let path = Path::new(&filepath);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| io_fail("cannot create", parent, error))?;
    }
    std::fs::write(path, content).map_err(|error| io_fail("cannot write", path, error))?;
    let citations = refresh_citations(&conn, project_id, script_id, content)?;
    Ok(json!({
        "ok": true,
        "path": path.canonicalize().unwrap_or_else(|_| path.to_path_buf()).to_string_lossy(),
        "citations": citations,
    }))
}

/// `PUT /api/projects/{id}/scripts/{script_id}/resources` — the benches a run of
/// this script takes. Every name must be a registered, enabled bench; a typo is
/// a refusal here instead of a failed lease later.
pub fn set_resources(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
    resources: &Value,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM scripts WHERE id = ?1",
            [script_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Err(ReadError::NotFound("脚本不存在".to_string()));
    }
    let names: Vec<String> = resources
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(|name| name.trim().to_string())
                .filter(|name| !name.is_empty())
                .collect()
        })
        .unwrap_or_default();
    for name in &names {
        let known: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resources WHERE name = ?1 AND enabled = 1",
                [name],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if known == 0 {
            return Err(ReadError::Invalid(format!(
                "资源不存在或已停用: {name}（先在 /workflow/resources 注册）"
            )));
        }
    }
    conn.execute(
        "UPDATE scripts SET resources = ?1 WHERE id = ?2",
        rusqlite::params![json!(names).to_string(), script_id],
    )
    .map_err(|error| ReadError::Internal(format!("scripts resources: {error}")))?;
    Ok(json!({
        "ok": true,
        "script_id": script_id,
        "resources": names,
    }))
}
