//! Marker scan for an artifact's `cleanOf` list (ADR 0424, amendment).
//!
//! The cleanup stage had to *say* that instrumentation was removed; this makes
//! the host check. The convention that makes it mechanical is one distinctive
//! marker: the debug prompt tells the agent to put `PI_DEBUG` in every temporary
//! print or log, so removing them is a search rather than a memory.
//!
//! The walk is deliberately small and predictable: a fixed skip list of build and
//! vendor directories, text files only, a byte cap per file, a cap on files
//! visited, and a cap on reported hits. A gate that reads a whole monorepo is a
//! gate that hangs a turn; a gate that reports four hundred hits is a wall of text
//! the model skips.

use std::fs;
use std::io::Read;
use std::path::Path;

/// Directories never scanned: build output, vendored code, version control.
const SKIP_DIRS: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "vendor",
    ".venv",
    "venv",
    "__pycache__",
    ".next",
    ".turbo",
    ".cache",
    // The run's own artifacts; the previous stage's notes legitimately mention the
    // marker, and flagging them would make the gate impossible to pass.
    ".pi",
];

/// Largest file read while scanning.
const MAX_FILE_BYTES: u64 = 512 * 1024;

/// Files visited before the scan stops and reports that it stopped.
const MAX_FILES: usize = 20_000;

/// Hits reported before the list is truncated.
const MAX_HITS: usize = 20;

/// One place a marker was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkerHit {
    pub path: String,
    pub line: usize,
}

/// Where a marker still lives.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ScanResult {
    pub hits: Vec<MarkerHit>,
    /// Hits beyond `MAX_HITS`, counted but not listed.
    pub more: usize,
    /// True when the walk stopped at `MAX_FILES`: the answer is "none in what I
    /// looked at", which the gate must not present as "none".
    pub truncated: bool,
}

impl ScanResult {
    pub fn is_clean(&self) -> bool {
        self.hits.is_empty() && self.more == 0 && !self.truncated
    }
}

/// Search `root` for every marker. Empty markers are ignored by the caller's
/// validation, not here.
pub fn scan_markers(root: &Path, markers: &[String]) -> ScanResult {
    let mut result = ScanResult::default();
    if markers.is_empty() {
        return result;
    }
    let needles: Vec<&str> = markers.iter().map(|marker| marker.as_str()).collect();
    let mut visited = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                let skip = path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| SKIP_DIRS.contains(&name));
                if !skip {
                    stack.push(path);
                }
                continue;
            }
            visited += 1;
            if visited > MAX_FILES {
                result.truncated = true;
                return result;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.len() > MAX_FILE_BYTES {
                continue;
            }
            let Some(text) = read_text(&path, metadata.len()) else {
                continue;
            };
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            for (index, line) in text.lines().enumerate() {
                if needles.iter().any(|needle| line.contains(needle)) {
                    if result.hits.len() < MAX_HITS {
                        result.hits.push(MarkerHit {
                            path: relative.clone(),
                            line: index + 1,
                        });
                    } else {
                        result.more += 1;
                    }
                }
            }
        }
    }
    result
}

/// Read a file as UTF-8 text; a binary or undecodable file is not ours to judge.
fn read_text(path: &Path, length: u64) -> Option<String> {
    let mut buffer = Vec::with_capacity(length as usize);
    let mut file = fs::File::open(path).ok()?;
    file.by_ref()
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut buffer)
        .ok()?;
    if buffer.len() as u64 > MAX_FILE_BYTES {
        return None;
    }
    String::from_utf8(buffer).ok()
}

/// The gate's message for a scan that found the marker.
pub fn describe(result: &ScanResult) -> String {
    let mut places: Vec<String> = result
        .hits
        .iter()
        .map(|hit| format!("{}:{}", hit.path, hit.line))
        .collect();
    if result.more > 0 {
        places.push(format!("and {} more", result.more));
    }
    if result.truncated {
        places.push("(scan stopped at the file limit)".into());
    }
    places.join(", ")
}
