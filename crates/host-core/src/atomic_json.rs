//! Crash-safe JSON config writes.
//!
//! A plain `fs::write` truncates the target before the new bytes land. A crash,
//! a full disk or a killed process in that window leaves a half-written file
//! behind, and a config file is read back on the next boot — so the loss is
//! permanent and the symptom (startup with default settings, or a parse error)
//! says nothing about the cause.
//!
//! Three pieces:
//!
//! - [`write_atomic`] — stage the bytes in a sibling temp file, flush and sync
//!   them, then rename over the target. A rename within one directory is atomic,
//!   so a concurrent reader sees either the whole old file or the whole new one.
//! - [`update_atomic`] — read the existing object, let the caller mutate it, and
//!   write it back atomically. Fields the caller did not touch survive, which is
//!   what stops a hand-edited config from being flattened by the next save.
//! - [`EchoGuard`] — a writer that also watches its own directory has to
//!   recognize its own change coming back as an event, or it reloads in a loop.
//!
//! What this does *not* do: create parent directories (a caller asking to write
//! into a missing directory has a bug upstream), merge concurrent writers (last
//! writer wins, which is what a single-user config wants), or preserve file
//! permissions beyond what a rename carries.

use anyhow::{Context, Result};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Distinguishes temp files written by this process in the same directory.
static STAGE_COUNTER: AtomicU64 = AtomicU64::new(0);

/// How long a written hash is remembered as "ours" by [`EchoGuard`].
pub const DEFAULT_ECHO_WINDOW: Duration = Duration::from_secs(2);

/// Write `value` as pretty JSON, atomically.
pub fn write_atomic(path: &Path, value: &Value) -> Result<()> {
    let bytes = serde_json::to_vec_pretty(value).context("serialize json")?;
    write_bytes_atomic(path, &bytes)
}

/// Write raw bytes atomically. The bytes are staged next to `path`, synced, and
/// renamed into place.
pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let dir = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "config.json".to_string());
    let nonce = STAGE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let staged = dir.join(format!(".{name}.stage-{}-{nonce}", std::process::id()));

    let stage = || -> Result<()> {
        let mut file =
            fs::File::create(&staged).with_context(|| format!("create {}", staged.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("write {}", staged.display()))?;
        file.flush().context("flush staged bytes")?;
        // Without this the rename can land before the bytes reach the device,
        // which is exactly the crash window this function exists to close.
        if let Err(err) = file.sync_all() {
            // Some filesystems refuse fsync; the rename still gives us
            // all-or-nothing visibility, so this is not fatal.
            eprintln!("[atomic_json] sync {} failed: {err}", staged.display());
        }
        Ok(())
    };
    if let Err(err) = stage() {
        let _ = fs::remove_file(&staged);
        return Err(err);
    }
    if let Err(err) = rename_over(&staged, path) {
        let _ = fs::remove_file(&staged);
        return Err(err);
    }
    Ok(())
}

/// `fs::rename` with a few short retries: on Windows a reader holding the
/// target open makes the replace fail transiently, and the writer should not
/// lose the update over that.
fn rename_over(from: &Path, to: &Path) -> Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                attempt += 1;
                if attempt >= 3 {
                    return Err(
                        anyhow::Error::from(err).context(format!("replace {}", to.display()))
                    );
                }
                std::thread::sleep(Duration::from_millis(10 * attempt));
            }
        }
    }
}

/// Read a JSON object from `path`. A missing file is an empty object, which is
/// the first-boot case.
///
/// A file that exists but is not a JSON object is an error rather than a blank
/// slate: silently overwriting it would destroy whatever the user meant by it.
pub fn read_object(path: &Path) -> Result<Map<String, Value>> {
    match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Ok(map),
            Ok(_) => anyhow::bail!("{} is not a JSON object", path.display()),
            Err(err) => Err(anyhow::Error::from(err).context(format!(
                "{} is not valid JSON; refusing to overwrite it",
                path.display()
            ))),
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(err) => Err(anyhow::Error::from(err).context(format!("read {}", path.display()))),
    }
}

/// Read-modify-write a JSON object atomically.
///
/// Returns `true` when the file changed. A mutation that leaves the object
/// byte-for-byte identical skips the write entirely, which keeps a no-op save
/// from triggering watchers and from churning the file's timestamp.
pub fn update_atomic<F>(path: &Path, mutate: F) -> Result<bool>
where
    F: FnOnce(&mut Map<String, Value>) -> Result<()>,
{
    let mut map = read_object(path)?;
    let before = Value::Object(map.clone());
    mutate(&mut map)?;
    let after = Value::Object(map);
    if before == after {
        return Ok(false);
    }
    write_atomic(path, &after)?;
    Ok(true)
}

