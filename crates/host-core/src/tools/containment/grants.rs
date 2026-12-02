//! What a contained tool process is allowed to reach, as data.
//!
//! The sandbox's whole value is this list: everything not on it is denied. Two rules
//! come from measuring the phase-1 probe rather than from taste.
//!
//! A grant that fails is an *error with its path and access*, never a quiet `let _`.
//! When the grant silently did not apply, the symptom is "this toolchain is broken",
//! which is exactly what a broken mechanism looks like — that misreading cost a round
//! of the spike.
//!
//! And when a program cannot be found inside the container, the message has to name the
//! grant that would fix it. "Program not found" alone blames the sandbox for a missing
//! permission, and the first thing a user does about that is turn the sandbox off.

use std::path::{Path, PathBuf};

/// What a grant lets the process do. Ordered: a later, stronger grant for the same
/// path replaces a weaker one, because a path that is both a toolchain directory and
/// something the tool must write to has to end up writable.
#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum Access {
    /// Read files and list directories.
    Read,
    /// Read, list, and execute — a toolchain's own directory.
    ReadExecute,
    /// Read, write, delete — a workspace or a scratch directory.
    Modify,
}

impl Access {
    /// The `icacls` right set for this access. Granting with `icacls` rather than with
    /// a hand-rolled `SetEntriesInAcl` keeps one implementation: the probe measured
    /// that these three strings are what work.
    pub fn icacls_rights(self) -> &'static str {
        match self {
            Access::Read => "(OI)(CI)(RX)",
            Access::ReadExecute => "(OI)(CI)(RX)",
            Access::Modify => "(OI)(CI)(M)",
        }
    }
}

/// One path and what the container may do with it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Grant {
    pub path: PathBuf,
    pub access: Access,
}

/// A failed grant, reported rather than dropped.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantFailure {
    pub path: PathBuf,
    pub access: Access,
    pub error: String,
}

impl std::fmt::Display for GrantFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "{} {:?} could not be granted: {}",
            self.path.display(),
            self.access,
            self.error
        )
    }
}

/// The complete set of paths a contained tool process may reach.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct GrantTable {
    grants: Vec<Grant>,
}

impl GrantTable {
    /// The three roots every contained session gets: the workspace it may change, the
    /// product's own data directory it may read, and its scratch directory it may
    /// write to. Nothing else is implied — the user's home, other projects and
    /// removable drives stay denied.
    pub fn for_session(workspace: &Path, data_dir: &Path, scratch: &Path) -> Self {
        Self {
            grants: vec![
                Grant {
                    path: workspace.to_path_buf(),
                    access: Access::Modify,
                },
                Grant {
                    path: data_dir.to_path_buf(),
                    access: Access::Read,
                },
                Grant {
                    path: scratch.to_path_buf(),
                    access: Access::Modify,
                },
            ],
        }
    }

    /// Add a toolchain's directories. A toolchain is more than the executable: `python`
    /// also reads its standard library, and a bare grant on the interpreter's directory
    /// leaves it failing with an exit code that says nothing.
    pub fn grant_toolchain(&mut self, directories: impl IntoIterator<Item = PathBuf>) {
        for path in directories {
            self.grant(Grant {
                path,
                access: Access::ReadExecute,
            });
        }
    }

    /// Add one grant, keeping the strongest access asked for on a path.
    ///
    /// Duplicates are normal: a workspace under the data directory, or a toolchain
    /// installed inside the workspace.
    pub fn grant(&mut self, grant: Grant) {
        match self
            .grants
            .iter_mut()
            .find(|existing| existing.path == grant.path)
        {
            Some(existing) => {
                if grant.access > existing.access {
                    existing.access = grant.access;
                }
            }
            None => self.grants.push(grant),
        }
    }

    pub fn grants(&self) -> &[Grant] {
        &self.grants
    }

    pub fn is_empty(&self) -> bool {
        self.grants.is_empty()
    }

    /// Apply every grant, collecting the failures.
    ///
    /// The applier is injected so this can be tested without a container: the part
    /// worth testing is which grants are asked for and what happens when one fails,
    /// not the ACL call itself.
    pub fn apply(
        &self,
        mut apply: impl FnMut(&Path, Access) -> Result<(), String>,
    ) -> Vec<GrantFailure> {
        let mut failures = Vec::new();
        for grant in &self.grants {
            if let Err(error) = apply(&grant.path, grant.access) {
                failures.push(GrantFailure {
                    path: grant.path.clone(),
                    access: grant.access,
                    error,
                });
            }
        }
        failures
    }

