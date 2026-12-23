//! Where the `memory/` tests put their SQLite stores.
//!
//! On this host the system temp root refuses to hold a database: a store
//! created there fails with `ERROR_ACCESS_DENIED` (code 5) at the store's own
//! `CREATE TABLE`, before the test reaches its first assertion. Every candidate
//! was measured and refused — `tempfile`'s randomized directories, a fixed name
//! created by Rust, and the same name created through `CreateDirectoryW` from
//! both PowerShell and the test process itself. The same store opens without
//! complaint one directory over, in the checkout's `tmp/`.
//!
//! So the stores live under `<repo>/tmp/pi-test-stores/<tag>-<n>`: inside the
//! repository tree, ignored by git, and removed when the handle drops. A store
//! that survives a crash is skipped by the next run rather than reused.
//!
//! Why this is a test helper rather than product code: the product's data
//! directory — `<data_dir>/pi.sqlite` — has no such policy. This is about where
//! a throwaway store may be created on a machine whose temp root is locked down.

use std::path::{Path, PathBuf};

/// A store directory that removes itself when dropped.
pub struct StoreDir {
    path: PathBuf,
}

impl StoreDir {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StoreDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// A fresh, empty directory for one test's store, named after the test.
pub fn store_dir(tag: &str) -> StoreDir {
    let root = store_root();
    std::fs::create_dir_all(&root).expect("create the test store root");
    let path = root.join(tag);
    // One store per *call*, never per name: tests run in parallel, and two of
    // them sharing a name collide on SQLite's writer lock (`database is
    // locked`) or read each other's rows. The distinction is observable here —
    // freeing the name first made the collision disappear — so the name is only
    // a prefix and the disambiguator is the creation index.
    let path = {
        let mut candidate = path;
        let mut index = 0u32;
        while std::fs::create_dir(&candidate).is_err() {
            index += 1;
            candidate = root.join(format!("{tag}-{index}"));
            // Well past the test count, but bounded so a genuinely unwritable
            // root fails loudly instead of spinning.
            if index > 4096 {
                panic!("could not create a unique test store directory for {tag}");
            }
        }
        candidate
    };
    StoreDir { path }
}

fn store_root() -> PathBuf {
    match std::env::current_dir() {
        Ok(dir) => dir.join("tmp").join("pi-test-stores"),
        // `cargo test` always runs from the package directory; this only guards
        // an unusual invocation (an IDE that starts the binary elsewhere).
        Err(_) => std::env::temp_dir().join("pi-test-stores"), // runtime-temp-allow: test-only module; a locked-down temp root is what it works around
    }
}
