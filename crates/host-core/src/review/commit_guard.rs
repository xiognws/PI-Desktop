//! What may be committed from the review surface, decided before git runs.
//!
//! Committing is the one thing in the review flow that changes history rather than
//! a file, so the refusals matter more than the happy path. Three of them live here
//! as pure functions, because each is a rule rather than an interaction with git:
//!
//! - a message has to say something, and it travels as a single argument rather
//!   than through a shell, so it is trimmed and bounded here;
//! - a path has to be a plain relative path inside the workspace. A review records
//!   relative paths, but the renderer is the one sending them back, so nothing is
//!   trusted: `..`, absolute paths, drive letters and empty segments are refused;
//! - the index has to hold nothing outside this review. Otherwise `git commit`
//!   would take the user's unrelated staging along with the reviewed files, which
//!   is the one outcome the "commit only the reviewed files" rule exists to prevent.
//!
//! The runner itself (hooks disabled, redirect environment removed, timeouts) is
//! `session_worktrees::git::GitRunner`; this module decides, that module runs.

use std::path::{Component, Path, PathBuf};

/// Longest commit message this surface accepts, in characters.
pub const MAX_MESSAGE_CHARS: usize = 4000;

/// Longest single path this surface accepts, in bytes.
const MAX_PATH_BYTES: usize = 4096;

/// A reason the commit was refused, in words a person can act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal(pub String);

impl Refusal {
    fn new(reason: impl Into<String>) -> Self {
        Self(reason.into())
    }
}

/// The message git will be given: trimmed, non-empty, and bounded.
pub fn normalize_message(raw: &str) -> Result<String, Refusal> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(Refusal::new("a commit message is required"));
    }
    if trimmed.chars().count() > MAX_MESSAGE_CHARS {
        return Err(Refusal::new(format!(
            "the commit message is longer than {MAX_MESSAGE_CHARS} characters"
        )));
    }
    // git reads a leading `-` as an option; `commit -m` takes the value positionally
    // but a message that looks like a flag is refused rather than argued about.
    if trimmed.starts_with('-') {
        return Err(Refusal::new("the commit message cannot start with a dash"));
    }
    Ok(trimmed.to_string())
}

/// A reviewed path as git should see it: relative, forward-slashed, deduplicated.
pub fn normalize_path(raw: &str) -> Result<String, Refusal> {
    let candidate = raw.trim();
    if candidate.is_empty() {
        return Err(Refusal::new("a path is empty"));
    }
    if candidate.len() > MAX_PATH_BYTES {
        return Err(Refusal::new("a path is longer than this surface accepts"));
    }
    let path = Path::new(candidate);
    if path.is_absolute() || candidate.starts_with('/') || candidate.starts_with('\\') {
        return Err(Refusal::new(format!(
            "\"{candidate}\" is not a path inside the workspace"
        )));
    }
    // A drive letter is a Windows absolute path, which `Path::is_absolute` only
    // recognises on Windows: on Unix `C:/Windows/system32` parses as one plain
    // segment named `C:` and would otherwise be handed to git as a file inside
    // the workspace. Reviewed paths are always workspace-relative, so the shape
    // is refused wherever we run (ADR 0464).
    let bytes = candidate.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(Refusal::new(format!(
            "\"{candidate}\" is not a path inside the workspace"
        )));
    }
    // Only plain segments: no `..`, no `.`, no drive letters, no empty segments.
    if path
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(Refusal::new(format!(
            "\"{candidate}\" is not a path inside the workspace"
        )));
    }
    Ok(candidate.replace('\\', "/"))
}

/// Every reviewed path, normalized and sorted, with duplicates collapsed.
pub fn reviewed_paths(raw: &[String]) -> Result<Vec<String>, Refusal> {
    if raw.is_empty() {
        return Err(Refusal::new("this review has no files to commit"));
    }
    let mut paths: Vec<String> = Vec::with_capacity(raw.len());
    for entry in raw {
        let path = normalize_path(entry)?;
        if !paths.contains(&path) {
            paths.push(path);
        }
    }
    paths.sort();
    if paths.is_empty() {
        return Err(Refusal::new("this review has no files to commit"));
    }
    Ok(paths)
}

/// The staged paths that this review does not cover.
///
/// Empty means the index holds exactly this review (or less), so committing cannot
/// carry anything the user did not review.
pub fn index_conflict(staged: &[String], reviewed: &[String]) -> Vec<String> {
    let reviewed: Vec<String> = reviewed
        .iter()
        .map(|path| path.replace('\\', "/"))
        .collect();
    let mut outside: Vec<String> = staged
        .iter()
        .map(|path| path.replace('\\', "/"))
        .filter(|path| !path.is_empty() && !reviewed.contains(path))
        .collect();
    outside.sort();
    outside.dedup();
    outside
}

