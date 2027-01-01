//! Cross-window settings propagation.
//!
//! More than one window may open the same data directory: a second
//! installation, or a launch that names `PI_DESKTOP_DATA_DIR`. Each window owns
//! its own host process, so a settings write made in one of them is invisible to
//! the others unless it is announced. The database is the only thing those
//! processes share, so the writer records its patch in one `kv` row and every
//! host watches that row and forwards what it finds to its own renderer.
//!
//! The row carries no compatibility promise: it is small, rewritten in place,
//! and read only by this loop. A revision already on disk when a host starts
//! belongs to a write made before that window existed — the window's own boot
//! read the same stored settings — so it is not replayed.

use std::collections::HashMap;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::db::{now_ms, Database};
use crate::rpc::send_notification;

/// Namespace and key of the row that carries the last settings write.
pub const SYNC_NS: &str = "runtime";
pub const SYNC_KEY: &str = "settings.sync";

/// How often a host process looks for a write made by another one.
const POLL_INTERVAL: Duration = Duration::from_millis(300);

/// How long an identical patch to the same database folds into the previous
/// write.
///
/// Settings UIs re-submit the value already stored more often than it looks: a
/// switch re-renders, a save button always saves. Every such write bumps `rev`,
/// and every other window then announces a change that changes nothing. Folding
/// repeats inside a short window removes that class of no-op broadcast without
/// ever delaying a real edit — a different value is written immediately.
const COALESCE_WINDOW: Duration = Duration::from_millis(50);

/// The last patch written, per database instance.
///
/// Keyed by the database address so two open directories — a second
/// installation, a test fixture running in parallel — never fold each other's
/// writes. Entries older than [`COALESCE_WINDOW`] are dropped on every
/// insertion, so the map never grows past the number of live databases.
static LAST_PATCH: std::sync::Mutex<Option<HashMap<usize, (String, std::time::Instant)>>> =
    std::sync::Mutex::new(None);

/// Record this host's settings patch for the other windows in the directory.
///
/// A failure here is not a settings failure: the write itself already landed,
/// and a window that cannot publish still applies its own change locally.
///
/// An identical patch (same database, same payload) inside
/// [`COALESCE_WINDOW`] is skipped. Call [`record_uncoalesced`] when the write
/// must happen regardless — on shutdown, or from a test that depends on it.
pub fn record(db: &Database, patch: &Value) -> anyhow::Result<()> {
    let signature = patch.to_string();
    let identity = db as *const Database as usize;
    let folded = match LAST_PATCH.lock() {
        Ok(mut guard) => {
            let last = guard.get_or_insert_with(HashMap::new);
            last.retain(|_, (_, at)| at.elapsed() < COALESCE_WINDOW);
            let repeated = last.get(&identity).is_some_and(|(previous, at)| {
                *previous == signature && at.elapsed() < COALESCE_WINDOW
            });
            if !repeated {
                last.insert(identity, (signature, std::time::Instant::now()));
            }
            repeated
        }
        // A poisoned lock means another thread panicked mid-record; writing
        // this patch is always safe, so do not swallow the caller's write.
        Err(_) => false,
    };
    if folded {
        return Ok(());
    }
    record_uncoalesced(db, patch)
}

/// Record a patch even when it repeats the previous one. This is the write the
/// coalescer in [`record`] wraps.
pub fn record_uncoalesced(db: &Database, patch: &Value) -> anyhow::Result<()> {
    let row = json!({
        "rev": now_ms(),
        "pid": std::process::id(),
        "patch": patch,
    });
    db.kv_set(SYNC_NS, SYNC_KEY, &row)
}

/// The sync row as it stands, or `None` while no write has been made yet.
pub fn read(db: &Database) -> Option<Value> {
    db.kv_get(SYNC_NS, SYNC_KEY).ok().flatten()
}

fn revision(row: &Value) -> i64 {
    row.get("rev").and_then(Value::as_i64).unwrap_or(0)
}

fn writer(row: &Value) -> u64 {
    row.get("pid").and_then(Value::as_u64).unwrap_or(0)
}

