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
    /// Apply every grant that this identity does not already hold.
    ///
    /// The same call as [`apply`], with the process-wide cache in front of it: a grant is a
    /// property of a profile, and re-walking a toolchain tree for every command is what made
    /// the shell path spend its whole timeout inside `icacls`.
    pub fn apply_once(
        &self,
        cache: &GrantCache,
        identity: &str,
        mut apply: impl FnMut(&Path, Access) -> Result<(), String>,
    ) -> Vec<GrantFailure> {
        let mut failures = Vec::new();
        for grant in &self.grants {
            if cache.contains(identity, &grant.path) {
                continue;
            }
            match apply(&grant.path, grant.access) {
                Ok(()) => cache.remember(identity, &grant.path),
                Err(error) => failures.push(GrantFailure {
                    path: grant.path.clone(),
                    access: grant.access,
                    error,
                }),
            }
        }
        failures
    }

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
pub fn apply_to_sid(
    sid: windows_sys::Win32::Foundation::HANDLE,
    sid_text: &str,
    table: &GrantTable,
) -> Vec<GrantFailure> {
    table.apply_once(shared_cache(), sid_text, |path, access| {
        // A grant on a directory that does not exist is a missing permission, not a
        // missing file: report it instead of applying nothing and calling that success.
        if !path.exists() {
            return Err("path does not exist".to_string());
        }
        grant_ace(sid, path, access)
    })
}

/// Add one inheritable allow-ACE for `sid` on `path`.
///
/// Inheritable rather than recursive: Windows computes inherited ACEs at access-check time,
/// so a directory tree needs no walk and no per-file write. That is the difference between
/// a grant that returns in milliseconds and `icacls /T` over a toolchain, which was measured
/// to run past its own 20 s ceiling.
#[cfg(windows)]
fn grant_ace(
    sid: windows_sys::Win32::Foundation::HANDLE,
    path: &Path,
    access: Access,
) -> Result<(), String> {
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
    use windows_sys::Win32::Security::Authorization::{
        GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
        GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    };
    use windows_sys::Win32::Security::{
        ACL, DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT,
    };

    let access_mask: u32 = match access {
        Access::Read => FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
        Access::ReadExecute => FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
        Access::Modify => FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | FILE_GENERIC_WRITE | DELETE,
    };

    let wide_path = wide(path.as_os_str());

    unsafe {
        let mut old_dacl: *mut ACL = std::ptr::null_mut();
        let mut descriptor: *mut std::ffi::c_void = std::ptr::null_mut();
        let read = GetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut old_dacl,
            std::ptr::null_mut(),
            &mut descriptor,
        );
        if read != ERROR_SUCCESS {
            return Err(format!("GetNamedSecurityInfoW failed: {read}"));
        }

        let mut entry: EXPLICIT_ACCESS_W = std::mem::zeroed();
        entry.grfAccessPermissions = access_mask;
        entry.grfAccessMode = GRANT_ACCESS;
        entry.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        entry.Trustee.pMultipleTrustee = std::ptr::null_mut();
        entry.Trustee.MultipleTrusteeOperation = NO_MULTIPLE_TRUSTEE;
        entry.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        entry.Trustee.TrusteeType = TRUSTEE_IS_UNKNOWN;
        entry.Trustee.ptstrName = sid.cast();

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let merged = SetEntriesInAclW(1, &entry, old_dacl, &mut new_dacl);
        if merged != ERROR_SUCCESS {
            if !descriptor.is_null() {
                LocalFree(descriptor as _);
            }
            return Err(format!("SetEntriesInAclW failed: {merged}"));
        }

        let written = SetNamedSecurityInfoW(
            wide_path.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            new_dacl,
            std::ptr::null_mut(),
        );
        if !new_dacl.is_null() {
            LocalFree(new_dacl as _);
        }
        if !descriptor.is_null() {
            LocalFree(descriptor as _);
        }
        if written != ERROR_SUCCESS {
            return Err(format!("SetNamedSecurityInfoW failed: {written}"));
        }
    }
    Ok(())
}

/// A NUL-terminated UTF-16 copy of `value`.
#[cfg(windows)]
fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = value.encode_wide().collect();
    wide.push(0);
    wide
}

/// The file rights behind each access level.
#[cfg(windows)]
const FILE_GENERIC_READ: u32 = 0x0012_0089;
#[cfg(windows)]
const FILE_GENERIC_EXECUTE: u32 = 0x0012_00A0;
#[cfg(windows)]
const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
#[cfg(windows)]
const DELETE: u32 = 0x0001_0000;

/// Where a toolchain keeps the files its loader reads, relative to the directory holding
/// its executable or above it.
///
/// This is a table rather than a guess because the guesses were measured and wrong: a
/// contained git-bash with only its executable's directory granted fails with
/// `STATUS_DLL_INIT_FAILED` before printing a line, and granting the installation above it
/// makes `icacls` walk tens of thousands of files past the grant step's own ceiling. What a
/// shell actually reads is a handful of named directories, so they are named here.
#[derive(Clone, Copy, Debug)]
pub struct ToolchainLayout {
    /// `Some(process name)` when this layout applies to a program with that name.
    pub program: &'static str,
    /// Candidates relative to the executable's directory, then above it.
    pub relative: &'static [&'static str],
}

