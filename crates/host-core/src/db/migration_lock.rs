//! A cross-process lock around the schema migration chain.
//!
//! `Database::open` migrates by reading `user_version` once and then walking a
//! chain of steps, each of which rewrites the file from that decision. Two
//! clients now open the same data directory at the same time, and two chains
//! starting from the same version apply the same step twice: at best one fails
//! half-way and leaves a file whose version lies about its schema, at worst
//! both write rows the other never read. SQLite's own write lock serializes
//! statements, not the read-decide-write sequence in between, so the whole
//! chain takes one OS-level exclusive lock before it starts.
//!
//! The lock is a separate file beside the database, not the database itself:
//! SQLite holds byte-range locks on its own file and a whole-file lock on it
//! would fight them. An OS lock is also released by the kernel when its holder
//! dies, so a crash in the middle of a migration never blocks the next launch —
//! the file can stay on disk, only the lock matters.

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::{anyhow, Context, Result};

/// How long a launch waits for another instance's migration before giving up.
///
/// A full chain over a large transcript file is tens of seconds; the wait ends
/// as soon as the holder commits or its process dies. Past this bound something
/// is wrong, and failing with a message beats waiting forever on a data
/// directory nobody is migrating.
const MIGRATION_LOCK_TIMEOUT: Duration = Duration::from_secs(120);

/// Poll interval while another instance migrates.
const RETRY_INTERVAL: Duration = Duration::from_millis(50);

/// `<database>.migrate.lock` — beside the file, never the file itself.
pub(crate) fn lock_path(database: &Path) -> PathBuf {
    let mut name = database
        .file_name()
        .map(|value| value.to_os_string())
        .unwrap_or_else(|| "pi.sqlite".into());
    name.push(".migrate.lock");
    database.with_file_name(name)
}

/// Take the exclusive migration lock, waiting for a running migration to end.
///
/// The returned handle owns the lock: dropping it — on success, on failure, or
/// on panic — releases it, so no step in the chain has to remember to unlock.
pub(crate) fn acquire(database: &Path) -> Result<File> {
    let path = lock_path(database);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .with_context(|| format!("open migration lock {}", path.display()))?;
    let deadline = Instant::now() + MIGRATION_LOCK_TIMEOUT;
    loop {
        match file.try_lock() {
            Ok(()) => {
                tracing::info!(
                    database = %database.display(),
                    "holding the schema migration lock"
                );
                return Ok(file);
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    return Err(anyhow!(
                        "another instance is still migrating {} after {:?}; \
                         close the other client or wait for it to finish",
                        database.display(),
                        MIGRATION_LOCK_TIMEOUT
                    ));
                }
                std::thread::sleep(RETRY_INTERVAL);
            }
            // A platform error is not "somebody else has it": report it instead
            // of retrying into the same failure for two minutes.
            Err(std::fs::TryLockError::Error(error)) => {
                return Err(error)
                    .with_context(|| format!("lock migration file {}", path.display()));
            }
        }
    }
}
