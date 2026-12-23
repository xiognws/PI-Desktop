//! Moving the checkout to another branch, from the composer's branch picker.
//!
//! `git_rpc` deliberately keeps the working tree still: committing names paths
//! and never runs anything that moves HEAD, and a regression test asserts that.
//! Switching branches is the first host action that does move it, so it lives
//! here, behind its own refusals (ADR 0479):
//!
//! - **Only a listed local branch.** The request is matched against the branch
//!   names read a moment earlier, so `-b`, a revision, a remote ref or a path
//!   cannot arrive as one; a name that could read as an option is refused before
//!   git is asked.
//! - **Nothing uncommitted goes along.** A checkout carries unstaged and staged
//!   edits to the next branch under the same paths — or fails halfway. While git
//!   reports a tracked change, the switch is refused and names what is in the way.
//!   Untracked files do not block: git keeps them where they are.
//! - **Local repositories only.** A remote workspace has its own host, and its
//!   local counterpart would be a different checkout.
//! - **Argument arrays, no shell, hooks disabled.** Every call goes through
//!   `session_worktrees::git::GitRunner`, exactly like the commit path.

use super::*;
use crate::session_worktrees::git::{GitError, GitRunner};
use std::path::PathBuf;

/// Branches the picker lists before it says there are more.
const MAX_BRANCHES: usize = 200;
/// A refname is at most 255 bytes; anything longer is not a branch of ours.
const MAX_BRANCH_BYTES: usize = 255;
/// How many blocking paths a refusal names before summarising the rest.
const NAMED_BLOCKERS: usize = 3;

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
                "switching branches is unavailable for a remote workspace",
                "CAPABILITY_UNAVAILABLE",
            ));
        }
        resolve_tool_workspace(&st, session)?
    };
    let root = root.map(PathBuf::from).ok_or_else(|| {
        rpc_err(
            1002,
            "this session has no workspace to read branches in",
            "CAPABILITY_UNAVAILABLE",
        )
    })?;
    let runner = GitRunner::default();
    match method {
        "git.branches" => branches(&runner, &root).await,
        "git.checkout" => checkout(&runner, &root, params).await,
        other => Err(rpc_err(
            1002,
            format!("unknown git method {other}"),
            "INVALID_PARAMS",
        )),
    }
}

/// Could this string be a branch name of this repository?
///
/// The list match is what actually decides; this only keeps a hostile shape from
/// reaching git at all. `git check-ref-format` is not run: it would be a second
/// process for an answer the list already gave.
fn branch_name_is_plausible(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_BRANCH_BYTES
        && !name.starts_with('-')
        && !name.contains("..")
        && !name.contains("@{")
        && !name.ends_with('.')
        && !name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "\\:?*[".contains(c))
}

/// Split `for-each-ref` output into branch names, keeping the order git gave.
fn branch_names(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|line| branch_name_is_plausible(line))
        .map(str::to_string)
        .collect()
}

/// Tracked paths whose work would move with a checkout, in status order.
///
/// Untracked entries are `??`; they stay put across a switch and are not a
/// blocker. Everything else — staged, unstaged, conflicted — is.
fn tracked_blockers(raw: &str) -> Vec<String> {
    super::git_rpc::parse_porcelain_z(raw)
        .into_iter()
        .filter(|(index, _, path)| *index != '?' && !path.is_empty())
        .map(|(_, _, path)| path)
        .collect()
}

