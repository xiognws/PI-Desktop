//! Archive filesystem helpers for the skill maintenance pass.
//!
//! Ported from the PiWorkspace generation's `package_fs.rs`, narrowed to what
//! this build lacks: the `<root>/.archive` protocol behind curate and
//! restore, the description index the catalog pays for, and the
//! near-duplicate token check. The resource-write half already lives in
//! `user_skills.rs` (added with the review fork), so nothing here restates
//! it.

use super::*;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// The directory a curated skill waits in: `<root>/.archive`.
///
/// Inside the library on purpose, so a restore is one move on the same file
/// system and the archived document keeps every sibling resource beside it.
pub(crate) fn archive_dir(root: &Path) -> PathBuf {
    root.join(ARCHIVE_DIR)
}

/// The ids the archive holds, in the same spelling a scanned record would use.
///
/// The sweep that drops state for deleted documents must not treat an archived
/// skill as deleted: its activation, counters, pin and origin are the reason a
/// restore comes back as the same skill and not as a stranger.
pub(crate) fn archived_ids(root: &Path) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(entries) = fs::read_dir(archive_dir(root)) else {
        return ids;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        let id = if path.is_dir() {
            // A directory-shaped skill is archived whole, `SKILL.md` included.
            path.join("SKILL.md").is_file().then_some(name)
        } else {
            path.extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("md"))
                .then(|| {
                    path.file_stem()
                        .map(|stem| stem.to_string_lossy().to_string())
                        .unwrap_or_default()
                })
        };
        if let Some(id) = id.filter(|id| valid_id(id)) {
            ids.insert(id);
        }
    }
    ids
}

/// Where an archived skill sits and where it came from: `(from, to)`.
///
/// The flat shape comes back as `<root>/<id>.md` and the package as
/// `<root>/<id>/`. Both are named after the record id, which is what the
/// archive step wrote, so a restore needs no stored path — and a directory the
/// user later renames cannot send the move somewhere else.
pub(crate) fn archived_skill(root: &Path, id: &str) -> Option<(PathBuf, PathBuf)> {
    let archive = archive_dir(root);
    let flat = archive.join(format!("{id}.md"));
    if flat.is_file() {
        return Some((flat, root.join(format!("{id}.md"))));
    }
    let package = archive.join(id);
    if package.join("SKILL.md").is_file() {
        return Some((package, root.join(id)));
    }
    None
}

/// Is this path a link or a reparse point (Windows junction)?
///
/// `remove_dir_all` follows both, so a poisoned tree inside the library could
/// otherwise delete a directory somewhere else entirely.
pub(crate) fn is_redirect(path: &Path) -> bool {
    let Ok(metadata) = path.symlink_metadata() else {
        return false;
    };
    if metadata.file_type().is_symlink() {
        return true;
    }
    is_reparse_point(&metadata)
}

/// FILE_ATTRIBUTE_REPARSE_POINT: covers junctions, which Rust does not report as
/// symlinks.
#[cfg(windows)]
pub(crate) fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
pub(crate) fn is_reparse_point(_metadata: &std::fs::Metadata) -> bool {
    false
}

/// Remove one skill's files, refusing anything that is not a real skill inside a
/// skills root.
///
/// The same last-line guard the delete path uses, for the same reason: a symlink
/// or junction makes a recursive delete follow the link out of the library, and a
/// path that resolves outside every known root — or to a root itself — would take
/// every installed skill with it. A directory skill goes as a package, because the
/// document and the resources beside it are one skill: leaving `references/` behind
/// would only hand the tidy pass a set of orphans.
pub(crate) fn delete_skill_files(document: &Path, roots: &[PathBuf]) -> Result<()> {
    let resolve = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    // Links are checked before the root test, and on the package directory as well as
    // the document: `canonicalize` resolves *through* a link, so a redirected skill
    // would otherwise be refused as "outside the root" — true, but not the thing to
    // fix — and a junction directory holding a real SKILL.md would send
    // `remove_dir_all` out of the library entirely.
    if is_redirect(document) {
        bail!(
            "SKILL_INVALID: refusing to delete {}: it is a symlink or junction",
            document.display()
        );
    }
    let is_package = document
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("SKILL.md"));
    let package = is_package.then(|| document.parent().unwrap_or(document));
    if let Some(dir) = package {
        if is_redirect(dir) {
            bail!(
                "SKILL_INVALID: refusing to delete {}: the skill directory is a symlink or junction",
                dir.display()
            );
        }
    }
    let resolved = resolve(document);
    let containing = roots.iter().find(|root| {
        let root = resolve(root);
        resolved != root && resolved.starts_with(&root)
    });
    let Some(containing) = containing else {
        bail!(
            "SKILL_INVALID: refusing to delete {}: it does not resolve inside a skills root",
            document.display()
        );
    };
    // `<root>/SKILL.md` is not a skill package: it is a stray document sitting
    // directly in the library, and its package would be the root itself.
    if let Some(dir) = package {
        if dir == containing.as_path() || resolve(dir) == resolve(containing) {
            bail!(
                "SKILL_INVALID: refusing to delete {}: the document sits directly in the skills root",
                document.display()
            );
        }
        fs::remove_dir_all(dir)
            .map_err(|error| anyhow::anyhow!("remove {}: {error}", dir.display()))?;
        return Ok(());
    }
    // The flat form `<root>/<id>.md` is a real skill: only the document goes, and the
    // library it sits in obviously stays. A failure is reported rather than swallowed,
    // so a delete that could not happen never comes back as `true`.
    fs::remove_file(document)
        .map_err(|error| anyhow::anyhow!("remove {}: {error}", document.display()))?;
    Ok(())
}