/// The layouts this product knows. A toolchain that is not listed still runs when its own
/// directory is enough; it is not silently given more.
pub const TOOLCHAIN_LAYOUTS: &[ToolchainLayout] = &[
    // MSYS/Git for Windows: the shell itself lives in `usr/bin`, its libraries in
    // `usr/lib`, and the DLLs its loader needs in `mingw64/bin` beside them.
    ToolchainLayout {
        program: "bash",
        relative: &["", "../lib", "../../mingw64/bin", "../../bin"],
    },
    // A CPython install keeps its standard library beside the executable and its native
    // extensions in `DLLs`; a virtualenv puts `Lib` one level up.
    ToolchainLayout {
        program: "python",
        relative: &["", "Lib", "DLLs", "../Lib", "../../lib"],
    },
    // Node only needs its own directory and, for a global install, the sibling lib tree.
    ToolchainLayout {
        program: "node",
        relative: &["", "../lib/node_modules", "../../lib"],
    },
];

/// The directories to grant for `program`, using the table when the program is known and
/// its own directory when it is not.
///
/// Only directories that exist are returned: the applier refuses a grant on a missing path
/// (it would otherwise report success and apply nothing), and a candidate that is absent is
/// not a missing permission.
pub fn layout_directories(program: &Path) -> Vec<PathBuf> {
    let Some(directory) = program.parent() else {
        return Vec::new();
    };
    let name = program
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let relative: &[&str] = TOOLCHAIN_LAYOUTS
        .iter()
        .find(|layout| layout.program == name)
        .map(|layout| layout.relative)
        .unwrap_or(&[""]);

    let mut directories: Vec<PathBuf> = Vec::new();
    for suffix in relative {
        let candidate = if suffix.is_empty() {
            directory.to_path_buf()
        } else {
            directory.join(suffix)
        };
        // `..` in a join produces a path that canonicalise resolves; do it once and keep
        // the result, so the grant list holds real paths rather than ones with `..` in them.
        let candidate = std::fs::canonicalize(&candidate).unwrap_or(candidate);
        if candidate.is_dir() && !directories.contains(&candidate) {
            directories.push(candidate);
        }
    }
    directories
}

/// What has already been granted to a container identity in this process.
///
/// `icacls` walks a tree: for a shell toolchain that is tens of thousands of files and tens
/// of seconds. Grants do not need repeating for every call - they are properties of a
/// profile, not of a command - so one process-wide set remembers what was applied.
///
/// The cache is deliberately not persisted: a restart re-applies, which costs one walk per
/// profile and cannot go stale.
#[derive(Debug, Default)]
pub struct GrantCache {
    applied: std::sync::Mutex<std::collections::HashSet<(String, PathBuf)>>,
}

impl GrantCache {
    /// Whether this (identity, path) pair was already applied in this process.
    pub fn contains(&self, identity: &str, path: &Path) -> bool {
        self.applied
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains(&(identity.to_string(), path.to_path_buf()))
    }

    /// Remember a successful application.
    pub fn remember(&self, identity: &str, path: &Path) {
        self.applied
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert((identity.to_string(), path.to_path_buf()));
    }

    /// Forget everything, for a test that needs a cold start.
    #[cfg(test)]
    pub fn clear(&self) {
        self.applied
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear();
    }
}

