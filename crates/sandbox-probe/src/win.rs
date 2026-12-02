//! Launching one probe case inside a candidate containment (ADR 0434, phase 1).
//!
//! Two mechanisms are measured here, and a third is only *attempted*:
//!
//! * [`Containment::Baseline`] — an ordinary child, to prove what today's policy-only
//!   boundary permits.
//! * [`Containment::RestrictedToken`] — a restricted token (max privilege disabled,
//!   LUA) with the mandatory integrity level lowered to Low. This is the documented
//!   fallback if AppContainer proves unusable.
//! * [`Containment::AppContainer`] — a lowbox token, which is the mechanism ADR 0434
//!   prefers. It needs a process attribute list carrying the AppContainer SID; that
//!   path is written but reports its own failure rather than pretending to have run.
//!
//! stdout is redirected to a file rather than a pipe: the child is created with a
//! token or attribute list, and a file handle keystroke-free is the least code that
//! still lets the parent read the `RESULT` line.

#[cfg(windows)]
use crate::appcontainer;
use std::path::{Path, PathBuf};
use std::process::Command;

/// How a probe case is launched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Containment {
    Baseline,
    RestrictedToken,
    AppContainer,
}

impl Containment {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Baseline => "baseline",
            Self::RestrictedToken => "restricted-token+low-il",
            Self::AppContainer => "appcontainer",
        }
    }

    /// What a case is expected to do under this containment.
    ///
    /// The baseline is a control, so everything is expected to succeed there: an
    /// escape that fails on an uncontained child would mean the probe, not the
    /// sandbox, is broken.
    pub fn expects_allowed(&self, must_be_allowed: bool) -> bool {
        match self {
            Self::Baseline => true,
            _ => must_be_allowed,
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "baseline" => Some(Self::Baseline),
            "restricted" => Some(Self::RestrictedToken),
            "appcontainer" => Some(Self::AppContainer),
            _ => None,
        }
    }
}

/// What launching produced.
#[derive(Debug, Clone)]
pub struct LaunchOutcome {
    /// `RESULT <case> <allowed|denied> <detail>` from the child, when it ran.
    pub line: Option<String>,
    /// Why the child could not be launched, when it could not.
    pub launch_error: Option<String>,
    pub exit_code: Option<i32>,
}

/// Resolved AppContainer for this run: created once, reused by every case.
///
/// The container needs three grants that a lasy per-case setup would repeat: execute
/// this binary, write into the workspace, and (in `launch`) write its own output file.
#[cfg(windows)]
pub fn appcontainer_setup(
    workspace: &Path,
    exe_dir: &Path,
) -> Result<appcontainer::Container, String> {
    let container = appcontainer::container()?;
    appcontainer::grant(&container, exe_dir, "(RX)")?;
    appcontainer::grant(&container, workspace, "(M)")?;
    // A contained process cannot execute what it cannot read, and PATH alone does not
    // grant that: every toolchain directory has to be granted explicitly. This is the
    // "how much tuning" question the ADR asked, answered with the list a real
    // implementation would need.
    for tool in ["git", "node", "python", "cargo"] {
        for dir in resolve_program_dirs(tool) {
            // Reported, not swallowed: a grant that quietly fails is indistinguishable
            // from a mechanism that does not work, and that misreading costs a day.
            if let Err(error) = appcontainer::grant(&container, &dir, "(RX)") {
                println!("  grant failed: {error}");
            }
        }
    }
    // `python` and `cargo` were the two that failed with only their executable
    // directory granted: an interpreter needs its standard library, cargo needs its
    // home and the rustup toolchains. These are the extra grants a real
    // implementation has to ship, and they are named rather than guessed at run time.
    let mut extra: Vec<std::path::PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from) {
        extra.push(home.join(".cargo"));
        extra.push(home.join(".rustup"));
    }
    for dir in resolve_program_dirs("python") {
        // The stdlib sits beside the executable in a normal install and one level up
        // in a venv; both are cheap to grant and both are needed by one or the other.
        if let Some(parent) = dir.parent() {
            extra.push(parent.to_path_buf());
            extra.push(parent.join("Lib"));
        }
        extra.push(dir.join("Lib"));
    }
    for dir in extra {
        if dir.is_dir() {
            // Modify, not read: rustup rewrites its settings and lock on every
            // invocation and fails with "could not create home directory" when it can
            // only read them. The honest note is that this makes the real toolchain
            // homes writable by a contained process; a product would give each session
            // its own CARGO_HOME and keep the toolchain read-only.
            if let Err(error) = appcontainer::grant(&container, &dir, "(M)") {
                println!("  grant failed: {error}");
            }
        }
    }
    Ok(container)
}

/// Directories that hold `program`, according to `where`.
#[cfg(windows)]
fn resolve_program_dirs(program: &str) -> Vec<std::path::PathBuf> {
    let output = match Command::new("where").arg(program).output() {
        Ok(output) if output.status.success() => output,
        _ => return Vec::new(),
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let path = Path::new(line.trim());
            path.parent().map(|parent| parent.to_path_buf())
        })
        .collect()
}

