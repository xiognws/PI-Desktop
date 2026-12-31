//! Unified diff parsing.
//!
//! The parser turns `git diff` output into a flat, single-column row list:
//! every deletion occupies its own row, every addition its own row, and hunk
//! headers survive as navigation anchors. That layout is what a side-by-side
//! viewer cannot give a narrow panel, and it is why this does not reuse the
//! paired-diff parser used for review snapshots.
//!
//! Two invariants matter and are both tested:
//!
//! 1. Inside a hunk, a line starting with `---` or `+++` is *content*, not a
//!    file header. The remaining old/new line counts from the `@@` header tell
//!    the two apart.
//! 2. Every row carries the line number a reader would see: the old number for
//!    deletions and context, the new number for additions and context, each
//!    counted from its own side's hunk start.

use anyhow::{Context, Result};
use std::path::Path;
use std::process::Command;

/// Which side of the change a row belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffRowKind {
    /// A ` ` line: unchanged content present on both sides.
    Context,
    /// A `+` line: present only after the change.
    Addition,
    /// A `-` line: present only before the change.
    Deletion,
    /// A `@@ -a,b +c,d @@` header.
    HunkHeader,
    /// A `diff --git`, `index`, `new file mode` … line.
    Meta,
}

/// One rendered row.
#[derive(Debug, Clone)]
pub struct DiffRow {
    pub kind: DiffRowKind,
    /// Line number in the pre-change file, when the row has one.
    pub old_line_no: Option<u64>,
    /// Line number in the post-change file, when the row has one.
    pub new_line_no: Option<u64>,
    /// Row text with the diff marker removed for content rows, verbatim for
    /// meta and hunk-header rows.
    pub text: String,
}

/// One file's parsed diff.
#[derive(Debug, Clone)]
pub struct DiffFile {
    /// Path from `--- a/…`, when the file exists before the change.
    pub old_path: Option<String>,
    /// Path from `+++ b/…`, when the file exists after the change.
    pub new_path: Option<String>,
    /// Set for `Binary files … differ` entries, which carry no rows.
    pub is_binary: bool,
    pub rows: Vec<DiffRow>,
}

impl DiffFile {
    /// The path a UI should show: the post-change path when the file survives,
    /// otherwise the pre-change path (a deletion).
    pub fn display_path(&self) -> Option<&str> {
        self.new_path.as_deref().or(self.old_path.as_deref())
    }
}

/// Parse the body of a unified diff (`git diff` output).
///
/// Unrecognised lines are skipped rather than treated as an error: a diff is
/// produced by an external tool whose minor format variations should degrade
/// the view, not fail it.
pub fn parse_unified(text: &str) -> Result<Vec<DiffFile>> {
    let mut files: Vec<DiffFile> = Vec::new();
    let mut current: Option<DiffFile> = None;
    // Remaining line counts for the hunk being read. Both zero means "outside a
    // hunk", which is what lets `---`/`+++` be disambiguated.
    let mut old_left: u64 = 0;
    let mut new_left: u64 = 0;
    // Next line number to hand out on each side.
    let mut next_old: u64 = 0;
    let mut next_new: u64 = 0;
    let mut pending_old: Option<String> = None;

    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let in_hunk = old_left > 0 || new_left > 0;

        if line.starts_with("diff --git ") {
            flush(&mut files, &mut current);
            current = Some(empty_file());
            old_left = 0;
            new_left = 0;
            pending_old = None;
            push_meta(&mut current, line);
            continue;
        }

        if line.starts_with("@@") {
            if current.is_none() {
                // A hunk without a preceding `diff --git` still describes one
                // file; keep it rather than dropping the content.
                current = Some(empty_file());
            }
            let (old_start, old_count, new_start, new_count) = parse_hunk_header(line);
            old_left = old_count;
            new_left = new_count;
            next_old = old_start;
            next_new = new_start;
            if let Some(file) = current.as_mut() {
                file.rows.push(DiffRow {
                    kind: DiffRowKind::HunkHeader,
                    old_line_no: None,
                    new_line_no: None,
                    text: line.to_string(),
                });
            }
            continue;
        }

        if !in_hunk {
            if let Some(path) = line.strip_prefix("--- ") {
                pending_old = clean_path(path);
                continue;
            }
            if let Some(path) = line.strip_prefix("+++ ") {
                let new_path = clean_path(path);
                if current.is_none() {
                    current = Some(empty_file());
                }
                if let Some(file) = current.as_mut() {
                    if file.old_path.is_none() {
                        file.old_path = pending_old.take();
                    }
                    file.new_path = new_path;
                }
                continue;
            }
            if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
                if let Some(file) = current.as_mut() {
                    file.is_binary = true;
                }
                continue;
            }
            // `index …`, `new file mode …`, `old mode …`, `similarity index …`
            if !line.is_empty() {
                push_meta(&mut current, line);
            }
            continue;
        }

        // Inside a hunk: the leading byte is the marker.
        let (kind, body) = match line.as_bytes().first() {
            Some(b'+') => (DiffRowKind::Addition, &line[1..]),
            Some(b'-') => (DiffRowKind::Deletion, &line[1..]),
            Some(b'\\') => {
                // `\ No newline at end of file` consumes no line on either side.
                continue;
            }
            Some(b' ') => (DiffRowKind::Context, &line[1..]),
            // Older diffs sometimes omit the space on a blank context line.
            None => (DiffRowKind::Context, ""),
            Some(_) => (DiffRowKind::Context, line),
        };
        let row = match kind {
            DiffRowKind::Addition => {
                let row = DiffRow {
                    kind,
                    old_line_no: None,
                    new_line_no: Some(next_new),
                    text: body.to_string(),
                };
                next_new += 1;
                new_left = new_left.saturating_sub(1);
                row
            }
            DiffRowKind::Deletion => {
                let row = DiffRow {
                    kind,
                    old_line_no: Some(next_old),
                    new_line_no: None,
                    text: body.to_string(),
                };
                next_old += 1;
                old_left = old_left.saturating_sub(1);
                row
            }
            _ => {
                let row = DiffRow {
                    kind: DiffRowKind::Context,
                    old_line_no: Some(next_old),
                    new_line_no: Some(next_new),
                    text: body.to_string(),
                };
                next_old += 1;
                next_new += 1;
                old_left = old_left.saturating_sub(1);
                new_left = new_left.saturating_sub(1);
                row
            }
        };
        let Some(file) = current.as_mut() else {
            continue;
        };
        file.rows.push(row);
    }
    flush(&mut files, &mut current);
    Ok(files)
}