    /// The message a user sees when a program could not be found inside the container.
    ///
    /// It names the directory that would have to be granted, because a container that
    /// says only "not found" is indistinguishable from a broken install, and the
    /// remedy — grant, then retry — is not something a user can guess.
    pub fn program_not_found(&self, program: &Path) -> String {
        let hint = program
            .parent()
            .map(|directory| {
                format!(
                    "grant {} with {:?} access",
                    directory.display(),
                    Access::ReadExecute
                )
            })
            .unwrap_or_else(|| "grant the directory that holds it".to_string());
        format!(
            "{} is not reachable inside the sandbox: {hint}, or run this call outside the sandbox",
            program.display()
        )
    }
}

/// Apply the table to a container's package SID with `icacls`.
///
/// Every failure comes back rather than being printed and forgotten: the caller has to
/// decide whether the call may proceed, and a container whose grants half-applied is
/// the one that behaves unpredictably. `(OI)(CI)` makes the grant inherit, which is
/// what a toolchain directory needs — its binaries live in subdirectories.
#[cfg(windows)]
pub fn apply_to_sid(sid: &str, table: &GrantTable) -> Vec<GrantFailure> {
    use std::os::windows::process::CommandExt;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    table.apply(|path, access| {
        // `icacls /C` exits successfully on a path it could not process, so a grant on
        // a directory that does not exist would look applied and then fail much later as
        // "program not found". Measured: a missing path reports success and processes
        // nothing.
        if !path.exists() {
            return Err("path does not exist".to_string());
        }
        let mut child = std::process::Command::new("icacls")
            .arg(path)
            .arg("/grant")
            .arg(format!("*{sid}:{}", access.icacls_rights()))
            .arg("/T")
            .arg("/C")
            .arg("/Q")
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|error| format!("icacls could not be started: {error}"))?;
        // A grant that never finishes must not hang the call that needs the sandbox.
        // `icacls` on a path it cannot walk has been measured to sit for minutes, so it
        // is bounded here rather than trusted to return.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) if std::time::Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("icacls did not finish within 20s".to_string());
                }
                Ok(None) => std::thread::sleep(std::time::Duration::from_millis(50)),
                Err(error) => return Err(format!("icacls could not be watched: {error}")),
            }
        }
        let output = child
            .wait_with_output()
            .map_err(|error| format!("icacls output could not be read: {error}"))?;
        if output.status.success() {
            return Ok(());
        }
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let detail = stderr
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_string)
            .or_else(|| {
                stdout
                    .lines()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| format!("icacls exited with {:?}", output.status.code()));
        Err(detail)
    })
}

/// The directories a toolchain needs, resolved from PATH.
///
/// `where`/`which` report every match; the directory holding the executable is the
/// first thing a container needs, and the interpreter's standard library the second.
/// Both are returned because a grant list that is too short fails in the toolchain's
/// own words, not ours.
pub fn toolchain_directories(program: &str) -> Vec<PathBuf> {
    let lookup = if cfg!(windows) { "where" } else { "which" };
    let Ok(output) = std::process::Command::new(lookup).arg(program).output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    let mut directories: Vec<PathBuf> = Vec::new();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let path = PathBuf::from(line.trim());
        let Some(directory) = path.parent() else {
            continue;
        };
        for candidate in toolchain_roots(directory) {
            if candidate.is_dir() && !directories.contains(&candidate) {
                directories.push(candidate);
            }
        }
    }
    directories
}

