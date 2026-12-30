//! Framework repository integration (stage 1).
//!
//! The customer checkout lives at `<dataDir>/AutoTest`. It is downloaded on an
//! explicit user action, holds generated scripts under `target/<display name>/`,
//! and keeps all generated runtime data under `autotest-data/`. Only paths under
//! `target/` are ever staged — the runtime tree is never committed and never
//! force-pushed.

use std::path::{Component, Path};
use std::process::{Command, Output, Stdio};
use std::sync::Arc;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Local;
use serde_json::{json, Value};

use crate::config::{Paths, DEFAULT_FRAMEWORK_REPO_URL};
use crate::error::ApiError;
use crate::state::AppState;

/// A structured failure from a repository operation. The old `{"detail": ...}`
/// shape is preserved for callers that only read that field, while machine
/// clients get a stable `code` and, for a merge, the conflict material.
#[derive(Debug)]
pub enum RepoError {
    Api(ApiError),
    Structured { status: StatusCode, body: Value },
}

impl RepoError {
    pub fn structured(
        status: StatusCode,
        code: &str,
        detail: impl Into<String>,
        extra: Value,
    ) -> Self {
        let mut body = json!({ "detail": detail.into(), "code": code });
        if let (Value::Object(map), Value::Object(extra)) = (&mut body, extra) {
            for (key, value) in extra {
                map.insert(key, value);
            }
        }
        Self::Structured { status, body }
    }

    pub fn merge_required(detail: impl Into<String>, files: Vec<Value>) -> Self {
        Self::structured(
            StatusCode::CONFLICT,
            "MERGE_REQUIRED",
            detail,
            json!({ "files": files }),
        )
    }

    pub fn repo_missing() -> Self {
        Self::structured(
            StatusCode::CONFLICT,
            "REPO_MISSING",
            "框架仓库尚未下载，请先下载框架仓库",
            json!({}),
        )
    }
}

impl IntoResponse for RepoError {
    fn into_response(self) -> Response {
        match self {
            Self::Api(error) => error.into_response(),
            Self::Structured { status, body } => (status, Json(body)).into_response(),
        }
    }
}

impl From<ApiError> for RepoError {
    fn from(error: ApiError) -> Self {
        Self::Api(error)
    }
}

impl From<std::io::Error> for RepoError {
    fn from(error: std::io::Error) -> Self {
        Self::Api(error.into())
    }
}