/// The process-wide cache the shell and snippet paths share.
pub fn shared_cache() -> &'static GrantCache {
    static CACHE: std::sync::OnceLock<GrantCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(GrantCache::default)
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
    /// A synthetic SID for the tests: nothing resolves it, which is the point - the ACL
    /// has to accept an identity that has no account behind it.
    #[cfg(windows)]
    fn test_sid() -> windows_sys::Win32::Foundation::HANDLE {
        use windows_sys::Win32::Security::{AllocateAndInitializeSid, PSID, SECURITY_NT_AUTHORITY};
        let mut sid: PSID = std::ptr::null_mut();
        unsafe {
            AllocateAndInitializeSid(
                &SECURITY_NT_AUTHORITY,
                5,
                21,
                1,
                2,
                3,
                4,
                0,
                0,
                0,
                &mut sid as *mut PSID as *mut *mut std::ffi::c_void,
            );
        }
        sid as windows_sys::Win32::Foundation::HANDLE
    }

    #[cfg(windows)]
    #[test]
    fn granting_a_directory_to_a_container_sid_succeeds_and_reports_nothing() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: directory.path().to_path_buf(),
            access: Access::Read,
        });
        // A well-formed SID nothing else uses: the assertion is that the ACL accepts the
        // grant, not that this identity exists.
        let failures = apply_to_sid(test_sid(), "S-1-5-21-1-2-3-4", &table);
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
        let failures = apply_to_sid(test_sid(), "S-1-5-21-1-2-3-4", &table);
        assert_eq!(failures.len(), 1, "a missing directory was not reported");
        assert_eq!(failures[0].path, missing);
    }

    /// The layout table is what the shell wiring was missing: a contained git-bash with
    /// only its own directory granted could not load its DLLs. The table names the
    /// directories, and only the ones that exist.
    #[test]
    fn a_known_toolchain_gets_its_layout_directories() {
        let root = tempfile::tempdir().expect("temp dir");
        let installation = root.path().join("Git");
        let program = installation.join("usr/bin/bash.exe");
        std::fs::create_dir_all(program.parent().expect("parent")).expect("usr/bin");
        std::fs::create_dir_all(installation.join("usr/lib")).expect("usr/lib");
        std::fs::create_dir_all(installation.join("mingw64/bin")).expect("mingw64/bin");
        std::fs::write(&program, b"").expect("bash");

        let directories = layout_directories(&program);
        // The layout canonicalises, so the expectations do too: a grant list of canonical
        // paths compared against plain ones would disagree on every Windows host.
        let canonical =
            |relative: &str| std::fs::canonicalize(installation.join(relative)).expect("canonical");
        assert!(
            directories.contains(&canonical("usr/bin")),
            "{directories:?}"
        );
        assert!(
            directories.contains(&canonical("usr/lib")),
            "{directories:?}"
        );
        assert!(
            directories.contains(&canonical("mingw64/bin")),
            "the DLL directory was not granted: {directories:?}"
        );
        // A candidate that does not exist is not granted: the applier refuses such a path.
        assert!(
            !directories.contains(&installation.join("bin")),
            "a missing directory was granted: {directories:?}"
        );
        assert!(
            !directories.contains(&std::fs::canonicalize(&installation).expect("canonical")),
            "the installation root was granted, which is the walk that timed out: {directories:?}"
        );
    }

    /// An unknown program gets its own directory and nothing else: the table does not
    /// invent permissions for toolchains it has never seen.
    #[test]
    fn an_unknown_toolchain_gets_only_its_own_directory() {
        let root = tempfile::tempdir().expect("temp dir");
        let program = root.path().join("bin/tool.exe");
        std::fs::create_dir_all(program.parent().expect("parent")).expect("bin");
        std::fs::write(&program, b"").expect("tool");
        let directories = layout_directories(&program);
        assert_eq!(
            directories,
            vec![std::fs::canonicalize(root.path().join("bin")).expect("canonical")]
        );
    }

    /// Grants are a property of a profile, not of a command: applying the same table again
    /// must cost nothing. Measured motivation - a repeated `icacls` walk of a toolchain tree
    /// took longer than the call's own timeout.
    #[test]
    fn a_grant_is_applied_once_per_identity() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: directory.path().to_path_buf(),
            access: Access::Read,
        });
        let cache = GrantCache::default();
        let mut applications = 0usize;
        for _ in 0..3 {
            let failures = table.apply_once(&cache, "S-1-15-2-1", |_, _| {
                applications += 1;
                Ok(())
            });
            assert!(failures.is_empty());
        }
        assert_eq!(applications, 1, "the grant was applied more than once");
    }

    /// A different identity is a different profile and gets its own grants.
    #[test]
    fn a_different_identity_is_granted_separately() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: directory.path().to_path_buf(),
            access: Access::Read,
        });
        let cache = GrantCache::default();
        let mut applications = 0usize;
        let mut counter = |_: &Path, _: Access| {
            applications += 1;
            Ok(())
        };
        assert!(table
            .apply_once(&cache, "S-1-15-2-1", &mut counter)
            .is_empty());
        assert!(table
            .apply_once(&cache, "S-1-15-2-2", &mut counter)
            .is_empty());
        assert_eq!(applications, 2);
    }

    /// A grant that failed must not be remembered: the next call has to try again rather
    /// than believe a permission it never obtained.
    #[test]
    fn a_failed_grant_is_retried_and_reported() {
        let directory = tempfile::tempdir().expect("temp dir");
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: directory.path().to_path_buf(),
            access: Access::Read,
        });
        let cache = GrantCache::default();
        let first = table.apply_once(&cache, "S-1-15-2-1", |_, _| Err("denied".to_string()));
        assert_eq!(first.len(), 1);
        let mut applications = 0usize;
        let second = table.apply_once(&cache, "S-1-15-2-1", |_, _| {
            applications += 1;
            Ok(())
        });
        assert!(second.is_empty());
        assert_eq!(applications, 1, "a failed grant was remembered as applied");
    }

    #[test]
    fn rights_map_to_the_measured_icacls_sets() {
        assert_eq!(Access::Read.icacls_rights(), "(OI)(CI)(RX)");
        assert_eq!(Access::ReadExecute.icacls_rights(), "(OI)(CI)(RX)");
        assert_eq!(Access::Modify.icacls_rights(), "(OI)(CI)(M)");
    }
}