/// A toolchain's own directory, plus the standard library beside it.
///
/// Measured: `python` needs `Lib` next to the interpreter, or one level up in a venv.
/// `node` and `git` need nothing extra. Rather than a per-tool table that goes stale,
/// both candidates are granted when they exist — a grant on a directory that the tool
/// never reads costs nothing.
fn toolchain_roots(directory: &Path) -> Vec<PathBuf> {
    let mut roots = vec![directory.to_path_buf()];
    if let Some(parent) = directory.parent() {
        roots.push(parent.join("Lib"));
        roots.push(parent.to_path_buf());
    }
    roots.push(directory.join("Lib"));
    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        PathBuf::from(name)
    }

    /// The three roots a session gets, with the access each one should have: a
    /// workspace that cannot be written is unusable, and a data directory that can be
    /// written by a contained process is a hole.
    #[test]
    fn a_session_gets_three_roots_with_the_intended_access() {
        let table =
            GrantTable::for_session(&root("C:/work"), &root("C:/data"), &root("C:/scratch"));
        assert_eq!(
            table.grants(),
            &[
                Grant {
                    path: root("C:/work"),
                    access: Access::Modify
                },
                Grant {
                    path: root("C:/data"),
                    access: Access::Read
                },
                Grant {
                    path: root("C:/scratch"),
                    access: Access::Modify
                },
            ]
        );
    }

    /// A path can be both a toolchain directory and something the tool has to write:
    /// the stronger access wins, otherwise a later read-only grant silently removes a
    /// permission an earlier one had asked for.
    #[test]
    fn the_strongest_access_on_a_path_wins() {
        let mut table =
            GrantTable::for_session(&root("C:/work"), &root("C:/data"), &root("C:/scratch"));
        table.grant_toolchain([root("C:/work")]);
        table.grant_toolchain([root("C:/work")]);
        let grants: Vec<&Grant> = table
            .grants()
            .iter()
            .filter(|grant| grant.path == root("C:/work"))
            .collect();
        assert_eq!(grants.len(), 1, "the same path was granted twice");
        assert_eq!(grants[0].access, Access::Modify);
    }

    /// A grant that did not apply has to come back with its path and the access it
    /// asked for. Dropping it makes "permission missing" look like "mechanism broken".
    #[test]
    fn a_failed_grant_is_reported_with_its_path_and_access() {
        let table =
            GrantTable::for_session(&root("C:/work"), &root("C:/data"), &root("C:/scratch"));
        let failures = table.apply(|path, access| {
            if path == root("C:/data") {
                Err("access denied".to_string())
            } else {
                let _ = access;
                Ok(())
            }
        });
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].path, root("C:/data"));
        assert_eq!(failures[0].access, Access::Read);
        assert!(failures[0].to_string().contains("access denied"));
    }

    /// "Program not found" alone is the message that gets a sandbox switched off. The
    /// hint has to name the directory and the access that would fix it.
    #[test]
    fn a_missing_program_names_the_grant_that_would_fix_it() {
        let table = GrantTable::default();
        let message = table.program_not_found(Path::new("C:/tools/bin/cargo.exe"));
        assert!(message.contains("C:/tools/bin"), "{message}");
        assert!(message.contains("ReadExecute"), "{message}");
        assert!(
            message.contains("outside the sandbox"),
            "no way out offered: {message}"
        );
    }

    /// The toolchain roots include the interpreter's standard library, which the probe
    /// measured as the difference between `python` working and `python` failing with a
    /// bare exit 106.
    #[test]
    fn a_toolchain_root_includes_the_library_beside_it() {
        let roots = toolchain_roots(Path::new("C:/Python311"));
        assert!(roots.contains(&root("C:/Python311")));
        assert!(roots.contains(&root("C:/Python311/Lib")));
    }

    /// The applier has to reach the real ACL machinery: a table that reports success
    /// while `icacls` refused would leave every containment claim untested.
    #[cfg(windows)]
    #[test]
    fn granting_a_directory_to_a_container_sid_succeeds_and_reports_nothing() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: directory.path().to_path_buf(),
            access: Access::Read,
        });
        // A well-formed SID nothing else uses: the assertion is that icacls accepts the
        // grant, not that this identity exists.
        let failures = apply_to_sid("S-1-15-2-1-2-3-4-5-6-7", &table);
        assert!(failures.is_empty(), "{failures:?}");
    }

    /// And a grant on a path that does not exist has to come back as a failure with
    /// its path, not as a silent success.
    #[cfg(windows)]
    #[test]
    fn granting_a_missing_directory_is_reported() {
        let parent = tempfile::tempdir().expect("temp dir");
        let missing = parent.path().join("definitely-not-here");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: missing.clone(),
            access: Access::Read,
        });
        let failures = apply_to_sid("S-1-15-2-1-2-3-4-5-6-7", &table);
        assert_eq!(failures.len(), 1, "a missing directory was not reported");
        assert_eq!(failures[0].path, missing);
    }

    #[test]
    fn rights_map_to_the_measured_icacls_sets() {
        assert_eq!(Access::Read.icacls_rights(), "(OI)(CI)(RX)");
        assert_eq!(Access::ReadExecute.icacls_rights(), "(OI)(CI)(RX)");
        assert_eq!(Access::Modify.icacls_rights(), "(OI)(CI)(M)");
    }
}
