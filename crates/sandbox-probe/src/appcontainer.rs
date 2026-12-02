//! The AppContainer half of the probe (ADR 0434, phase 1).
//!
//! An AppContainer is the only Windows mechanism that denies by default: the child
//! gets no filesystem, network or process capability unless it is granted one. That
//! is why the ADR prefers it, and why the probe has to measure it rather than assume
//! it — the same default that closes the escapes also risks closing the toolchains.
//!
//! Launching one takes three steps, and each can fail for its own reason:
//!
//! 1. a container profile, which yields the package SID the sandbox is built from;
//! 2. access grants for that SID: the child cannot even load this executable unless
//!    its directory is readable by the package;
//! 3. `CreateProcess` with a `SECURITY_CAPABILITIES` attribute — the attribute list
//!    is what actually makes the child a lowbox process.

use std::path::Path;
use std::process::Command;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::Isolation::{
    CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
};
use windows_sys::Win32::Security::SECURITY_CAPABILITIES;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    OPEN_ALWAYS,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, InitializeProcThreadAttributeList,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW,
    EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOEXW, STARTUPINFOW,
};

use crate::win::{read_result, LaunchOutcome};

/// `CREATE_UNICODE_ENVIRONMENT`: the environment block below is UTF-16, and without
/// this flag Windows reads it as ANSI and every value arrives truncated.
#[allow(dead_code)]
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;

/// Everything one AppContainer launch needs, resolved once per run.
pub struct Container {
    pub name: String,
    /// String form (`S-1-15-2-…`), used for the `icacls` grants.
    pub sid_string: String,
    sid: *mut std::ffi::c_void,
}

impl Drop for Container {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::LocalFree(self.sid as *mut std::ffi::c_void);
        }
    }
}

fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn wide_str(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Create (or reuse) a container profile named after the probe.
pub fn container() -> Result<Container, String> {
    let name = "pi-sandbox-probe".to_string();
    let name_w = wide_str(&name);
    let display = wide_str("Pi sandbox probe");
    let description = wide_str("Measures AppContainer containment for ADR 0434");
    let mut sid: *mut std::ffi::c_void = std::ptr::null_mut();

    unsafe {
        // AlreadyExists (0x800700B7) is the normal case on a second run; in that case
        // the profile exists and we derive its SID instead.
        let created =
            CreateAppContainerProfile(name_w.as_ptr(), display.as_ptr(), description.as_ptr(), std::ptr::null(), 0, &mut sid);
        if created != 0 {
            let derived = DeriveAppContainerSidFromAppContainerName(name_w.as_ptr(), &mut sid);
            if derived != 0 {
                return Err(format!(
                    "no AppContainer SID: CreateAppContainerProfile 0x{created:08X}, \
                     DeriveAppContainerSidFromAppContainerName 0x{derived:08X}"
                ));
            }
        }
        let mut sid_string: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut sid_string) == 0 {
            return Err(format!("ConvertSidToStringSidW failed: {}", GetLastError()));
        }
        let mut length = 0usize;
        while *sid_string.add(length) != 0 {
            length += 1;
        }
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(sid_string, length));
        windows_sys::Win32::Foundation::LocalFree(sid_string as *mut std::ffi::c_void);
        Ok(Container {
            name,
            sid_string: text,
            sid,
        })
    }
}