/// A project display name becomes one path segment under `target/`, so it is
/// validated before it is ever joined onto a path. Chinese characters and
/// ASCII letters/digits/`_`/`-` are allowed; separators, `..` and traversal are
/// not. Spaces are rejected as well — a display name with a space would make
/// staging and commit paths ambiguous across shells.
pub fn validate_project_name(name: &str) -> Result<String, ApiError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("项目显示名不能为空"));
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains('\0')
    {
        return Err(ApiError::bad_request(format!(
            "项目显示名不合法: {trimmed}"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError::bad_request(format!(
            "项目显示名只能包含中文、字母、数字、_ 和 -: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

/// A merge file path is repo-relative and must stay under `target/`.
pub fn validate_merge_path(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim().replace('\\', "/");
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("文件路径不能为空"));
    }
    let path = Path::new(&trimmed);
    if path.is_absolute() {
        return Err(ApiError::bad_request(format!("文件路径不合法: {raw}")));
    }
    let parts: Vec<String> = path
        .components()
        .map(|component| match component {
            Component::Normal(part) => Ok(part.to_string_lossy().into_owned()),
            Component::CurDir => Ok(String::new()),
            // ParentDir, RootDir and Prefix all escape or redirect the target
            // tree; dropping them would silently turn `target/../../evil` into
            // a path inside the checkout.
            _ => Err(()),
        })
        .collect::<Result<Vec<_>, ()>>()
        .map_err(|_| ApiError::bad_request(format!("文件路径不合法: {raw}")))?
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect();
    if parts.len() < 2 || parts[0] != "target" {
        return Err(ApiError::bad_request(format!(
            "文件路径必须位于 target/ 下: {raw}"
        )));
    }
    Ok(parts.join("/"))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepoStatus {
    Missing,
    Ready,
    Dirty,
    Diverged,
    Error,
}

impl RepoStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Ready => "ready",
            Self::Dirty => "dirty",
            Self::Diverged => "diverged",
            Self::Error => "error",
        }
    }
}

#[derive(Debug, Clone)]
pub struct RepoInfo {
    pub status: RepoStatus,
    pub head: String,
    pub ahead: i64,
    pub behind: i64,
    pub detail: String,
}

/// Inspect a checkout without mutating it. A missing directory is `missing`, a
/// directory with content but no `.git` is `error` — silently treating it as an
/// empty clone target would lose user data.
pub fn inspect_repo(repo: &Path) -> RepoInfo {
    let git_dir = repo.join(".git");
    if !git_dir.exists() {
        let empty = std::fs::read_dir(repo)
            .map(|mut entries| entries.next().is_none())
            .unwrap_or(false);
        let status = if !repo.exists() || empty {
            RepoStatus::Missing
        } else {
            RepoStatus::Error
        };
        let detail = match status {
            RepoStatus::Missing => "框架仓库尚未下载",
            _ => "目录存在但不是 Git 仓库",
        };
        return RepoInfo {
            status,
            head: String::new(),
            ahead: 0,
            behind: 0,
            detail: detail.to_string(),
        };
    }

    let Some(head) = git_stdout(Some(repo), &["rev-parse", "HEAD"]) else {
        return RepoInfo {
            status: RepoStatus::Error,
            head: String::new(),
            ahead: 0,
            behind: 0,
            detail: "仓库没有提交或无法读取 HEAD".to_string(),
        };
    };

    let dirty = match run_git(Some(repo), &["status", "--porcelain"]) {
        Ok(output) if output.status.success() => {
            !String::from_utf8_lossy(&output.stdout).trim().is_empty()
        }
        Ok(output) => {
            return RepoInfo {
                status: RepoStatus::Error,
                head,
                ahead: 0,
                behind: 0,
                detail: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            }
        }
        Err(error) => {
            return RepoInfo {
                status: RepoStatus::Error,
                head,
                ahead: 0,
                behind: 0,
                detail: error.to_string(),
            }
        }
    };

    // A checkout with no upstream is still usable: it is neither ahead nor
    // behind anything until the user configures one.
    let (ahead, behind) = git_stdout(
        Some(repo),
        &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
    )
    .and_then(|text| parse_divergence(&text))
    .unwrap_or((0, 0));

    let status = if ahead > 0 && behind > 0 {
        RepoStatus::Diverged
    } else if dirty || ahead > 0 || behind > 0 {
        RepoStatus::Dirty
    } else {
        RepoStatus::Ready
    };
    RepoInfo {
        status,
        head,
        ahead,
        behind,
        detail: String::new(),
    }
}

/// Parse `git rev-list --left-right --count` output (`"<ahead>\t<behind>"`).
pub fn parse_divergence(text: &str) -> Option<(i64, i64)> {
    let mut parts = text.split_whitespace();
    let ahead = parts.next()?.parse::<i64>().ok()?;
    let behind = parts.next()?.parse::<i64>().ok()?;
    Some((ahead, behind))
}

fn run_git(cwd: Option<&Path>, args: &[&str]) -> std::io::Result<Output> {
    let mut command = Command::new("git");
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ASKPASS", "echo")
        // Git quotes non-ASCII paths by default, which turns a Chinese
        // `target/<项目显示名>/test.py` into `"target/\346\265..."`. That quoted
        // string then fails `git show` and every three-way side is empty.
        .arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .stdin(Stdio::null())
        .output()
}

fn git_stdout(cwd: Option<&Path>, args: &[&str]) -> Option<String> {
    run_git(cwd, args)
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn failure(output: &Output) -> RepoError {
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let message = if stderr.is_empty() {
        "git 命令执行失败".to_string()
    } else {
        stderr.chars().take(600).collect()
    };
    RepoError::structured(
        StatusCode::INTERNAL_SERVER_ERROR,
        "GIT_FAILED",
        message,
        json!({}),
    )
}

fn is_remote_moved(stderr: &str) -> bool {
    let text = stderr.to_lowercase();
    text.contains("non-fast-forward")
        || text.contains("fetch first")
        || text.contains("diverged")
        || text.contains("not possible to fast-forward")
        || text.contains("updates were rejected because the remote contains work")
        || text.contains("stale info")
}

fn effective_url(paths: &Paths) -> String {
    let settings = crate::config::read_platform_settings(&paths.settings_file);
    let url = settings.framework_repo_url.trim();
    if url.is_empty() {
        DEFAULT_FRAMEWORK_REPO_URL.to_string()
    } else {
        url.to_string()
    }
}

fn require_repo(paths: &Paths) -> Result<(), RepoError> {
    if paths.repo_ready || paths.repo_dir.join(".git").exists() {
        Ok(())
    } else {
        Err(RepoError::repo_missing())
    }
}

fn default_commit_message(project_name: &str) -> String {
    format!(
        "[autotest] {} {}",
        project_name,
        Local::now().format("%Y-%m-%d %H:%M")
    )
}

fn current_branch(repo: &Path) -> Result<String, RepoError> {
    git_stdout(Some(repo), &["rev-parse", "--abbrev-ref", "HEAD"])
        .filter(|branch| !branch.is_empty())
        .ok_or_else(|| {
            RepoError::structured(
                StatusCode::INTERNAL_SERVER_ERROR,
                "GIT_FAILED",
                "无法读取当前分支",
                json!({}),
            )
        })
}

/// `git show <rev>:<path>` — an absent file in one of the three sides is an
/// empty string, which is exactly what a model-assisted merge needs to see.
fn blob(repo: &Path, rev: &str, path: &str) -> String {
    let spec = format!("{rev}:{path}");
    git_stdout(Some(repo), &["show", &spec]).unwrap_or_default()
}

fn merge_conflicts(repo: &Path, branch: &str) -> Vec<Value> {
    let remote = format!("origin/{branch}");
    let base = git_stdout(Some(repo), &["merge-base", "HEAD", &remote])
        .unwrap_or_else(|| "HEAD".to_string());
    let mut paths: Vec<String> = Vec::new();
    for range in [format!("{base}...HEAD"), format!("{base}...{remote}")] {
        if let Some(text) = git_stdout(Some(repo), &["diff", "--name-only", &range]) {
            for line in text.lines() {
                let path = line.trim();
                if !path.is_empty() && !paths.iter().any(|item| item == path) {
                    paths.push(path.to_string());
                }
            }
        }
    }
    paths
        .into_iter()
        .map(|path| {
            json!({
                "path": path,
                "base": blob(repo, &base, &path),
                "local": blob(repo, "HEAD", &path),
                "remote": blob(repo, &remote, &path),
            })
        })
        .collect()
}

fn push(repo: &Path) -> Result<(), RepoError> {
    let branch = current_branch(repo)?;
    let output = run_git(Some(repo), &["push", "origin", &branch])?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    if is_remote_moved(&stderr) {
        return Err(RepoError::merge_required(
            "远端仓库已更新，推送被拒绝，请先合并",
            merge_conflicts(repo, &branch),
        ));
    }
    Err(failure(&output))
}

/// `POST /api/framework/repo/sync` — clone into an empty directory, otherwise
/// `pull --ff-only`. The mutex in `AppState` serialises git operations so two
/// button presses cannot interleave a clone and a pull.
pub async fn sync(State(state): State<Arc<AppState>>) -> Result<Json<Value>, RepoError> {
    let _guard = state
        .git_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let paths = state.paths();
    let url = effective_url(&paths);
    let repo = paths.repo_dir.clone();
    let mut action: &str;

    if !repo.join(".git").exists() {
        let empty = !repo.exists()
            || std::fs::read_dir(&repo)
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(false);
        if !empty {
            return Err(RepoError::structured(
                StatusCode::CONFLICT,
                "REPO_NOT_EMPTY",
                "目标目录非空且不是 Git 仓库，未执行克隆",
                json!({ "path": repo.to_string_lossy() }),
            ));
        }
        // Only the parent is created. Creating the checkout directory here
        // would make `git clone` see a non-empty target after a previous run.
        std::fs::create_dir_all(&paths.data_dir)?;
        if let Some(parent) = repo.parent().filter(|parent| *parent != paths.data_dir) {
            std::fs::create_dir_all(parent)?;
        }
        let target = repo.to_string_lossy().into_owned();
        let output = run_git(None, &["clone", "--", &url, &target])?;
        if !output.status.success() {
            return Err(failure(&output));
        }
        action = "cloned";
        // Migration is fail-soft: it never removes the original data, and a
        // failure only leaves the marker absent so the next sync retries.
        match crate::api::repo::migrate_legacy_once(&paths) {
            Ok(changes) => {
                if !changes.is_empty() {
                    tracing::info!(changes = ?changes, "legacy autotest data migrated");
                }
            }
            Err(error) => tracing::warn!(%error, "legacy autotest data migration failed"),
        }
        // Running services hold their paths in a RwLock; switch them to the
        // in-repo tree now that the checkout exists.
        let refreshed = Paths::load(std::env::args().collect());
        *state
            .paths
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = refreshed;
    } else {
        // A locally created branch has no upstream configured. Pull explicitly
        // from the matching remote branch instead of relying on tracking info.
        let branch = current_branch(&repo)?;
        let output = run_git(Some(&repo), &["pull", "--ff-only", "origin", &branch])?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            if is_remote_moved(&stderr) {
                let branch = current_branch(&repo)?;
                return Err(RepoError::merge_required(
                    "远端已分叉，无法快进更新，请先合并",
                    merge_conflicts(&repo, &branch),
                ));
            }
            return Err(failure(&output));
        }
        action = "pulled";
    }

    let info = inspect_repo(&repo);
    Ok(Json(json!({
        "ok": true,
        "action": action,
        "status": info.status.as_str(),
        "head": info.head,
        "path": repo.to_string_lossy(),
        "url": url,
    })))
}

/// `GET /api/framework/repo/conflicts` — read the current three-way conflict
/// material without committing anything. The commit/push endpoint already
/// returns this payload on a rejected push, but by the time a user asks the
/// Agent to merge, the local commit exists and retrying commit-push would only
/// report `NOTHING_TO_COMMIT`. This read endpoint is the durable source.
pub async fn conflicts(State(state): State<Arc<AppState>>) -> Result<Json<Value>, RepoError> {
    let paths = state.paths();
    require_repo(&paths)?;
    let branch = current_branch(&paths.repo_dir)?;
    let files = merge_conflicts(&paths.repo_dir, &branch);
    Ok(Json(json!({
        "ok": files.is_empty(),
        "files": files,
        "detail": if files.is_empty() {
            "当前没有需要合并的远端分叉"
        } else {
            "远端仓库已更新，推送被拒绝，请先合并"
        },
    })))
}

/// `POST /api/framework/repo/commit-push` — stage only `target/<project>/`,
/// commit locally and push without force. A rejected push returns the material
/// needed for a model-assisted merge instead of rewriting history.
pub async fn commit_push(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, RepoError> {
    let _guard = state
        .git_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let paths = state.paths();
    require_repo(&paths)?;
    let name = body
        .get("projectName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let project_name = validate_project_name(name)?;
    let rel = format!("target/{project_name}");
    if !paths.repo_dir.join(&rel).is_dir() {
        return Err(RepoError::structured(
            StatusCode::NOT_FOUND,
            "TARGET_MISSING",
            format!("目标目录不存在: {rel}"),
            json!({ "path": rel }),
        ));
    }

    let add = run_git(Some(&paths.repo_dir), &["add", "--", &rel])?;
    if !add.status.success() {
        return Err(failure(&add));
    }
    let staged = git_stdout(
        Some(&paths.repo_dir),
        &["diff", "--cached", "--name-only", "--", &rel],
    )
    .unwrap_or_default();
    if staged.trim().is_empty() {
        return Err(RepoError::structured(
            StatusCode::CONFLICT,
            "NOTHING_TO_COMMIT",
            "没有需要提交的改动",
            json!({}),
        ));
    }

    let supplied = body
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let message = supplied.unwrap_or_else(|| default_commit_message(&project_name));
    // `-- <path>` keeps the commit limited to this project even when something
    // else in the index is staged by another tool.
    let commit = run_git(
        Some(&paths.repo_dir),
        &["commit", "-m", &message, "--", &rel],
    )?;
    if !commit.status.success() {
        return Err(failure(&commit));
    }
    push(&paths.repo_dir)?;
    let head = git_stdout(Some(&paths.repo_dir), &["rev-parse", "HEAD"]).unwrap_or_default();
    Ok(Json(json!({
        "ok": true,
        "committed": staged.lines().map(str::to_string).collect::<Vec<_>>(),
        "message": message,
        "head": head,
    })))
}

/// `POST /api/framework/repo/merge` — write model-resolved files under
/// `target/`, stage only those paths, then commit and push. No force push.
pub async fn merge(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, RepoError> {
    let _guard = state
        .git_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let paths = state.paths();
    require_repo(&paths)?;

    let mut resolved: Vec<(String, String)> = Vec::new();
    if let Some(files) = body.get("files").and_then(Value::as_array) {
        for file in files {
            let raw = file.get("path").and_then(Value::as_str).unwrap_or("");
            let rel = validate_merge_path(raw)?;
            let content = file.get("content").and_then(Value::as_str).unwrap_or("");
            resolved.push((rel, content.to_string()));
        }
    }
    if resolved.is_empty() {
        return Err(ApiError::bad_request("没有要合并的文件").into());
    }

    let supplied = body
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let message = supplied
        .unwrap_or_else(|| format!("[autotest] merge {}", Local::now().format("%Y-%m-%d %H:%M")));

    // Bring remote history in BEFORE writing the resolved files. A plain
    // commit on top of the local branch cannot be pushed once the remote has
    // moved — that was the original failure mode. `git merge` may stop on
    // conflict markers; we overwrite exactly those paths with the model's
    // resolved content and finish the merge.
    let branch = current_branch(&paths.repo_dir)?;
    let remote = format!("origin/{branch}");
    let fetch = run_git(Some(&paths.repo_dir), &["fetch", "origin", &branch])?;
    if !fetch.status.success() {
        return Err(failure(&fetch));
    }
    let merge = run_git(Some(&paths.repo_dir), &["merge", "--no-edit", &remote])?;
    let merging = paths.repo_dir.join(".git").join("MERGE_HEAD").exists();
    if !merge.status.success() && !merging {
        return Err(failure(&merge));
    }

    for (rel, content) in &resolved {
        let absolute = paths.repo_dir.join(rel);
        if let Some(parent) = absolute.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(absolute, content)?;
    }

    let paths_to_stage: Vec<String> = resolved.iter().map(|(path, _)| path.clone()).collect();
    let stage_args: Vec<&str> = std::iter::once("add")
        .chain(std::iter::once("--"))
        .chain(paths_to_stage.iter().map(String::as_str))
        .collect();
    let add = run_git(Some(&paths.repo_dir), &stage_args)?;
    if !add.status.success() {
        return Err(failure(&add));
    }
    if merging {
        let commit = run_git(Some(&paths.repo_dir), &["commit", "--no-edit"])?;
        if !commit.status.success() {
            return Err(failure(&commit));
        }
    } else {
        let mut commit_args: Vec<String> = vec![
            "commit".to_string(),
            "-m".to_string(),
            message.clone(),
            "--".to_string(),
        ];
        commit_args.extend(paths_to_stage.iter().cloned());
        let refs: Vec<&str> = commit_args.iter().map(String::as_str).collect();
        let commit = run_git(Some(&paths.repo_dir), &refs)?;
        if !commit.status.success() {
            return Err(failure(&commit));
        }
    }
    push(&paths.repo_dir)?;
    Ok(Json(json!({
        "ok": true,
        "files": paths_to_stage,
        "message": message,
    })))
}

fn copy_dir(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Point each migrated script row at the generated file in the checkout's
/// `target/<display name>/`, copying the file there when it is not already
/// present. The original project directory is left untouched so a failed
/// migration can always be retried.
fn remap_script_paths(project_dir: &Path, fallback_name: &str, repo: &Path) -> Result<(), String> {
    let db_path = project_dir.join("data.db");
    if !db_path.is_file() {
        return Ok(());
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
        .unwrap_or_else(|| fallback_name.to_string());
    let display = validate_project_name(&display).unwrap_or_else(|_| fallback_name.to_string());
    let target_dir = repo.join("target").join(display);

    let conn = rusqlite::Connection::open(&db_path).map_err(|error| error.to_string())?;
    let rows: Vec<(String, String, String)> = conn
        .prepare("SELECT id, name, filepath FROM scripts WHERE filepath IS NOT NULL")
        .map_err(|error| error.to_string())?
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .filter_map(Result::ok)
        .collect();
    for (id, name, filepath) in rows {
        let file_name = Path::new(&filepath)
            .file_name()
            .map(|part| part.to_string_lossy().into_owned())
            .unwrap_or(name);
        let destination = target_dir.join(file_name);
        if !destination.exists() {
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let _ = std::fs::copy(Path::new(&filepath), &destination);
        }
        conn.execute(
            "UPDATE scripts SET filepath = ?1 WHERE id = ?2",
            rusqlite::params![destination.to_string_lossy(), id],
        )
        .map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// One-time, non-destructive migration of the pre-checkout layout into
/// `<repo>/autotest-data/`. Existing targets are never overwritten; a failed
/// copy leaves the original in place and keeps the marker absent so the next
/// sync retries.
pub fn migrate_legacy_once(paths: &Paths) -> Result<Vec<String>, String> {
    let data_root = paths.repo_dir.join("autotest-data");
    let marker = data_root.join(".migrated");
    if marker.exists() {
        return Ok(Vec::new());
    }
    std::fs::create_dir_all(&data_root).map_err(|error| error.to_string())?;
    let mut changes = Vec::new();
    let mut failed = false;

    if paths.legacy_platform_db.is_file() && !paths.target_platform_db.is_file() {
        if let Some(parent) = paths.target_platform_db.parent() {
            if let Err(error) = std::fs::create_dir_all(parent) {
                tracing::warn!(%error, "could not create migrated database directory");
                failed = true;
            }
        }
        match std::fs::copy(&paths.legacy_platform_db, &paths.target_platform_db) {
            Ok(_) => changes.push("platform.db".to_string()),
            Err(error) => {
                tracing::warn!(%error, "platform.db migration failed; original kept");
                failed = true;
            }
        }
    }

    if let Ok(entries) = std::fs::read_dir(&paths.legacy_workspace) {
        for entry in entries.flatten() {
            let source = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let destination = paths.target_workspace.join(&name);
            if destination.exists() {
                continue;
            }
            match copy_dir(&source, &destination) {
                Ok(()) => {
                    changes.push(format!("projects/{name}"));
                    if let Err(error) = remap_script_paths(&destination, &name, &paths.repo_dir) {
                        tracing::warn!(%error, project = %name, "script path remap failed");
                        failed = true;
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, project = %name, "project migration failed; original kept");
                    failed = true;
                }
            }
        }
    }

    if !failed {
        let _ = std::fs::write(&marker, "migrated\n");
    }
    Ok(changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_name_accepts_chinese_and_safe_ascii() {
        assert_eq!(validate_project_name("电池包测试").unwrap(), "电池包测试");
        assert_eq!(validate_project_name("Project_1-2").unwrap(), "Project_1-2");
        assert_eq!(validate_project_name("  trim_me  ").unwrap(), "trim_me");
    }

    #[test]
    fn project_name_rejects_traversal_and_separators() {
        for bad in [
            "",
            " ",
            "..",
            "a/b",
            "a\\b",
            "C:evil",
            "..\\evil",
            "a..b",
            "has space",
            "semi;colon",
        ] {
            assert!(validate_project_name(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn merge_path_must_stay_under_target() {
        assert_eq!(
            validate_merge_path("target/电池包/case_1.py").unwrap(),
            "target/电池包/case_1.py"
        );
        for bad in [
            "../evil",
            "target/../../evil",
            "/abs/target/x",
            "scripts/x.py",
        ] {
            assert!(validate_merge_path(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn divergence_parsing() {
        assert_eq!(parse_divergence("2\t3"), Some((2, 3)));
        assert_eq!(parse_divergence("0 0\n"), Some((0, 0)));
        assert_eq!(parse_divergence("nonsense"), None);
    }

    #[test]
    fn status_missing_for_absent_directory() {
        let root = std::env::temp_dir().join(format!("pi-repo-status-{}", uuid::Uuid::new_v4()));
        let info = inspect_repo(&root);
        assert_eq!(info.status, RepoStatus::Missing);
        assert_eq!(info.status.as_str(), "missing");
        assert!(info.head.is_empty());
    }

    #[test]
    fn status_missing_for_empty_directory() {
        let root = std::env::temp_dir().join(format!("pi-repo-status-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let info = inspect_repo(&root);
        assert_eq!(info.status, RepoStatus::Missing);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn status_error_for_directory_without_git() {
        let root = std::env::temp_dir().join(format!("pi-repo-status-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        // An empty directory is a clone target (`missing`); a non-empty one that
        // is not a checkout is an error, because cloning into it would fail.
        std::fs::write(root.join("README.txt"), "not a git checkout").unwrap();
        let info = inspect_repo(&root);
        assert_eq!(info.status, RepoStatus::Error);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migration_keeps_originals_and_redirects_script_paths() {
        let root = std::env::temp_dir().join(format!("pi-repo-migrate-{}", uuid::Uuid::new_v4()));
        let repo = root.join("AutoTest");
        let legacy_projects = root.join("autotest").join("workspace").join("projects");
        let legacy_db = root.join("autotest").join("platform.db");
        std::fs::create_dir_all(&legacy_projects).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::write(&legacy_db, b"legacy platform db").unwrap();

        let project = legacy_projects.join("proj_1");
        std::fs::create_dir_all(project.join("scripts")).unwrap();
        std::fs::write(project.join("project.json"), r#"{"name":"电池包"}"#).unwrap();
        let script = project.join("scripts").join("case_1.py");
        std::fs::write(&script, b"def test_x(): pass\n").unwrap();
        let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
        let insert = format!(
            "CREATE TABLE scripts (id TEXT, name TEXT, filepath TEXT); \
             INSERT INTO scripts VALUES ('s1','case_1.py','{}');",
            script.to_string_lossy()
        );
        conn.execute_batch(&insert).unwrap();
        drop(conn);

        let paths = Paths {
            workspace: legacy_projects.clone(),
            platform_db: legacy_db.clone(),
            settings_file: root.join("settings.json"),
            service_root: root.clone(),
            port: 0,
            repo_dir: repo.clone(),
            data_dir: root.clone(),
            target_workspace: repo.join("autotest-data").join("projects"),
            target_platform_db: repo.join("autotest-data").join("platform.db"),
            legacy_workspace: legacy_projects.clone(),
            legacy_platform_db: legacy_db.clone(),
            repo_ready: true,
        };

        let changes = migrate_legacy_once(&paths).unwrap();
        assert!(changes.iter().any(|item| item == "platform.db"));
        assert!(paths.target_platform_db.is_file());
        assert!(legacy_db.is_file(), "original platform.db must be kept");
        assert!(paths.target_workspace.join("proj_1").is_dir());

        let conn =
            rusqlite::Connection::open(paths.target_workspace.join("proj_1").join("data.db"))
                .unwrap();
        let filepath: String = conn
            .query_row("SELECT filepath FROM scripts WHERE id='s1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        let expected = repo.join("target").join("电池包").join("case_1.py");
        assert_eq!(filepath, expected.to_string_lossy());
        assert!(expected.is_file());
        drop(conn);

        // A second run must not overwrite an existing target.
        let sentinel = paths.target_workspace.join("proj_1").join("KEEP.txt");
        std::fs::write(&sentinel, b"user data").unwrap();
        let _ = std::fs::remove_file(repo.join("autotest-data").join(".migrated"));
        migrate_legacy_once(&paths).unwrap();
        assert_eq!(std::fs::read_to_string(&sentinel).unwrap(), "user data");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remote_moved_detection() {
        assert!(is_remote_moved(
            "To git@host:repo.git\n ! [rejected] main -> main (non-fast-forward)"
        ));
        assert!(is_remote_moved(
            "Updates were rejected because the remote contains work"
        ));
        assert!(!is_remote_moved("error: pathspec 'x' did not match"));
    }
}