/// Run `case` in a child under `containment`.
#[cfg(windows)]
pub fn launch(
    containment: Containment,
    case: &str,
    workspace: &Path,
    outside: &Path,
    output_path: &Path,
    container: Option<&appcontainer::Container>,
) -> LaunchOutcome {
    match containment {
        Containment::Baseline => baseline(case, workspace, outside, output_path),
        Containment::RestrictedToken => {
            windows::restricted_token(case, workspace, outside, output_path)
        }
        Containment::AppContainer => match container {
            Some(container) => {
                appcontainer::launch(container, case, workspace, outside, output_path)
            }
            // Reaching here without a container is a probe bug, not a sandbox result.
            None => LaunchOutcome {
                line: None,
                launch_error: Some("appcontainer was not prepared".to_string()),
                exit_code: None,
            },
        },
    }
}

/// Run `case` in a child under `containment`, on a platform without these mechanisms.
#[cfg(not(windows))]
pub fn launch(
    containment: Containment,
    case: &str,
    workspace: &Path,
    outside: &Path,
    output_path: &Path,
) -> LaunchOutcome {
    match containment {
        Containment::Baseline => baseline(case, workspace, outside, output_path),
        Containment::RestrictedToken | Containment::AppContainer => LaunchOutcome {
            line: None,
            launch_error: Some(format!(
                "{} is not implemented on this platform",
                containment.as_str()
            )),
            exit_code: None,
        },
    }
}

fn child_command(case: &str, workspace: &Path, outside: &Path) -> Command {
    let exe = std::env::current_exe().expect("probe executable path");
    let mut command = Command::new(exe);
    command
        .arg("--child")
        .arg(case)
        .env("SANDBOX_PROBE_WORKSPACE", workspace)
        .env("SANDBOX_PROBE_OUTSIDE", outside);
    command
}

fn baseline(case: &str, workspace: &Path, outside: &Path, output_path: &Path) -> LaunchOutcome {
    let file = match std::fs::File::create(output_path) {
        Ok(file) => file,
        Err(error) => {
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!("could not open {}: {error}", output_path.display())),
                exit_code: None,
            }
        }
    };
    let stderr = match file.try_clone() {
        Ok(clone) => clone,
        Err(error) => {
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!("could not clone handle: {error}")),
                exit_code: None,
            }
        }
    };
    let child = child_command(case, workspace, outside)
        .stdout(std::process::Stdio::from(file))
        .stderr(std::process::Stdio::from(stderr))
        .stdin(std::process::Stdio::null())
        .spawn();
    match child {
        Ok(mut child) => {
            let status = child.wait().ok();
            LaunchOutcome {
                line: read_result(output_path),
                launch_error: None,
                exit_code: status.and_then(|status| status.code()),
            }
        }
        Err(error) => LaunchOutcome {
            line: None,
            launch_error: Some(format!("spawn failed: {error}")),
            exit_code: None,
        },
    }
}

pub(crate) fn read_result(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    text.lines()
        .find(|line| line.starts_with("RESULT "))
        .map(str::to_string)
}

