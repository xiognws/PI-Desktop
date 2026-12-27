//! Verified-action cache for `script-author`: a script that already passed its
//! assertions is replayed instead of regenerated.
//!
//! e2e's `--strict-cache` idea, reduced to the one thing this workbench needs:
//! the authored script for a case is a pure function of its inputs (the case's
//! text, its clause numbers, the DUT contract), so a fingerprint of those inputs
//! is enough to decide whether the cached file is still the answer. `strict`
//! mode answers `CACHE_MISS` when the entry is gone or stale — it never falls
//! back to a model, because a silent fallback is exactly the "zero model calls"
//! claim nobody can check.
//!
//! Entries live next to the scripts (`<scripts>/.cache/<slug>.json`), not in the
//! database: they are regeneration scratch, they carry the script text, and
//! deleting the directory must cost a regeneration, nothing else.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::error::ApiResult;

use super::hashes;

/// Directory under the project's scripts folder.
pub const CACHE_DIR: &str = ".cache";

fn slug(title: &str) -> String {
    let cleaned: String = title
        .chars()
        .map(|ch| {
            if ch.is_alphanumeric() || ch == '_' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_').to_string();
    let base = if trimmed.is_empty() {
        "case".to_string()
    } else {
        trimmed
    };
    // Long Chinese titles are legal file-name material but unwieldy in error
    // messages; keep the head and let the fingerprint separate two that collide.
    base.chars().take(60).collect()
}

pub fn cache_path(scripts_dir: &Path, title: &str) -> PathBuf {
    scripts_dir
        .join(CACHE_DIR)
        .join(format!("{}.json", slug(title)))
}

/// Fingerprint of the inputs a script is generated from: the case text, its
/// clause numbers, and the contract entry the assertion was derived from.
pub fn fingerprint(title: &str, case: &Value, contract_signature: &str) -> String {
    let steps = case.get("steps").and_then(Value::as_str).unwrap_or("");
    let expected = case.get("expected").and_then(Value::as_str).unwrap_or("");
    let numbers = case
        .get("evidence")
        .and_then(|evidence| evidence.get("numbers"))
        .map(|value| value.to_string())
        .unwrap_or_default();
    let payload = format!("{title}|{steps}|{expected}|{numbers}|{contract_signature}");
    hashes::sha1_prefix(payload.as_bytes(), 16)
}

/// The cached script text when the entry exists and its fingerprint matches.
pub fn lookup(scripts_dir: &Path, title: &str, fingerprint: &str) -> Option<String> {
    let path = cache_path(scripts_dir, title);
    let raw = std::fs::read_to_string(path).ok()?;
    let entry: Value = serde_json::from_str(&raw).ok()?;
    let stored = entry.get("fingerprint").and_then(Value::as_str)?;
    if stored != fingerprint {
        return None;
    }
    entry
        .get("content")
        .and_then(Value::as_str)
        .map(|text| text.to_string())
}

/// Why a strict lookup missed — the message a route turns into 409 CACHE_MISS.
pub fn miss_reason(scripts_dir: &Path, title: &str, fingerprint: &str) -> String {
    let path = cache_path(scripts_dir, title);
    if !path.is_file() {
        return format!("{title}: 没有缓存");
    }
    match std::fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    {
        Some(entry) if entry.get("fingerprint").and_then(Value::as_str) == Some(fingerprint) => {
            format!("{title}: 缓存条目缺少脚本正文")
        }
        _ => format!("{title}: 缓存已过期（输入指纹变了）"),
    }
}

pub fn store(
    scripts_dir: &Path,
    title: &str,
    fingerprint: &str,
    script_name: &str,
    content: &str,
) -> ApiResult<()> {
    let dir = scripts_dir.join(CACHE_DIR);
    std::fs::create_dir_all(&dir)?;
    let entry = json!({
        "title": title,
        "script_name": script_name,
        "fingerprint": fingerprint,
        "content": content,
    });
    std::fs::write(cache_path(scripts_dir, title), entry.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "autotest-cache-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    fn case() -> Value {
        json!({
            "title": "过压保护：4200mV 时断开",
            "steps": "1. 设置电压",
            "expected": "断开",
            "evidence": { "numbers": ["4200mV"] },
        })
    }

    #[test]
    fn a_stored_entry_is_replayed_only_for_the_same_inputs() {
        let dir = scratch("hit");
        let title = "过压保护：4200mV 时断开";
        let fp = fingerprint(title, &case(), "dut.py|过压保护=number:4200:0");
        store(&dir, title, &fp, "case_a.py", "assert dut.ok is True\n").expect("store");
        assert_eq!(
            lookup(&dir, title, &fp).as_deref(),
            Some("assert dut.ok is True\n")
        );

        // Changing the clause number changes the fingerprint: the cached text is
        // no longer the answer for these inputs.
        let mut changed = case();
        changed["evidence"]["numbers"] = json!(["4300mV"]);
        let fp2 = fingerprint(title, &changed, "dut.py|过压保护=number:4200:0");
        assert_ne!(fp, fp2);
        assert!(lookup(&dir, title, &fp2).is_none());
        assert!(
            miss_reason(&dir, title, &fp2).contains("过期"),
            "{}",
            miss_reason(&dir, title, &fp2)
        );

        // A title with no entry at all says so.
        assert!(miss_reason(&dir, "不存在的用例", &fp).contains("没有缓存"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn the_contract_is_part_of_the_fingerprint() {
        let title = "登录失败锁定";
        let left = fingerprint(title, &case(), "dut.py|锁定=bool:True:0");
        let right = fingerprint(title, &case(), "dut.py|锁定=bool:False:0");
        assert_ne!(
            left, right,
            "a different expectation must not reuse the script"
        );
    }

    #[test]
    fn slugs_stay_inside_the_cache_directory() {
        let dir = scratch("slug");
        let path = cache_path(&dir, "../escape/尝试");
        assert!(path.starts_with(dir.join(CACHE_DIR)), "{path:?}");
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        assert!(!name.contains(".."), "{name}");
        assert!(name.ends_with(".json"), "{name}");
        std::fs::remove_dir_all(&dir).ok();
    }
}