async fn current_branch(runner: &GitRunner, root: &std::path::Path) -> String {
    match runner
        .run(root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await
    {
        // `HEAD` is what git answers on a detached HEAD; it is not a branch, so
        // the picker marks nothing as current rather than inventing a name.
        Ok(value) => {
            let name = value.trim().to_string();
            if name == "HEAD" {
                String::new()
            } else {
                name
            }
        }
        Err(_) => String::new(),
    }
}

async fn listed_branches(
    runner: &GitRunner,
    root: &std::path::Path,
) -> Result<(Vec<String>, bool), JsonRpcError> {
    let raw = runner
        .run(
            root,
            &[
                "for-each-ref",
                "refs/heads",
                "--format=%(refname:short)",
                "--sort=refname",
            ],
        )
        .await
        .map_err(|error| {
            rpc_err(
                1000,
                format!("git could not list branches: {error}"),
                "INTERNAL",
            )
        })?;
    let mut names = branch_names(&raw);
    let truncated = names.len() > MAX_BRANCHES;
    names.truncate(MAX_BRANCHES);
    Ok((names, truncated))
}

async fn branches(runner: &GitRunner, root: &std::path::Path) -> Result<Value, JsonRpcError> {
    if !super::git_rpc::is_repository(runner, root).await? {
        return Ok(json!({ "isRepo": false, "current": "", "branches": [] }));
    }
    let current = current_branch(runner, root).await;
    let (names, truncated) = listed_branches(runner, root).await?;
    Ok(json!({
        "isRepo": true,
        "current": current,
        "branches": names,
        "truncated": truncated.then_some(true),
    }))
}

async fn checkout(
    runner: &GitRunner,
    root: &std::path::Path,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let requested = params
        .get("branch")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !branch_name_is_plausible(requested) {
        return Ok(super::git_rpc::refused("that is not a branch name"));
    }
    if !super::git_rpc::is_repository(runner, root).await? {
        return Ok(super::git_rpc::refused(
            "this workspace is not a git repository",
        ));
    }
    let (names, _) = listed_branches(runner, root).await?;
    if !names.iter().any(|name| name == requested) {
        return Ok(super::git_rpc::refused(
            "this repository has no local branch by that name",
        ));
    }
    if current_branch(runner, root).await == requested {
        // Already there: no work, and nothing to refuse.
        return Ok(json!({ "status": "switched", "branch": requested }));
    }

    let status = runner
        .run(root, &["status", "--porcelain=v1", "-z"])
        .await
        .map_err(|error| rpc_err(1000, format!("git status failed: {error}"), "INTERNAL"))?;
    let blockers = tracked_blockers(&status);
    if !blockers.is_empty() {
        let named: Vec<&str> = blockers
            .iter()
            .take(NAMED_BLOCKERS)
            .map(String::as_str)
            .collect();
        let rest = blockers.len().saturating_sub(named.len());
        let tail = if rest > 0 {
            format!(" and {rest} more")
        } else {
            String::new()
        };
        return Ok(super::git_rpc::refused(format!(
            "{} file(s) still hold uncommitted work ({}{tail}); commit or discard them first",
            blockers.len(),
            named.join(", ")
        )));
    }

    match runner.run(root, &["checkout", requested]).await {
        Ok(_) => Ok(json!({ "status": "switched", "branch": requested })),
        Err(GitError::Failed { stderr, .. }) => {
            let detail = stderr.trim();
            Ok(super::git_rpc::refused(if detail.is_empty() {
                "git refused to switch branches".to_string()
            } else {
                detail.to_string()
            }))
        }
        Err(error) => Err(rpc_err(1000, format!("git failed: {error}"), "INTERNAL")),
    }
}

#[cfg(test)]
mod tests {
    use super::{branch_name_is_plausible, branch_names, tracked_blockers};

    #[test]
    fn a_branch_list_keeps_gits_order_and_drops_nothing_valid() {
        let raw = "feature/one\nmain\nrelease/2.0\n";
        assert_eq!(
            branch_names(raw),
            vec![
                "feature/one".to_string(),
                "main".to_string(),
                "release/2.0".to_string()
            ]
        );
    }

    #[test]
    fn names_that_could_be_read_as_options_or_revisions_are_not_plausible() {
        for bad in [
            "",
            "-b",
            "--force",
            "main..other",
            "main@{1}",
            "a b",
            "a\tb",
            "refs/heads/main:path",
            "wild*card",
            "bad\\name",
            "trailing.",
        ] {
            assert!(!branch_name_is_plausible(bad), "{bad:?} must be refused");
        }
        for good in ["main", "feature/one", "release/2.0", "fix_issue-42"] {
            assert!(branch_name_is_plausible(good), "{good:?} must be allowed");
        }
    }

    #[test]
    fn only_tracked_work_blocks_a_switch() {
        // staged, unstaged, untracked, rename (which consumes its source).
        let raw = "M  src/a.ts\0 M src/b.ts\0?? notes.md\0R  src/new.ts\0src/old.ts\0";
        assert_eq!(
            tracked_blockers(raw),
            vec![
                "src/a.ts".to_string(),
                "src/b.ts".to_string(),
                "src/new.ts".to_string()
            ]
        );
        assert!(tracked_blockers("?? only-untracked.md\0").is_empty());
        assert!(tracked_blockers("").is_empty());
    }
}

/// The two methods against a real repository: the refusals a unit test cannot
/// see, because they are decided by what git reports about this working tree.
#[cfg(test)]
mod git_backed_tests {
    use super::super::*;
    use crate::agent_capabilities::AGENTS_DIR_ENV;
    use crate::session_worktrees::test_support::{git_cmd, init_repo};
    use tempfile::{tempdir, TempDir};

    struct Fixture {
        data: TempDir,
        root: TempDir,
        session: String,
        state: Arc<Mutex<AppState>>,
    }

    impl Fixture {
        /// A repository on `main` with one commit, plus a `feature/x` branch.
        async fn new() -> Self {
            let data = tempdir().unwrap();
            std::env::set_var(AGENTS_DIR_ENV, data.path().join("no-agents-root"));
            let root = tempdir().unwrap();
            init_repo(root.path());
            git_cmd(root.path(), &["branch", "feature/x"]);
            let mut app = AppState::open(data.path()).unwrap();
            app.handshook = true;
            let state = Arc::new(Mutex::new(app));
            let created = handle_request(
                state.clone(),
                "session.create",
                json!({"mode":"agent", "projectPath":root.path().to_string_lossy()}),
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap();
            let session = created["id"]
                .as_str()
                .or_else(|| created["session"]["id"].as_str())
                .expect("session id")
                .to_owned();
            Self {
                data,
                root,
                session,
                state,
            }
        }

        async fn call(&self, method: &str, mut params: Value) -> Value {
            params["sessionId"] = json!(self.session);
            handle_request(
                self.state.clone(),
                method,
                params,
                mpsc::unbounded_channel().0,
            )
            .await
            .unwrap()
        }

        fn head(&self) -> String {
            git_cmd(self.root.path(), &["rev-parse", "--abbrev-ref", "HEAD"])
                .trim()
                .to_string()
        }

        fn write(&self, name: &str, text: &str) {
            std::fs::write(self.root.path().join(name), text).unwrap();
        }
    }

    #[tokio::test]
    async fn listing_names_the_current_branch_and_every_local_one() {
        let fixture = Fixture::new().await;
        let listed = fixture.call("git.branches", json!({})).await;
        assert_eq!(listed["isRepo"], json!(true));
        assert_eq!(listed["current"], json!("main"));
        let names: Vec<&str> = listed["branches"]
            .as_array()
            .expect("branch list")
            .iter()
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(names, vec!["feature/x", "main"]);
        drop(fixture.data);
    }

    #[tokio::test]
    async fn a_listed_branch_is_switched_and_head_moves() {
        let fixture = Fixture::new().await;
        let result = fixture
            .call("git.checkout", json!({"branch":"feature/x"}))
            .await;
        assert_eq!(result["status"], json!("switched"));
        assert_eq!(result["branch"], json!("feature/x"));
        assert_eq!(fixture.head(), "feature/x");
        drop(fixture.data);
    }

    #[tokio::test]
    async fn uncommitted_tracked_work_blocks_the_switch_and_head_stays() {
        let fixture = Fixture::new().await;
        // On `main`, edit a tracked file without committing it.
        fixture.write("README.md", "local edit\n");
        let result = fixture
            .call("git.checkout", json!({"branch":"feature/x"}))
            .await;
        assert_eq!(result["status"], json!("refused"));
        let reason = result["reason"].as_str().unwrap_or_default();
        assert!(
            reason.contains("README.md"),
            "the refusal must name the blocking path, got {reason:?}"
        );
        assert_eq!(fixture.head(), "main", "HEAD must not move");
        drop(fixture.data);
    }

    #[tokio::test]
    async fn untracked_files_do_not_block_and_come_along_untouched() {
        let fixture = Fixture::new().await;
        fixture.write("scratch.txt", "not committed\n");
        let result = fixture
            .call("git.checkout", json!({"branch":"feature/x"}))
            .await;
        assert_eq!(result["status"], json!("switched"));
        assert_eq!(fixture.head(), "feature/x");
        assert!(
            fixture.root.path().join("scratch.txt").exists(),
            "an untracked file keeps its place across a switch"
        );
        drop(fixture.data);
    }

    #[tokio::test]
    async fn a_name_that_was_not_listed_is_refused_without_running_git() {
        let fixture = Fixture::new().await;
        for branch in [
            "-b",
            "--detach",
            "main..feature/x",
            "refs/heads/main",
            "nope",
        ] {
            let result = fixture.call("git.checkout", json!({"branch":branch})).await;
            assert_eq!(
                result["status"],
                json!("refused"),
                "{branch} must be refused"
            );
            assert_eq!(fixture.head(), "main");
        }
        drop(fixture.data);
    }
}
