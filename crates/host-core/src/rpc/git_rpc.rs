//! Committing a reviewed change, from the review surface.
//!
//! The review panel can already put a change back; this is the other end — keeping
//! it. What makes it safe is not the command, it is the refusals:
//!
//! - **No network.** Only `rev-parse`, `status`, `config --get`, `add` and `commit`
//!   are ever run. Push, fetch, pull, checkout, reset and rebase are not reachable
//!   from here, and adding one would be a separate decision.
//! - **Only the reviewed paths.** Both commands name their paths explicitly
//!   (`--`, then the list), so a path cannot be read as an option, and `git commit
//!   -- <paths>` cannot sweep in anything else the user has staged.
//! - **Nothing else in the index.** If the user has staged something this review
//!   does not cover, the commit is refused rather than quietly committing both.
//! - **An identity has to exist.** A repository with no `user.name`/`user.email`
//!   produces git's own error; the refusal says how to fix it instead.
//! - **Argument arrays, no shell.** Every call goes through
//!   `session_worktrees::git::GitRunner`, which also disables hooks, clears the
//!   variables that redirect git at another repository, and bounds the run with a
//!   timeout.

use super::*;
use crate::review::commit_guard;
use crate::session_worktrees::git::{GitError, GitRunner};
use std::path::PathBuf;

/// How many outside paths a refusal names before summarising the rest.
const NAMED_CONFLICTS: usize = 5;

pub(super) async fn handle(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let session = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let root = {
        let st = state.lock().await;
        if remote_tools::session_remote_workspace(&st, session)?.is_some() {
            return Err(rpc_err(
                1002,
                "committing is unavailable for a remote workspace",
                "CAPABILITY_UNAVAILABLE",
            ));
        }
        resolve_tool_workspace(&st, session)?
    };
    let root = root.map(PathBuf::from).ok_or_else(|| {
        rpc_err(
            1002,
            "this session has no workspace to commit in",
            "CAPABILITY_UNAVAILABLE",
        )
    })?;
    let runner = GitRunner::default();
    match method {
        "git.status" => status(&runner, &root).await,
        "git.commit" => commit(&runner, &root, params).await,
        other => Err(rpc_err(
            1002,
            format!("unknown git method {other}"),
            "INVALID_PARAMS",
        )),
    }
}

pub(super) fn refused(reason: impl Into<String>) -> Value {
    json!({ "status": "refused", "reason": reason.into() })
}

/// git's own words when a call fails, so a person can act on them.
fn refusal_for(error: GitError) -> Value {
    match error {
        GitError::Missing => refused("git was not found on this machine"),
        GitError::Timeout { secs, .. } => refused(format!("git did not finish within {secs}s")),
        GitError::Spawn(error) => refused(format!("git could not be started: {error}")),
        GitError::Failed { stderr, .. } => {
            let detail = stderr.trim();
            refused(if detail.is_empty() {
                "git refused the commit".to_string()
            } else {
                detail.to_string()
            })
        }
    }
}

/// One `git status --porcelain=v1 -z` entry: the two status columns and a path.
pub(super) fn parse_porcelain_z(raw: &str) -> Vec<(char, char, String)> {
    let mut entries = Vec::new();
    let mut fields = raw.split('\0');
    while let Some(field) = fields.next() {
        if field.len() < 4 {
            continue;
        }
        let mut chars = field.chars();
        let index = chars.next().unwrap_or(' ');
        let worktree = chars.next().unwrap_or(' ');
        // `XY <path>`: the path starts after the two columns and one space.
        let path = &field[3..];
        // A rename or copy reports its source as the next NUL-separated field.
        if matches!(index, 'R' | 'C') || matches!(worktree, 'R' | 'C') {
            let _source = fields.next();
        }
        entries.push((index, worktree, path.to_string()));
    }
    entries
}

pub(super) async fn is_repository(
    runner: &GitRunner,
    root: &std::path::Path,
) -> Result<bool, JsonRpcError> {
    match runner
        .output(root, &["rev-parse", "--is-inside-work-tree"])
        .await
    {
        Ok(output) => Ok(output.success() && output.stdout.trim() == "true"),
        // Not a repository is an answer, not a failure: git exits non-zero and
        // says so, and the panel has to be able to say "this is not a repository".
        Err(GitError::Failed { .. }) => Ok(false),
        Err(error) => Err(rpc_err(1000, format!("git failed: {error}"), "INTERNAL")),
    }
}

async fn staged_paths(
    runner: &GitRunner,
    root: &std::path::Path,
) -> Result<Vec<String>, JsonRpcError> {
    let raw = runner
        .run(root, &["status", "--porcelain=v1", "-z"])
        .await
        .map_err(|error| rpc_err(1000, format!("git status failed: {error}"), "INTERNAL"))?;
    Ok(parse_porcelain_z(&raw)
        .into_iter()
        .filter(|(index, _, path)| *index != ' ' && *index != '?' && !path.is_empty())
        .map(|(_, _, path)| path)
        .collect())
}