/// Remembers the hashes this process just wrote, so a directory watcher can
/// tell an echo of its own write from a genuine external change.
///
/// Entries expire after the window: a second external change that happens to
/// produce identical content within the window is indistinguishable from an
/// echo, and treating it as an echo costs one skipped reload rather than a
/// reload loop, which is the better failure.
#[derive(Debug)]
pub struct EchoGuard {
    window: Duration,
    entries: Mutex<HashMap<PathBuf, (String, Instant)>>,
}

impl EchoGuard {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// A guard with [`DEFAULT_ECHO_WINDOW`].
    pub fn with_default_window() -> Self {
        Self::new(DEFAULT_ECHO_WINDOW)
    }

    /// Record that this process just wrote `bytes` to `path`.
    pub fn record(&self, path: &Path, bytes: &[u8]) {
        let Ok(mut entries) = self.entries.lock() else {
            return;
        };
        let now = Instant::now();
        entries.retain(|_, (_, at)| now.saturating_duration_since(*at) < self.window);
        entries.insert(path.to_path_buf(), (hash(bytes), now));
    }

    /// True when `bytes` at `path` match a write this process made inside the
    /// window — an echo, not a change.
    pub fn is_echo(&self, path: &Path, bytes: &[u8]) -> bool {
        let Ok(entries) = self.entries.lock() else {
            return false;
        };
        let Some((recorded, at)) = entries.get(path) else {
            return false;
        };
        Instant::now().saturating_duration_since(*at) < self.window && *recorded == hash(bytes)
    }

    /// Forget everything. Used when a writer gives up on a file.
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    #[test]
    fn writes_a_new_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        write_atomic(&path, &json!({ "a": 1 })).expect("write");
        let back: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back, json!({ "a": 1 }));
    }

    #[test]
    fn overwrites_an_existing_file_completely() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, r#"{"old":true}"#).unwrap();
        write_atomic(&path, &json!({ "new": true })).expect("write");
        let back: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back, json!({ "new": true }));
    }

    #[test]
    fn leaves_no_stage_files_behind() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        write_atomic(&path, &json!({ "a": 1 })).expect("write");
        let strays: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.contains(".stage-"))
            .collect();
        assert!(strays.is_empty(), "stray stage files: {strays:?}");
    }

    #[test]
    fn missing_directory_is_an_error() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("no-such-dir").join("config.json");
        assert!(write_atomic(&path, &json!({})).is_err());
    }

    #[test]
    fn update_preserves_untouched_keys() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{"kept":"hand-edited","touched":1,"nested":{"a":1}}"#,
        )
        .unwrap();
        let wrote = update_atomic(&path, |map| {
            map.insert("touched".to_string(), json!(2));
            Ok(())
        })
        .expect("update");
        assert!(wrote);
        let back: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back["kept"], json!("hand-edited"));
        assert_eq!(back["touched"], json!(2));
        assert_eq!(back["nested"]["a"], json!(1));
    }

    #[test]
    fn update_skips_a_no_op_write() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, r#"{"a":1}"#).unwrap();
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        let wrote = update_atomic(&path, |_map| Ok(())).expect("update");
        assert!(!wrote, "an unchanged object must not be rewritten");
        let after = fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn update_treats_a_missing_file_as_empty() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("fresh.json");
        let wrote = update_atomic(&path, |map| {
            map.insert("first".to_string(), json!(true));
            Ok(())
        })
        .expect("update");
        assert!(wrote);
        let back: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(back, json!({ "first": true }));
    }

    #[test]
    fn update_refuses_to_clobber_broken_json() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        fs::write(&path, "{ not json").unwrap();
        let err = update_atomic(&path, |map| {
            map.insert("a".to_string(), json!(1));
            Ok(())
        })
        .expect_err("must refuse");
        assert!(err.to_string().contains("refusing to overwrite"), "{err}");
        // The original bytes are still there.
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ not json");
    }

    #[test]
    fn read_object_rejects_non_objects() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("array.json");
        fs::write(&path, "[1,2,3]").unwrap();
        assert!(read_object(&path).is_err());
    }

    #[test]
    fn echo_guard_matches_its_own_write() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        let guard = EchoGuard::with_default_window();
        let bytes = br#"{"a":1}"#;
        guard.record(&path, bytes);
        assert!(guard.is_echo(&path, bytes));
    }

    #[test]
    fn echo_guard_ignores_different_content() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        let guard = EchoGuard::with_default_window();
        guard.record(&path, br#"{"a":1}"#);
        assert!(!guard.is_echo(&path, br#"{"a":2}"#));
    }

    #[test]
    fn echo_guard_ignores_another_path() {
        let dir = TempDir::new().unwrap();
        let guard = EchoGuard::with_default_window();
        guard.record(&dir.path().join("one.json"), b"same");
        assert!(!guard.is_echo(&dir.path().join("two.json"), b"same"));
    }

    #[test]
    fn echo_guard_expires_after_its_window() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("config.json");
        let guard = EchoGuard::new(Duration::from_millis(20));
        guard.record(&path, b"bytes");
        std::thread::sleep(Duration::from_millis(40));
        assert!(!guard.is_echo(&path, b"bytes"));
    }
}