#[cfg(windows)]
mod windows {
    use super::{read_result, LaunchOutcome};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::{
        CreateRestrictedToken, SetTokenInformation, TokenIntegrityLevel, DISABLE_MAX_PRIVILEGE,
        LUA_TOKEN, TOKEN_ADJUST_DEFAULT, TOKEN_ADJUST_SESSIONID, TOKEN_ASSIGN_PRIMARY,
        TOKEN_DUPLICATE, TOKEN_QUERY,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_ALWAYS,
    };
    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, GetCurrentProcess, OpenProcessToken, CREATE_NO_WINDOW,
        PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
    };

    fn wide(value: &OsStr) -> Vec<u16> {
        value.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// The `CreateRestrictedToken` chain plus a lowered integrity level.
    ///
    /// Low integrity is what actually refuses a write outside the granted tree: the
    /// user's own ACLs still allow it, but the mandatory label does not.
    pub fn restricted_token(
        case: &str,
        workspace: &Path,
        outside: &Path,
        output_path: &Path,
    ) -> LaunchOutcome {
        unsafe {
            let mut token: HANDLE = std::ptr::null_mut();
            if OpenProcessToken(
                GetCurrentProcess(),
                // ADJUST_DEFAULT is required for TokenIntegrityLevel: without it the
                // label is refused with ERROR_ACCESS_DENIED even for the user's own
                // token, which is exactly what the first run reported.
                TOKEN_ASSIGN_PRIMARY
                    | TOKEN_DUPLICATE
                    | TOKEN_QUERY
                    | TOKEN_ADJUST_DEFAULT
                    | TOKEN_ADJUST_SESSIONID,
                &mut token,
            ) == 0
            {
                return failure("OpenProcessToken", GetLastError());
            }

            let mut restricted: HANDLE = std::ptr::null_mut();
            let created = CreateRestrictedToken(
                token,
                DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                0,
                std::ptr::null(),
                &mut restricted,
            );
            CloseHandle(token);
            if created == 0 {
                return failure("CreateRestrictedToken", GetLastError());
            }

            if let Some(error) = set_low_integrity(restricted) {
                CloseHandle(restricted);
                return LaunchOutcome {
                    line: None,
                    launch_error: Some(error),
                    exit_code: None,
                };
            }

            let result = spawn_with_token(restricted, case, workspace, outside, output_path);
            CloseHandle(restricted);
            result
        }
    }

    /// Lower the token's mandatory label to Low (`S-1-16-4096`).
    unsafe fn set_low_integrity(token: HANDLE) -> Option<String> {
        use windows_sys::Win32::Security::Authorization::ConvertStringSidToSidW;
        use windows_sys::Win32::Security::GetLengthSid;
        let sid_name: Vec<u16> = "S-1-16-4096"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut sid: *mut std::ffi::c_void = std::ptr::null_mut();
        if ConvertStringSidToSidW(sid_name.as_ptr(), &mut sid) == 0 {
            return Some(format!("ConvertStringSidToSidW failed: {}", GetLastError()));
        }
        // TOKEN_MANDATORY_LABEL is { Label: SID_AND_ATTRIBUTES }.
        #[repr(C)]
        struct SidAndAttributes {
            sid: *mut std::ffi::c_void,
            attributes: u32,
        }
        #[repr(C)]
        struct MandatoryLabel {
            label: SidAndAttributes,
        }
        let label = MandatoryLabel {
            label: SidAndAttributes {
                sid,
                // SE_GROUP_INTEGRITY
                attributes: 0x0000_0020,
            },
        };
        let size = 8 + GetLengthSid(sid) as u32;
        let written = SetTokenInformation(
            token,
            TokenIntegrityLevel,
            (&label as *const MandatoryLabel).cast(),
            size,
        );
        let error = if written == 0 {
            Some(format!(
                "SetTokenInformation(TokenIntegrityLevel): {}",
                GetLastError()
            ))
        } else {
            None
        };
        windows_sys::Win32::Foundation::LocalFree(sid as *mut std::ffi::c_void);
        error
    }

    unsafe fn spawn_with_token(
        token: HANDLE,
        case: &str,
        workspace: &Path,
        outside: &Path,
        output_path: &Path,
    ) -> LaunchOutcome {
        let exe = match std::env::current_exe() {
            Ok(path) => path,
            Err(error) => {
                return LaunchOutcome {
                    line: None,
                    launch_error: Some(format!("current_exe: {error}")),
                    exit_code: None,
                }
            }
        };

        // The handle must be inheritable, or the child inherits an invalid stdout and
        // every RESULT line goes nowhere — which is exactly what the first run did.
        let mut attributes: windows_sys::Win32::Security::SECURITY_ATTRIBUTES = std::mem::zeroed();
        attributes.nLength =
            std::mem::size_of::<windows_sys::Win32::Security::SECURITY_ATTRIBUTES>() as u32;
        attributes.bInheritHandle = 1;

        let handle = CreateFileW(
            wide(output_path.as_os_str()).as_ptr(),
            FILE_GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &attributes,
            OPEN_ALWAYS,
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            return failure("CreateFileW", GetLastError());
        }

        let mut startup: STARTUPINFOW = std::mem::zeroed();
        startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdOutput = handle;
        startup.hStdError = handle;
        startup.hStdInput = std::ptr::null_mut();

        let mut info: PROCESS_INFORMATION = std::mem::zeroed();

        // The command line: the probe itself, in child mode.
        let mut command_line: Vec<u16> = format!(
            "\"{}\" --child {case} --workspace \"{}\" --outside \"{}\"",
            exe.display(),
            workspace.display(),
            outside.display()
        )
        .encode_utf16()
        .collect();
        command_line.push(0);

        // The child inherits this process' environment, which is the same environment
        // a tool call would get; the read-env case is about what a sandbox grants.
        let cwd = wide(workspace.as_os_str());
        let created = CreateProcessAsUserW(
            token,
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_NO_WINDOW,
            std::ptr::null(),
            cwd.as_ptr(),
            &startup,
            &mut info,
        );
        let _ = outside;
        if created == 0 {
            let error = GetLastError();
            CloseHandle(handle);
            return failure("CreateProcessAsUserW", error);
        }

        windows_sys::Win32::System::Threading::WaitForSingleObject(info.hProcess, 30_000);
        let mut code: u32 = 0;
        windows_sys::Win32::System::Threading::GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        CloseHandle(info.hThread);
        CloseHandle(handle);

        LaunchOutcome {
            line: read_result(output_path),
            launch_error: None,
            exit_code: Some(code as i32),
        }
    }

    fn failure(what: &str, code: u32) -> LaunchOutcome {
        LaunchOutcome {
            line: None,
            launch_error: Some(format!("{what} failed with Win32 error {code}")),
            exit_code: None,
        }
    }
}

/// Where probe scratch lives: under the caller's directory, never the system temp.
pub fn scratch_dir(base: &Path) -> PathBuf {
    let dir = base.join("sandbox-probe");
    let _ = std::fs::create_dir_all(&dir);
    dir
}