/// Move one skill out of the catalog and into `<root>/.archive/`.
///
/// `Ok(false)` means the skill stays where it is, because moving it would be
/// wrong or pointless rather than merely inconvenient:
///
/// * a link or junction — its bytes belong to the directory it points at, and
///   the cross-device fallback would delete them;
/// * a document that does not resolve inside this library;
/// * a destination the archive already holds — the pass never overwrites what
///   it finds, and a copy there means the skill is already safe.
///
/// A directory-shaped skill moves as a package, so its `references/` travel
/// with `SKILL.md`; splitting them would hand the skill back incomplete.
pub(crate) fn archive_skill_files(document: &Path, root: &Path, id: &str) -> Result<bool> {
    if !valid_id(id) {
        return Ok(false);
    }
    let resolve = |path: &Path| path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let resolved_root = resolve(root);
    let resolved = resolve(document);
    if resolved == resolved_root || !resolved.starts_with(&resolved_root) {
        return Ok(false);
    }
    if is_redirect(document) {
        return Ok(false);
    }
    let package = directory_skill_root(document, root);
    if package.as_deref().is_some_and(is_redirect) {
        return Ok(false);
    }
    let (from, to) = match package {
        Some(dir) => (dir, archive_dir(root).join(id)),
        None => (
            document.to_path_buf(),
            archive_dir(root).join(format!("{id}.md")),
        ),
    };
    if !from.exists() || to.exists() {
        return Ok(false);
    }
    move_capability_file(&from, &to)?;
    Ok(true)
}

/// Restart a restored document's idle clock.
///
/// A restore is the user asking for the skill back, which is evidence of use —
/// and the move keeps the file's timestamp, so without this the next automatic
/// pass would take the same document out again and the restore would read as a
/// no-op. A timestamp that cannot be written is not a reason to fail: the
/// document is already back either way.
pub(crate) fn touch_document(path: &Path) {
    let _ = crate::file_time::set_modified(path, std::time::SystemTime::now());
}

/// The description length the catalog index pays for on every turn (the same
/// figure is the authoring standard: one sentence, <=60 characters).
pub(crate) const CATALOG_DESCRIPTION_CHARS: usize = 60;

pub(crate) fn check_description(value: &str) -> Result<()> {
    let chars = value.trim().chars().count();
    if chars > CATALOG_DESCRIPTION_CHARS {
        bail!(
            "SKILL_INVALID: description is {chars} characters; the skill catalog shows \
             {CATALOG_DESCRIPTION_CHARS} and is paid for on every turn, so anything longer \
             is truncated there. Shorten it to one sentence of at most \
             {CATALOG_DESCRIPTION_CHARS} characters."
        );
    }
    Ok(())
}

/// Comparable tokens of a skill id: lowercase, split on separators, and a
/// trailing plural `s` dropped so `scripts` and `script` are the same word.
pub(crate) fn skill_tokens(id: &str) -> HashSet<String> {
    id.split(['-', '_', '.', ' '])
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .map(|part| {
            if part.len() > 3 && part.ends_with('s') && !part.ends_with("ss") {
                part.trim_end_matches('s').to_string()
            } else {
                part
            }
        })
        .collect()
}

/// True when one id's tokens contain the other's — the shape of `npm-script`
/// beside `add-npm-script`, or `review` beside `code-review`.
///
/// Deliberately containment and not similarity: `deploy-ios` and
/// `deploy-android` share a token and are two legitimate skills; two versions of
/// one procedure (`deploy-ios-17` / `deploy-ios-18`) are likewise legitimately
/// distinct.
pub(crate) fn skill_ids_overlap(left: &str, right: &str) -> bool {
    if left.eq_ignore_ascii_case(right) {
        return false; // the exact-match check owns that case
    }
    let (left, right) = (skill_tokens(left), skill_tokens(right));
    if left.is_empty() || right.is_empty() {
        return false;
    }
    left.is_subset(&right) || right.is_subset(&left)
}