/// Resolve a normalized relative path against the workspace root.
///
/// The lexical check already ran in `normalize_path`; this refuses the remaining
/// case a lexer cannot see — a symlink inside the workspace that points out of it.
pub fn confine(root: &Path, relative: &str) -> Result<PathBuf, Refusal> {
    let joined = root.join(relative);
    let canonical = crate::workspace::simple_canonicalize(&joined)
        .map_err(|error| Refusal::new(format!("\"{relative}\" could not be resolved: {error}")))?;
    let canonical_root = crate::workspace::simple_canonicalize(root).map_err(|error| {
        Refusal::new(format!("the workspace root could not be resolved: {error}"))
    })?;
    if !canonical.starts_with(&canonical_root) {
        return Err(Refusal::new(format!(
            "\"{relative}\" resolves outside the workspace"
        )));
    }
    Ok(canonical)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refusal<T>(result: Result<T, Refusal>) -> String {
        match result {
            Ok(_) => panic!("expected a refusal"),
            Err(Refusal(reason)) => reason,
        }
    }

    #[test]
    fn a_message_has_to_say_something() {
        assert_eq!(
            normalize_message("  fix: a thing  ").unwrap(),
            "fix: a thing"
        );
        assert!(refusal(normalize_message("   ")).contains("required"));
        assert!(refusal(normalize_message("\n\t")).contains("required"));
        assert!(refusal(normalize_message("--amend")).contains("dash"));
        assert!(refusal(normalize_message(&"x".repeat(MAX_MESSAGE_CHARS + 1))).contains("longer"));
    }

    #[test]
    fn a_path_has_to_stay_inside_the_workspace() {
        assert_eq!(normalize_path("src/app.ts").unwrap(), "src/app.ts");
        assert_eq!(normalize_path("src\\app.ts").unwrap(), "src/app.ts");
        for outside in [
            "/etc/passwd",
            "C:/Windows/system32",
            "c:\\windows\\system32",
            "../secrets",
            "src/../../secrets",
            "./src/app.ts",
            "",
            "  ",
        ] {
            let reason = refusal(normalize_path(outside));
            assert!(
                reason.contains("inside the workspace") || reason.contains("empty"),
                "{outside} -> {reason}"
            );
        }
    }

    #[test]
    fn reviewed_paths_are_deduplicated_and_sorted() {
        let paths = reviewed_paths(&[
            "src/b.ts".to_string(),
            "src\\a.ts".to_string(),
            "src/b.ts".to_string(),
        ])
        .unwrap();
        assert_eq!(paths, vec!["src/a.ts".to_string(), "src/b.ts".to_string()]);
        assert!(refusal(reviewed_paths(&[])).contains("no files"));
        assert!(refusal(reviewed_paths(&["../x".to_string()])).contains("inside"));
    }

    #[test]
    fn staged_work_outside_the_review_is_named() {
        let reviewed = vec!["src/a.ts".to_string(), "src/b.ts".to_string()];
        assert!(index_conflict(&[], &reviewed).is_empty());
        assert!(index_conflict(&["src/a.ts".to_string()], &reviewed).is_empty());
        // Backslashes from git on Windows are the same path.
        assert!(index_conflict(&["src\\b.ts".to_string()], &reviewed).is_empty());
        assert_eq!(
            index_conflict(&["src/a.ts".to_string(), "notes.md".to_string()], &reviewed),
            vec!["notes.md".to_string()]
        );
    }

    #[test]
    fn a_symlink_out_of_the_workspace_is_refused() {
        let temp = tempfile::TempDir::new().unwrap();
        let root = temp.path().join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("inside.ts"), "x").unwrap();
        assert!(confine(&root, "inside.ts").is_ok());

        let outside = temp.path().join("outside.ts");
        std::fs::write(&outside, "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("link.ts")).unwrap();
        #[cfg(windows)]
        if std::os::windows::fs::symlink_file(&outside, root.join("link.ts")).is_err() {
            // Creating a symlink needs a privilege this host may not grant; the
            // lexical half is covered above, so this case is skipped rather than
            // faked.
            return;
        }
        assert!(refusal(match confine(&root, "link.ts") {
            Ok(path) => Ok(path.to_string_lossy().to_string()),
            Err(reason) => Err(reason),
        })
        .contains("outside"));
    }
}