/// Build a diff for a file git does not track, so it can be shown next to
/// tracked changes. The whole body reads as additions.
pub fn synth_untracked(path: &str, content: &str) -> DiffFile {
    let mut lines: Vec<&str> = content.split('\n').collect();
    if matches!(lines.last(), Some(l) if l.is_empty()) {
        lines.pop();
    }
    let mut rows = vec![DiffRow {
        kind: DiffRowKind::HunkHeader,
        old_line_no: None,
        new_line_no: None,
        text: format!("@@ -0,0 +1,{} @@", lines.len().max(1)),
    }];
    for (idx, line) in lines.iter().enumerate() {
        let body = line.strip_suffix('\r').unwrap_or(line);
        rows.push(DiffRow {
            kind: DiffRowKind::Addition,
            old_line_no: None,
            new_line_no: Some(idx as u64 + 1),
            text: body.to_string(),
        });
    }
    DiffFile {
        old_path: None,
        new_path: Some(path.to_string()),
        is_binary: false,
        rows,
    }
}

/// Run `git diff` for the working tree and parse it.
///
/// `--no-color` and `--no-ext-diff` keep the output machine-readable; `HEAD` as
/// the base compares against the last commit, so both staged and unstaged work
/// shows up. A repository with no commit yet fails here, and the caller should
/// fall back to [`synth_untracked`] for everything.
pub fn diff_working_tree(repo: &Path) -> Result<Vec<DiffFile>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["diff", "--no-color", "--no-ext-diff", "HEAD", "--", "."])
        .output()
        .with_context(|| format!("failed to run git diff in {}", repo.display()))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("git diff failed: {}", err.trim());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_unified(&text)
}

fn empty_file() -> DiffFile {
    DiffFile {
        old_path: None,
        new_path: None,
        is_binary: false,
        rows: Vec::new(),
    }
}

fn flush(files: &mut Vec<DiffFile>, current: &mut Option<DiffFile>) {
    if let Some(file) = current.take() {
        if file.is_binary || !file.rows.is_empty() {
            files.push(file);
        }
    }
}

fn push_meta(current: &mut Option<DiffFile>, line: &str) {
    if let Some(file) = current.as_mut() {
        file.rows.push(DiffRow {
            kind: DiffRowKind::Meta,
            old_line_no: None,
            new_line_no: None,
            text: line.to_string(),
        });
    }
}

/// `@@ -a,b +c,d @@` → `(a, b, c, d)`. A spec without a count means one line,
/// and a zero count (a pure insertion or deletion) is kept as zero.
fn parse_hunk_header(line: &str) -> (u64, u64, u64, u64) {
    let mut parts = line.split_whitespace();
    let _ = parts.next(); // "@@"
    let old = parts.next().unwrap_or("-0,0");
    let new = parts.next().unwrap_or("+0,0");
    let (old_start, old_count) = spec(old);
    let (new_start, new_count) = spec(new);
    (old_start, old_count, new_start, new_count)
}