async fn status(runner: &GitRunner, root: &std::path::Path) -> Result<Value, JsonRpcError> {
    if !is_repository(runner, root).await? {
        return Ok(json!({ "isRepo": false, "branch": "", "staged": [], "changed": [] }));
    }
    let branch = runner
        .run(root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    let raw = runner
        .run(root, &["status", "--porcelain=v1", "-z"])
        .await
        .map_err(|error| rpc_err(1000, format!("git status failed: {error}"), "INTERNAL"))?;
    let entries = parse_porcelain_z(&raw);
    let staged: Vec<String> = entries
        .iter()
        .filter(|(index, _, path)| *index != ' ' && *index != '?' && !path.is_empty())
        .map(|(_, _, path)| path.clone())
        .collect();
    let changed: Vec<String> = entries
        .into_iter()
        .map(|(_, _, path)| path)
        .filter(|path| !path.is_empty())
        .collect();
    Ok(json!({
        // A repository with no commit yet reports `HEAD`, which is the branch a
        // first commit will land on.
        "branch": if branch.is_empty() || branch == "HEAD" { "main".to_string() } else { branch },
        "isRepo": true,
        "staged": staged,
        "changed": changed,
    }))
}

async fn config_value(runner: &GitRunner, root: &std::path::Path, key: &str) -> Option<String> {
    let output = runner.output(root, &["config", "--get", key]).await.ok()?;
    let value = output.stdout.trim().to_string();
    (!value.is_empty()).then_some(value)
}

async fn commit(
    runner: &GitRunner,
    root: &std::path::Path,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let message = match commit_guard::normalize_message(
        params.get("message").and_then(Value::as_str).unwrap_or(""),
    ) {
        Ok(message) => message,
        Err(commit_guard::Refusal(reason)) => return Ok(refused(reason)),
    };
    let raw_paths = params
        .get("paths")
        .and_then(Value::as_array)
        .ok_or_else(|| rpc_err(1002, "paths required", "INVALID_PARAMS"))?;
    let mut requested: Vec<String> = Vec::with_capacity(raw_paths.len());
    for entry in raw_paths {
        let Some(path) = entry.as_str() else {
            return Err(rpc_err(1002, "paths must be strings", "INVALID_PARAMS"));
        };
        requested.push(path.to_string());
    }
    let paths = match commit_guard::reviewed_paths(&requested) {
        Ok(paths) => paths,
        Err(commit_guard::Refusal(reason)) => return Ok(refused(reason)),
    };
    // Lexical checks passed; this refuses a symlink that leaves the workspace.
    for path in &paths {
        if let Err(commit_guard::Refusal(reason)) = commit_guard::confine(root, path) {
            return Ok(refused(reason));
        }
    }
    if !is_repository(runner, root).await? {
        return Ok(refused("this workspace is not a git repository"));
    }

    let staged = staged_paths(runner, root).await?;
    let outside = commit_guard::index_conflict(&staged, &paths);
    if !outside.is_empty() {
        let named: Vec<&str> = outside
            .iter()
            .take(NAMED_CONFLICTS)
            .map(String::as_str)
            .collect();
        let rest = outside.len().saturating_sub(named.len());
        let tail = if rest > 0 {
            format!(" and {rest} more")
        } else {
            String::new()
        };
        let named = format!("{}{tail}", named.join(", "));
        return Ok(refused(format!(
            "the index also holds {} file(s) this review does not cover ({named}); \
             commit or unstage them first",
            outside.len(),
        )));
    }

    if config_value(runner, root, "user.name").await.is_none()
        || config_value(runner, root, "user.email").await.is_none()
    {
        return Ok(refused(
            "git has no user.name and user.email in this repository; \
             set them (git config user.name \"…\" / user.email \"…\") and commit again",
        ));
    }

    let mut add: Vec<&str> = vec!["add", "--"];
    add.extend(paths.iter().map(String::as_str));
    if let Err(error) = runner.run(root, &add).await {
        return Ok(refusal_for(error));
    }

    let mut commit_args: Vec<&str> = vec!["commit", "-m", message.as_str(), "--"];
    commit_args.extend(paths.iter().map(String::as_str));
    let output = match runner.output(root, &commit_args).await {
        Ok(output) => output,
        Err(error) => return Ok(refusal_for(error)),
    };
    if !output.success() {
        let detail = output.stderr.trim();
        return Ok(refused(if detail.is_empty() {
            "git refused the commit".to_string()
        } else {
            detail.to_string()
        }));
    }

    let commit = runner
        .run(root, &["rev-parse", "HEAD"])
        .await
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    Ok(json!({ "status": "committed", "commit": commit, "paths": paths }))
}

#[cfg(test)]
mod tests {
    use super::parse_porcelain_z;

    #[test]
    fn porcelain_entries_keep_their_two_status_columns() {
        // Staged modification, unstaged modification, untracked.
        let raw = "M  src/a.ts\0 M src/b.ts\0?? notes.md\0";
        let entries = parse_porcelain_z(raw);
        assert_eq!(
            entries,
            vec![
                ('M', ' ', "src/a.ts".to_string()),
                (' ', 'M', "src/b.ts".to_string()),
                ('?', '?', "notes.md".to_string()),
            ]
        );
    }

    #[test]
    fn a_rename_consumes_its_source_path() {
        // `R  new\0old\0` — the source must not be read as its own entry.
        let raw = "R  src/new.ts\0src/old.ts\0 M src/other.ts\0";
        let entries = parse_porcelain_z(raw);
        assert_eq!(
            entries,
            vec![
                ('R', ' ', "src/new.ts".to_string()),
                (' ', 'M', "src/other.ts".to_string()),
            ]
        );
    }

    #[test]
    fn junk_fields_are_ignored_rather_than_panicking() {
        assert!(parse_porcelain_z("").is_empty());
        assert!(parse_porcelain_z("\0\0").is_empty());
        assert!(parse_porcelain_z("M").is_empty());
    }
}
