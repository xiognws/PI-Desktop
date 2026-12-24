//! Real temporary git repositories for worktree tests. Identity is set in the
//! repository config so tests never depend on the developer's global config.
//!
//! Line endings are pinned for the same reason. A developer whose global config
//! carries `core.autocrlf=true` (Git for Windows' recommended default) would
//! otherwise get `A\r\n` back from a file committed as `A\n`, and every
//! merge assertion that compares file contents would fail on that machine while
//! passing on CI. The temporary repository has no `.gitattributes` of its own,
//! so the only way to make the checkout stable is to set the repository config.

use std::path::{Path, PathBuf};

pub fn git_cmd(dir: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

/// A repository on `main` with one commit.
pub fn init_repo(path: &Path) -> PathBuf {
    std::fs::create_dir_all(path).unwrap();
    git_cmd(path, &["init", "-q", "-b", "main"]);
    git_cmd(path, &["config", "user.name", "PI Test"]);
    git_cmd(path, &["config", "user.email", "pi-test@example.invalid"]);
    git_cmd(path, &["config", "commit.gpgsign", "false"]);
    // Keep the bytes a test writes and the bytes it reads back identical.
    git_cmd(path, &["config", "core.autocrlf", "false"]);
    git_cmd(path, &["config", "core.eol", "lf"]);
    std::fs::write(path.join("README.md"), "init\n").unwrap();
    git_cmd(path, &["add", "README.md"]);
    git_cmd(path, &["commit", "-q", "-m", "init"]);
    path.to_path_buf()
}

/// A directory link: a symbolic link on Unix, a junction on Windows. Junctions
/// need no privilege, and they are the link Git for Windows follows during
/// `git worktree remove --force`.
pub fn link_dir(target: &Path, link: &Path) {
    create_dir_link(target, link).unwrap_or_else(|error| panic!("directory link failed: {error}"));
}

fn create_dir_link(target: &Path, link: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
    #[cfg(windows)]
    {
        // `mklink` reads a `/` inside a path as a switch.
        let native = |path: &Path| path.to_string_lossy().replace('/', "\\");
        let output = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(native(link))
            .arg(native(target))
            .output()?;
        if output.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!("mklink failed: {output:?}")))
        }
    }
}

/// Whether a directory link created by this process can be followed here.
///
/// A command sandbox that virtualizes the filesystem can create the reparse
/// point and still fail every later open through it: the entry records the
/// host-side target, which the sandboxed process cannot reach. Tests that prove
/// reparse-point behaviour have nothing to observe there, so they ask this
/// first and say why they returned instead of reporting a product failure.
pub fn dir_links_supported() -> bool {
    static SUPPORTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *SUPPORTED.get_or_init(|| match tempfile::tempdir() {
        Ok(dir) => {
            let target = dir.path().join("target");
            let link = dir.path().join("link");
            if std::fs::create_dir(&target).is_err()
                || std::fs::write(target.join("probe.txt"), b"probe").is_err()
            {
                return false;
            }
            create_dir_link(&target, &link).is_ok()
                && std::fs::read(link.join("probe.txt"))
                    .is_ok_and(|bytes| bytes == b"probe".as_slice())
        }
        Err(_) => false,
    })
}

/// Whether this environment can remove a non-empty directory tree with
/// `std::fs::remove_dir_all`.
///
/// A command sandbox that redirects deletions can keep the entries visible to
/// the Rust implementation, which then answers `ERROR_DIR_NOT_EMPTY` on a tree
/// it created itself. Tests that assert a deletion happened cannot observe it
/// there, so they ask this first and say why they returned.
pub fn recursive_removal_supported() -> bool {
    static SUPPORTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *SUPPORTED.get_or_init(|| match tempfile::tempdir() {
        Ok(dir) => {
            let root = dir.path().join("tree");
            let nested = root.join("a").join("b");
            if std::fs::create_dir_all(&nested).is_err()
                || std::fs::write(nested.join("x.txt"), b"x").is_err()
            {
                return false;
            }
            std::fs::remove_dir_all(&root).is_ok() && !root.exists()
        }
        Err(_) => false,
    })
}

/// Whether a removal failed only because this environment keeps deleted
/// entries visible on a tree the test created itself. `remove_dir_all` then
/// answers `ERROR_DIR_NOT_EMPTY` (`os error 145`) after it has already removed
/// what it could.
pub fn removal_blocked_by_environment(error: &impl std::fmt::Display) -> bool {
    error.to_string().contains("os error 145")
}

/// A file symbolic link. Windows allows it only with Developer Mode or
/// elevation; without that privilege this returns false so the caller skips
/// just its file-link assertions.
pub fn try_link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).unwrap();
        true
    }
    #[cfg(windows)]
    {
        const ERROR_PRIVILEGE_NOT_HELD: i32 = 1314;
        match std::os::windows::fs::symlink_file(target, link) {
            Ok(()) => true,
            Err(error) if error.raw_os_error() == Some(ERROR_PRIVILEGE_NOT_HELD) => {
                eprintln!("file symlinks need Developer Mode; skipping that case");
                false
            }
            Err(error) => panic!("file symlink failed: {error}"),
        }
    }
}