fn spec(raw: &str) -> (u64, u64) {
    let body = raw.trim_start_matches(['-', '+']);
    match body.split_once(',') {
        Some((start, count)) => (start.parse().unwrap_or(0), count.parse().unwrap_or(0)),
        None => (body.parse().unwrap_or(0), 1),
    }
}

/// `a/src/main.rs` → `src/main.rs`; `/dev/null` → none.
fn clean_path(raw: &str) -> Option<String> {
    let trimmed = raw.split('\t').next().unwrap_or(raw).trim();
    if trimmed == "/dev/null" {
        return None;
    }
    Some(
        trimmed
            .strip_prefix("a/")
            .or_else(|| trimmed.strip_prefix("b/"))
            .unwrap_or(trimmed)
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const ONE_FILE: &str = "\
diff --git a/src/a.rs b/src/a.rs
index 111..222 100644
--- a/src/a.rs
+++ b/src/a.rs
@@ -1,3 +1,4 @@
 fn a() {}
-let x = 1;
+let x = 2;
+let y = 3;
 fn b() {}
";

    #[test]
    fn parses_paths_and_rows() {
        let files = parse_unified(ONE_FILE).unwrap();
        assert_eq!(files.len(), 1);
        let f = &files[0];
        assert_eq!(f.old_path.as_deref(), Some("src/a.rs"));
        assert_eq!(f.new_path.as_deref(), Some("src/a.rs"));
        assert!(!f.is_binary);

        let kinds: Vec<_> = f.rows.iter().map(|r| r.kind).collect();
        assert_eq!(
            kinds,
            vec![
                DiffRowKind::Meta,
                DiffRowKind::Meta,
                DiffRowKind::HunkHeader,
                DiffRowKind::Context,
                DiffRowKind::Deletion,
                DiffRowKind::Addition,
                DiffRowKind::Addition,
                DiffRowKind::Context,
            ]
        );
    }

    #[test]
    fn line_numbers_follow_both_sides() {
        let files = parse_unified(ONE_FILE).unwrap();
        let f = &files[0];
        let first_ctx = &f.rows[3];
        assert_eq!(
            (first_ctx.old_line_no, first_ctx.new_line_no),
            (Some(1), Some(1))
        );
        let del = &f.rows[4];
        assert_eq!((del.old_line_no, del.new_line_no), (Some(2), None));
        let first_add = &f.rows[5];
        assert_eq!(
            (first_add.old_line_no, first_add.new_line_no),
            (None, Some(2))
        );
        let last_ctx = &f.rows[7];
        assert_eq!(
            (last_ctx.old_line_no, last_ctx.new_line_no),
            (Some(3), Some(4))
        );
    }

    #[test]
    fn sides_count_from_their_own_hunk_start() {
        // Old side starts at 10, new side at 200: a shared implementation would
        // report the same numbers for both and be wrong on one of them.
        let diff = "\
diff --git a/x.txt b/x.txt
--- a/x.txt
+++ b/x.txt
@@ -10,3 +200,3 @@
 keep
-gone
+added
 keep2
";
        let files = parse_unified(diff).unwrap();
        let f = &files[0];
        // rows[0] is the `diff --git` meta row and rows[1] the hunk header, so
        // the first body row sits at index 2.
        let ctx = &f.rows[2];
        assert_eq!((ctx.old_line_no, ctx.new_line_no), (Some(10), Some(200)));
        let del = &f.rows[3];
        assert_eq!((del.old_line_no, del.new_line_no), (Some(11), None));
        let add = &f.rows[4];
        assert_eq!((add.old_line_no, add.new_line_no), (None, Some(201)));
        let ctx2 = &f.rows[5];
        assert_eq!((ctx2.old_line_no, ctx2.new_line_no), (Some(12), Some(202)));
    }

    #[test]
    fn hunk_body_dashes_are_content_not_headers() {
        // A removed line whose own text starts with "-- " produces a row that
        // begins with "---", which must not be read as a file header.
        let diff = "\
diff --git a/x.txt b/x.txt
--- a/x.txt
+++ b/x.txt
@@ -1,2 +1,1 @@
--- a fake header
 keep
";
        let files = parse_unified(diff).unwrap();
        let f = &files[0];
        assert_eq!(f.old_path.as_deref(), Some("x.txt"));
        let del = f
            .rows
            .iter()
            .find(|r| r.kind == DiffRowKind::Deletion)
            .expect("deletion row");
        assert_eq!(del.text, "-- a fake header");
    }

    #[test]
    fn multi_file_diff_is_split() {
        let diff = "\
diff --git a/one.txt b/one.txt
--- a/one.txt
+++ b/one.txt
@@ -1 +1 @@
-a
+b
diff --git a/two.txt b/two.txt
--- a/two.txt
+++ b/two.txt
@@ -1 +1 @@
-c
+d
";
        let files = parse_unified(diff).unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].new_path.as_deref(), Some("one.txt"));
        assert_eq!(files[1].new_path.as_deref(), Some("two.txt"));
        let add0 = files[0]
            .rows
            .iter()
            .find(|row| row.kind == DiffRowKind::Addition)
            .expect("addition in first file");
        let add1 = files[1]
            .rows
            .iter()
            .find(|row| row.kind == DiffRowKind::Addition)
            .expect("addition in second file");
        // Each file counts from its own hunk start, so both are line 1.
        assert_eq!(add0.new_line_no, Some(1));
        assert_eq!(add1.new_line_no, Some(1));
    }

    #[test]
    fn binary_entries_are_flagged() {
        let diff = "\
diff --git a/img.png b/img.png
index 111..222 100644
Binary files a/img.png and b/img.png differ
";
        let files = parse_unified(diff).unwrap();
        assert_eq!(files.len(), 1);
        assert!(files[0].is_binary);
        assert!(files[0].rows.iter().all(|r| r.kind == DiffRowKind::Meta));
    }

    #[test]
    fn deleted_file_keeps_old_path() {
        let diff = "\
diff --git a/gone.txt b/gone.txt
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
";
        let files = parse_unified(diff).unwrap();
        assert_eq!(files[0].old_path.as_deref(), Some("gone.txt"));
        assert_eq!(files[0].new_path, None);
        assert_eq!(files[0].display_path(), Some("gone.txt"));
        let del = files[0]
            .rows
            .iter()
            .find(|r| r.kind == DiffRowKind::Deletion)
            .unwrap();
        assert_eq!(del.old_line_no, Some(1));
    }

    #[test]
    fn added_file_starts_at_new_one() {
        let diff = "\
diff --git a/new.txt b/new.txt
new file mode 100644
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
";
        let files = parse_unified(diff).unwrap();
        assert_eq!(files[0].old_path, None);
        assert_eq!(files[0].new_path.as_deref(), Some("new.txt"));
        let adds: Vec<_> = files[0]
            .rows
            .iter()
            .filter(|r| r.kind == DiffRowKind::Addition)
            .collect();
        assert_eq!(adds[0].new_line_no, Some(1));
        assert_eq!(adds[1].new_line_no, Some(2));
    }

    #[test]
    fn no_newline_marker_is_dropped() {
        let diff = "\
diff --git a/x.txt b/x.txt
--- a/x.txt
+++ b/x.txt
@@ -1 +1 @@
-a
\\ No newline at end of file
+b
";
        let files = parse_unified(diff).unwrap();
        assert!(files[0]
            .rows
            .iter()
            .all(|r| !r.text.contains("No newline at end of file")));
    }

    #[test]
    fn empty_input_yields_no_files() {
        assert!(parse_unified("").unwrap().is_empty());
        assert!(parse_unified("\n\n").unwrap().is_empty());
    }

    #[test]
    fn synth_untracked_lists_every_line_as_addition() {
        let f = synth_untracked("new.txt", "one\ntwo\n");
        assert_eq!(f.new_path.as_deref(), Some("new.txt"));
        assert_eq!(f.old_path, None);
        let adds: Vec<_> = f
            .rows
            .iter()
            .filter(|r| r.kind == DiffRowKind::Addition)
            .collect();
        assert_eq!(adds.len(), 2);
        assert_eq!(adds[0].new_line_no, Some(1));
        assert_eq!(adds[0].text, "one");
        assert_eq!(adds[1].new_line_no, Some(2));
    }

    #[test]
    fn synth_untracked_handles_empty_content() {
        let f = synth_untracked("empty.txt", "");
        assert_eq!(
            f.rows
                .iter()
                .filter(|r| r.kind == DiffRowKind::Addition)
                .count(),
            0
        );
    }

    #[test]
    fn hunk_spec_without_count_means_one_line() {
        assert_eq!(parse_hunk_header("@@ -5 +7 @@"), (5, 1, 7, 1));
        assert_eq!(parse_hunk_header("@@ -5,3 +7,0 @@"), (5, 3, 7, 0));
        assert_eq!(parse_hunk_header("@@ -10,2 +200,2 @@"), (10, 2, 200, 2));
    }
}