/// Forward every patch another host process publishes to this host's renderer.
///
/// `read_row` runs on the polling task instead of taking a database reference,
/// so this module never has to know how the caller guards its state.
pub fn spawn_watcher<F>(tx: mpsc::UnboundedSender<String>, read_row: F) -> JoinHandle<()>
where
    F: Fn() -> Option<Value> + Send + 'static,
{
    // The baseline is read here, not inside the task: the task is polled later,
    // and a write that lands in between would be adopted as already seen and
    // never announced.
    let mut seen = read_row().as_ref().map(revision).unwrap_or(0);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(POLL_INTERVAL).await;
            let Some(row) = read_row() else { continue };
            let rev = revision(&row);
            if rev <= seen {
                continue;
            }
            seen = rev;
            // The writing host already applied this patch to its own renderer.
            if writer(&row) == u64::from(std::process::id()) {
                continue;
            }
            let patch = row.get("patch").cloned().unwrap_or(Value::Null);
            if patch.is_null() {
                continue;
            }
            send_notification(&tx, "settings.changed", json!({ "patch": patch }));
        }
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex as StdMutex};

    use super::*;

    fn cell(initial: Value) -> Arc<StdMutex<Value>> {
        Arc::new(StdMutex::new(initial))
    }

    #[test]
    fn revision_and_writer_read_the_row() {
        let row = json!({ "rev": 42, "pid": 7, "patch": { "theme": "dark" } });
        assert_eq!(revision(&row), 42);
        assert_eq!(writer(&row), 7);
        assert_eq!(revision(&json!({})), 0);
        assert_eq!(writer(&json!({})), 0);
    }

    #[test]
    fn record_round_trips_through_the_sync_row() {
        let dir = tempfile::tempdir().expect("temp dir");
        let db = Database::open(&dir.path().join("sync.sqlite")).expect("open");
        record(&db, &json!({ "theme": "light" })).expect("record");
        let row = read(&db).expect("row");
        assert_eq!(writer(&row), u64::from(std::process::id()));
        assert_eq!(
            row.get("patch").and_then(|patch| patch.get("theme")),
            Some(&json!("light"))
        );
        assert!(revision(&row) > 0);
    }

    #[test]
    fn identical_patch_inside_the_window_is_folded() {
        // Each test uses its own payload: the coalescer is keyed by payload, so
        // a shared key would make these tests order-dependent.
        let dir = tempfile::tempdir().expect("temp dir");
        let db = Database::open(&dir.path().join("fold.sqlite")).expect("open");
        record(&db, &json!({ "fold": 1 })).expect("first");
        let first = revision(&read(&db).expect("row"));
        std::thread::sleep(Duration::from_millis(3));
        record(&db, &json!({ "fold": 1 })).expect("second");
        assert_eq!(
            revision(&read(&db).expect("row")),
            first,
            "a repeated patch must not bump the revision"
        );
    }

    #[test]
    fn a_different_patch_is_written_immediately() {
        let dir = tempfile::tempdir().expect("temp dir");
        let db = Database::open(&dir.path().join("distinct.sqlite")).expect("open");
        record(&db, &json!({ "distinct": 1 })).expect("first");
        let first = revision(&read(&db).expect("row"));
        std::thread::sleep(Duration::from_millis(3));
        record(&db, &json!({ "distinct": 2 })).expect("second");
        assert!(revision(&read(&db).expect("row")) > first);
    }

    #[test]
    fn record_uncoalesced_always_writes() {
        let dir = tempfile::tempdir().expect("temp dir");
        let db = Database::open(&dir.path().join("forced.sqlite")).expect("open");
        record_uncoalesced(&db, &json!({ "forced": true })).expect("first");
        let first = revision(&read(&db).expect("row"));
        std::thread::sleep(Duration::from_millis(3));
        record_uncoalesced(&db, &json!({ "forced": true })).expect("second");
        assert!(revision(&read(&db).expect("row")) > first);
    }
    #[tokio::test]
    async fn watcher_announces_another_hosts_patch_once() {
        let current = cell(json!({ "rev": 1, "pid": 1, "patch": { "theme": "dark" } }));
        let source = current.clone();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let handle = spawn_watcher(tx, move || Some(source.lock().unwrap().clone()));

        *current.lock().unwrap() =
            json!({ "rev": 2, "pid": 999_999, "patch": { "theme": "light" } });

        let line = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("announcement")
            .expect("line");
        assert!(line.contains("settings.changed"), "{line}");
        assert!(line.contains("light"), "{line}");
        // The same revision is not announced a second time.
        assert!(tokio::time::timeout(Duration::from_millis(700), rx.recv())
            .await
            .is_err());
        handle.abort();
    }

    #[tokio::test]
    async fn watcher_ignores_its_own_write() {
        let current = cell(json!({ "rev": 1, "pid": 1, "patch": {} }));
        let source = current.clone();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let handle = spawn_watcher(tx, move || Some(source.lock().unwrap().clone()));

        *current.lock().unwrap() =
            json!({ "rev": 2, "pid": std::process::id(), "patch": { "theme": "light" } });

        assert!(tokio::time::timeout(Duration::from_millis(700), rx.recv())
            .await
            .is_err());
        handle.abort();
    }
}