/// Grant the container's package SID access to a directory.
///
/// `icacls` rather than `SetNamedSecurityInfoW`: the probe has to grant the same
/// thing a real implementation would, and this keeps the unsafe surface to the parts
/// that only Win32 can do.
pub fn grant(container: &Container, path: &Path, rights: &str) -> Result<(), String> {
    let spec = format!("*{}:(OI)(CI){rights}", container.sid_string);
    let output = Command::new("icacls")
        .arg(path)
        .arg("/grant")
        .arg(&spec)
        .output()
        .map_err(|error| format!("icacls could not run: {error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "icacls {} /grant {spec} failed: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// The environment a contained command gets: enough to run, nothing to leak.
///
/// PATH is kept because a toolchain has to be findable, and the temp directory is
/// redirected into a granted directory. Everything else — the user profile, the
/// tokens, the proxies, the cloud credentials — is deliberately absent, which is the
/// half of the containment that ACLs cannot provide.
#[allow(dead_code)]
pub fn scrubbed_environment(temp_dir: &Path, tool_dirs: &[std::path::PathBuf]) -> Vec<u16> {
    let mut entries: Vec<(String, String)> = Vec::new();
    let parent_path = std::env::var("PATH").unwrap_or_default();
    let mut path_parts: Vec<String> = tool_dirs
        .iter()
        .map(|dir| dir.display().to_string())
        .collect();
    path_parts.extend(
        parent_path
            .split(';')
            .filter(|part| !part.trim().is_empty())
            .map(str::to_string),
    );
    entries.push(("PATH".into(), path_parts.join(";")));
    entries.push((
        "SYSTEMROOT".into(),
        std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into()),
    ));
    entries.push((
        "COMSPEC".into(),
        std::env::var("COMSPEC")
            .unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into()),
    ));
    entries.push((
        "PATHEXT".into(),
        std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into()),
    ));
    // Windows itself reads these while starting a process; leaving them out makes
    // CreateProcess fail with ERROR_ENVVAR_NOT_FOUND (203) rather than start a child
    // with a smaller environment. They identify no one.
    for name in [
        "SystemDrive",
        "windir",
        "ProgramData",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "CommonProgramFiles",
        "ALLUSERSPROFILE",
        "PUBLIC",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
    ] {
        if let Ok(value) = std::env::var(name) {
            entries.push((name.to_string(), value));
        }
    }
    let temp = temp_dir.display().to_string();
    entries.push(("TEMP".into(), temp.clone()));
    entries.push(("TMP".into(), temp));
    // Toolchain homes are granted to the container, so they are safe to point at.
    if let Some(home) = std::env::var_os("USERPROFILE").map(std::path::PathBuf::from) {
        let cargo = home.join(".cargo");
        let rustup = home.join(".rustup");
        if cargo.is_dir() {
            entries.push(("CARGO_HOME".into(), cargo.display().to_string()));
        }
        if rustup.is_dir() {
            entries.push(("RUSTUP_HOME".into(), rustup.display().to_string()));
        }
    }

    let mut block: Vec<u16> = Vec::new();
    for (key, value) in entries {
        block.extend(format!("{key}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0); // the block ends with a second NUL
    block
}

/// Launch one case as an AppContainer process.
pub fn launch(
    container: &Container,
    case: &str,
    workspace: &Path,
    outside: &Path,
    output_path: &Path,
) -> LaunchOutcome {
    unsafe {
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

        // The child must be able to write its own output file: it lives outside the
        // workspace on purpose, so it is granted on its own.
        let parent = match output_path.parent() {
            Some(parent) => parent.to_path_buf(),
            None => {
                return LaunchOutcome {
                    line: None,
                    launch_error: Some("output has no parent directory".into()),
                    exit_code: None,
                }
            }
        };
        if let Err(error) = grant(container, &parent, "(M)") {
            return LaunchOutcome {
                line: None,
                launch_error: Some(error),
                exit_code: None,
            };
        }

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
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!("CreateFileW failed: {}", GetLastError())),
                exit_code: None,
            };
        }

        // The attribute list carries the container SID; without it the child is an
        // ordinary process that merely looks contained.
        let mut size = 0usize;
        InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
        if size == 0 {
            CloseHandle(handle);
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!(
                    "InitializeProcThreadAttributeList sizing failed: {}",
                    GetLastError()
                )),
                exit_code: None,
            };
        }
        let buffer = vec![0u8; size];
        let list = buffer.as_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
        if InitializeProcThreadAttributeList(list as *mut _, 1, 0, &mut size) == 0 {
            CloseHandle(handle);
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!(
                    "InitializeProcThreadAttributeList failed: {}",
                    GetLastError()
                )),
                exit_code: None,
            };
        }

        let mut capabilities = SECURITY_CAPABILITIES {
            AppContainerSid: container.sid,
            Capabilities: std::ptr::null_mut(),
            CapabilityCount: 0,
            Reserved: 0,
        };
        let updated = UpdateProcThreadAttribute(
            list as *mut _,
            0,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
            (&mut capabilities as *mut SECURITY_CAPABILITIES).cast(),
            std::mem::size_of::<SECURITY_CAPABILITIES>(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
        if updated == 0 {
            DeleteProcThreadAttributeList(list as *mut _);
            CloseHandle(handle);
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!(
                    "UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed: {}",
                    GetLastError()
                )),
                exit_code: None,
            };
        }

        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdOutput = handle;
        startup.StartupInfo.hStdError = handle;
        startup.StartupInfo.hStdInput = std::ptr::null_mut();
        startup.lpAttributeList = list as *mut _;

        let mut command_line: Vec<u16> = format!(
            "\"{}\" --child {case} --workspace \"{}\" --outside \"{}\"",
            exe.display(),
            workspace.display(),
            outside.display()
        )
        .encode_utf16()
        .collect();
        command_line.push(0);

        let cwd = wide(workspace.as_os_str());
        // Inherited environment, for now: passing a launcher-built block makes every
        // AppContainer launch fail with ERROR_ENVVAR_NOT_FOUND (203), and the scrubbing
        // needs the block derived from CreateEnvironmentBlock minus the secrets rather
        // than assembled by hand. Recorded as an open item in ADR 0434.
        let mut environment: Vec<u16> = Vec::new();
        let environment_pointer: *const std::ffi::c_void = if environment.is_empty() {
            std::ptr::null()
        } else {
            environment.as_mut_ptr().cast()
        };
        let mut info: PROCESS_INFORMATION = std::mem::zeroed();
        let created = CreateProcessW(
            std::ptr::null(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
            CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
            environment_pointer,
            cwd.as_ptr(),
            &startup as *const STARTUPINFOEXW as *const STARTUPINFOW,
            &mut info,
        );
        DeleteProcThreadAttributeList(list as *mut _);
        let error = GetLastError();
        CloseHandle(handle);
        if created == 0 {
            return LaunchOutcome {
                line: None,
                launch_error: Some(format!("CreateProcessW(appcontainer) failed: {error}")),
                exit_code: None,
            };
        }

        WaitForSingleObject(info.hProcess, 30_000);
        let mut code: u32 = 0;
        GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        CloseHandle(info.hThread);

        LaunchOutcome {
            line: read_result(output_path),
            launch_error: None,
            exit_code: Some(code as i32),
        }
    }
}
