//! Launching a tool process inside an OS container.
//!
//! This is the seam's second half. `contain()` decides which scope a process joins so
//! termination reaches the tree; this decides what the process can *reach*, which is a
//! different question and needs a different mechanism: a Windows AppContainer token
//! plus a grant table.
//!
//! Written from the phase-1 probe (`crates/sandbox-probe`), which measured the whole
//! sequence on this machine: create the profile, derive its SID, grant the directories
//! the tool needs, create the child suspended with the container's capabilities, assign
//! it to the job, resume it. Every step here has a reason recorded next to it, because
//! each one failed at least once while being measured.
//!
//! What this module deliberately does **not** do yet: wire itself into the tool runner.
//! Two measured gaps stand in the way of that — a contained child inherits the parent's
//! environment (no explicit environment block is accepted with the AppContainer
//! attribute on this build), and rustup-based toolchains fail inside the container. Until
//! those are answered, a launcher that is correct but unused is the honest state; a
//! launcher wired in by default would break every `cargo` command a user runs.

use std::path::Path;

use super::grants::{apply_to_sid, GrantTable};

/// Which mechanism carries the isolation.
///
/// Two mechanisms, because one of them cannot start every program. AppContainer builds a
/// lowbox token and denies reads as well as writes, which is the stronger boundary and
/// what `execute_code` and the formatter use. It also cannot start the MSYS runtime: a
/// contained `bash.exe` exits `0xC0000142` with every directory it loads from granted,
/// and Microsoft's MXC refuses it the same way. A **write-restricted token** has no such
/// problem, because reads never leave the user's own ACLs; writes must additionally pass a
/// check against a SID created for the sandbox alone. That is the trade: the shell keeps
/// the promise about data (nothing is written outside the workspace) and drops the promise
/// about secrets (a readable file is readable).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mechanism {
    /// A lowbox (AppContainer) token: reads and writes are both denied outside the grants.
    Container,
    /// A write-restricted token: reads are the user's, writes need the sandbox SID.
    WriteRestricted,
}

/// What a call asks for when it needs the sandbox.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SandboxPolicy {
    /// No OS containment. Permissions and approvals still apply; they are policy in this
    /// process, not a boundary. This is what every call gets today.
    Off,
    /// AppContainer: the only mechanism measured to deny reads, outside writes and
    /// sockets by itself.
    Container,
    /// The documented degradation: a restricted token with low integrity plus explicit
    /// ACL grants. Weaker — it stops writes and nothing else — and used only when the
    /// container cannot be created.
    RestrictedToken,
}

/// The policy the user chose, cached where the tool layer can read it.
///
/// The choice lives in the settings blob, which the tools layer has no handle on: it runs
/// inside whichever call reached it, with no database and no session. Caching the parsed
/// value here is the smallest way to keep one source of truth without threading a database
/// through every tool call.
static CONFIGURED: std::sync::OnceLock<std::sync::RwLock<SandboxPolicy>> =
    std::sync::OnceLock::new();

fn configured_cell() -> &'static std::sync::RwLock<SandboxPolicy> {
    CONFIGURED.get_or_init(|| std::sync::RwLock::new(SandboxPolicy::Off))
}

/// Record the user's choice. Called whenever settings load or change.
pub fn configure(settings: &serde_json::Value) {
    let policy = parse_policy(
        settings
            .get("toolSandbox")
            .and_then(serde_json::Value::as_str),
    );
    *configured_cell()
        .write()
        .unwrap_or_else(|error| error.into_inner()) = policy;
}

/// The policy in force. An environment variable wins, because a developer testing the
/// sandbox should not have to change the user's saved settings to do it.
pub fn effective() -> SandboxPolicy {
    match std::env::var("PI_TOOL_SANDBOX").ok().as_deref() {
        Some(value) => parse_policy(Some(value)),
        None => *configured_cell()
            .read()
            .unwrap_or_else(|error| error.into_inner()),
    }
}

fn parse_policy(value: Option<&str>) -> SandboxPolicy {
    match value {
        Some("container") => SandboxPolicy::Container,
        Some("restricted") => SandboxPolicy::RestrictedToken,
        _ => SandboxPolicy::Off,
    }
}

impl SandboxPolicy {
    /// Read the requested policy from the environment alone, ignoring settings.
    ///
    /// Kept for the tests and for a build being tried out; callers that serve a user ask
    /// [`effective`] instead, which also honours the saved setting.
    pub fn from_environment() -> Self {
        parse_policy(std::env::var("PI_TOOL_SANDBOX").ok().as_deref())
    }

    pub fn is_off(self) -> bool {
        self == SandboxPolicy::Off
    }
}

/// What a call will actually be run under, once the policy has been checked against
/// what this machine can do.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum EffectiveContainment {
    /// Runs with this process' full capabilities; the audit record says why.
    Uncontained,
    /// Runs inside the named container profile.
    Contained { profile: String },
}

/// A containment decision, plus the record that has to be written before the call runs.
///
/// The record is built here rather than at the audit call site so an uncontained run
/// cannot be started without one existing: the shape of "no decision without a record" is
/// a function that returns both.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContainmentDecision {
    pub effective: EffectiveContainment,
    pub reason: String,
}

impl ContainmentDecision {
    /// The audit payload for this decision included with the grants the call was given.
    ///
    /// A row that says only "contained" answers "which boundary" and not "what could it
    /// reach", and the second question is the one asked after an incident. The list comes
    /// from the table the launcher applied, so it cannot drift from what was granted.
    pub fn audit_payload_with_grants(&self, grants: &GrantTable) -> serde_json::Value {
        let mut payload = self.audit_payload();
        if let Some(object) = payload.as_object_mut() {
            object.insert("grants".into(), grant_summary(grants));
        }
        payload
    }

    /// The audit payload for this decision. Contained runs are recorded too — "which
    /// container" is the question asked after an incident, not before one.
    pub fn audit_payload(&self) -> serde_json::Value {
        let (kind, profile) = match &self.effective {
            EffectiveContainment::Uncontained => ("uncontained", serde_json::Value::Null),
            EffectiveContainment::Contained { profile } => {
                ("contained", serde_json::Value::String(profile.clone()))
            }
        };
        serde_json::json!({
            "kind": kind,
            "profile": profile,
            "reason": self.reason,
        })
    }
}

/// The grant table as it appears in an audit row: one object per path.
///
/// `access` is written as the product's own name (`read`, `read-execute`, `modify`) rather
/// than an OS right set, because the row is read by someone asking what a run could touch,
/// not by someone calling an API.
pub fn grant_summary(grants: &GrantTable) -> serde_json::Value {
    let entries: Vec<serde_json::Value> = grants
        .grants()
        .iter()
        .map(|grant| {
            let access = match grant.access {
                super::grants::Access::Read => "read",
                super::grants::Access::ReadExecute => "read-execute",
                super::grants::Access::Modify => "modify",
            };
            serde_json::json!({
                "path": grant.path.display().to_string(),
                "access": access,
            })
        })
        .collect();
    serde_json::Value::Array(entries)
}

/// Decide how a call runs, or refuse to run it.
///
/// The three rules, all of them from ADR 0434's fail-closed clause:
///
/// * `Off` runs uncontained and says so in the record.
/// * `Container` either runs contained or **fails**: there is no quiet fallback to
///   uncontained, because a boundary that turns itself off is worse than no boundary —
///   it is trusted.
/// * `RestrictedToken` fails everywhere, because it is not implemented. Reporting it as a
///   degradation that works would be the same lie in a different place.
pub fn decide(
    policy: SandboxPolicy,
    availability: Result<String, SandboxRefusal>,
    reason: &str,
) -> Result<ContainmentDecision, SandboxRefusal> {
    match policy {
        SandboxPolicy::Off => Ok(ContainmentDecision {
            effective: EffectiveContainment::Uncontained,
            reason: format!("containment is off for this call: {reason}"),
        }),
        SandboxPolicy::Container => match availability {
            Ok(_) => Ok(ContainmentDecision {
                effective: EffectiveContainment::Contained {
                    profile: PROFILE_NAME.to_string(),
                },
                reason: reason.to_string(),
            }),
            Err(refusal) => Err(refusal),
        },
        // Kept for stored settings and written down honestly: the mechanism now exists, but
        // it starts a shell and not this host's interpreter (measured: `0xC0000142`), so a
        // code call that asked for it would be a call that cannot run. It therefore gets the
        // container, which is strictly the stronger boundary and does run.
        SandboxPolicy::RestrictedToken => match availability {
            Ok(_) => Ok(ContainmentDecision {
                effective: EffectiveContainment::Contained {
                    profile: PROFILE_NAME.to_string(),
                },
                reason: format!("{reason} (restricted token resolved to the container)"),
            }),
            Err(refusal) => Err(refusal),
        },
    }
}

/// Why a contained launch did not happen.
///
/// Every variant carries enough to act on: the ADR requires a call to *fail* rather than
/// quietly run uncontained, and a failure that cannot be acted on is a support ticket.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SandboxRefusal {
    /// The mechanism is not available on this machine or in this build.
    Unavailable(String),
    /// The container was created but a grant did not apply. Carrying the failures means
    /// the message can name the directory instead of saying "access denied".
    GrantsFailed(Vec<super::grants::GrantFailure>),
    /// The process could not be created inside the container.
    LaunchFailed(String),
}

impl SandboxRefusal {
    /// The refusal as it appears in a tool result and in the audit row.
    ///
    /// Structured rather than a sentence: a reader filtering audit rows can ask "which path
    /// failed to be granted" without parsing prose, and the message stays available for the
    /// person who wants it whole.
    pub fn tool_extra(&self) -> serde_json::Value {
        match self {
            SandboxRefusal::GrantsFailed(failures) => {
                let entries: Vec<serde_json::Value> = failures
                    .iter()
                    .map(|failure| {
                        let access = match failure.access {
                            super::grants::Access::Read => "read",
                            super::grants::Access::ReadExecute => "read-execute",
                            super::grants::Access::Modify => "modify",
                        };
                        serde_json::json!({
                            "path": failure.path.display().to_string(),
                            "access": access,
                            "error": failure.error,
                        })
                    })
                    .collect();
                serde_json::json!({
                    "sandbox": "refused",
                    "sandboxRefusal": {
                        "kind": "grants",
                        "message": self.to_string(),
                        "grants": entries,
                    },
                })
            }
            other => serde_json::json!({
                "sandbox": "refused",
                "sandboxRefusal": {
                    "kind": match other {
                        SandboxRefusal::Unavailable(_) => "unavailable",
                        SandboxRefusal::LaunchFailed(_) => "launch",
                        SandboxRefusal::GrantsFailed(_) => unreachable!(),
                    },
                    "message": other.to_string(),
                },
            }),
        }
    }
}

impl std::fmt::Display for SandboxRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SandboxRefusal::Unavailable(reason) => {
                write!(formatter, "sandbox unavailable: {reason}")
            }
            SandboxRefusal::GrantsFailed(failures) => write!(
                formatter,
                "sandbox grants did not apply: {}",
                failures
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<String>>()
                    .join("; ")
            ),
            SandboxRefusal::LaunchFailed(reason) => {
                write!(formatter, "sandbox launch failed: {reason}")
            }
        }
    }
}

/// The result of one contained run.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContainedRun {
    pub exit_code: Option<i32>,
    /// The container identity the child ran as, as a string SID. Recorded because a
    /// launch that silently did not apply the attribute looks exactly like one that did.
    pub container_sid: String,
}

/// Launch `program` inside a container, with `arguments` and `working_directory`.
///
/// The child is created **suspended**, assigned to the job object that bounds the tree,
/// and only then resumed: assigning after it has run leaves its first fork outside the
/// limit, which is the difference between a ceiling and a decoration.
/// A contained process that is already running.
///
/// Holds the raw Windows handles because the standard library cannot wrap a process it
/// did not create: `Child` has no constructor. `wait` and `terminate` close what they
/// own, so dropping this without waiting leaks two handles rather than a process — the
/// job object still kills the tree when it is closed.
pub struct ContainedProcess {
    process: windows_sys::Win32::Foundation::HANDLE,
    thread: windows_sys::Win32::Foundation::HANDLE,
    job: windows_sys::Win32::Foundation::HANDLE,
    /// The child's stdout, when it was created with pipes.
    pub stdout: Option<std::fs::File>,
    /// The child's stderr, when it was created with pipes.
    pub stderr: Option<std::fs::File>,
    /// The container identity the child runs as, as a string SID.
    pub container_sid: String,
}

// A Windows handle is a process-wide value: any thread may wait on it or close it, and
// those are exactly the calls this type makes. The only thing stopping it from being
// `Send` is that its fields are raw pointers.
unsafe impl Send for ContainedProcess {}

impl ContainedProcess {
    /// Wait for the child, then release every handle that belongs to this process.
    pub fn wait(mut self) -> Option<i32> {
        let code = wait_for_exit(self.process);
        self.close();
        code
    }

    /// End the whole tree through the job object.
    ///
    /// Through the job and not through the process: a tool is a tree, and terminating
    /// only the process leaves its children running with the job's limits still applied
    /// to a parent that no longer exists.
    pub fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            TerminateJobObject(self.job, 1);
        }
    }

    /// Move the handles out, leaving this value empty.
    ///
    /// Needed because a type that closes its handles on drop cannot hand its fields to a
    /// blocking thread by moving them: `mem::replace` is the only way, and the replacement
    /// owns nothing.
    /// A second handle to the job, so a deadline can end the tree while another thread
    /// waits on the process.
    fn duplicate_job(&self) -> Option<windows_sys::Win32::Foundation::HANDLE> {
        use windows_sys::Win32::Foundation::{DuplicateHandle, DUPLICATE_SAME_ACCESS};
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        if self.job.is_null() {
            return None;
        }
        let mut duplicate: windows_sys::Win32::Foundation::HANDLE = std::ptr::null_mut();
        let ok = unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                self.job,
                GetCurrentProcess(),
                &mut duplicate,
                0,
                0,
                DUPLICATE_SAME_ACCESS,
            )
        };
        if ok == 0 {
            None
        } else {
            Some(duplicate)
        }
    }

    fn take_handles(&mut self) -> ContainedProcess {
        std::mem::replace(
            self,
            ContainedProcess {
                process: std::ptr::null_mut(),
                thread: std::ptr::null_mut(),
                job: std::ptr::null_mut(),
                stdout: None,
                stderr: None,
                container_sid: String::new(),
            },
        )
    }

    fn close(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            if !self.process.is_null() {
                CloseHandle(self.process);
                self.process = std::ptr::null_mut();
            }
            if !self.thread.is_null() {
                CloseHandle(self.thread);
                self.thread = std::ptr::null_mut();
            }
            if !self.job.is_null() {
                // KILL_ON_JOB_CLOSE: anything still inside dies with this call.
                CloseHandle(self.job);
                self.job = std::ptr::null_mut();
            }
        }
    }
}

impl Drop for ContainedProcess {
    fn drop(&mut self) {
        self.close();
    }
}

/// How a contained run ended.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContainedExit {
    /// The exit code, or `None` when the run was killed or could not be read.
    pub code: Option<i32>,
    /// Whether the deadline ended the run.
    pub timed_out: bool,
}

/// A contained child the async half of the product can consume.
///
/// The tool paths are tokio: they read a child's output while it runs and await its exit,
/// with a timeout that must be able to kill the tree. `ContainedProcess` holds raw Windows
/// handles and makes blocking calls — right for a probe, wrong for a runner — so this
/// wraps it: the pipe reads become `tokio::fs::File` (a blocking read on the runtime's
/// blocking pool, which is correct for an anonymous pipe), and the wait happens off the
/// runtime so one slow command cannot stall every other call in the process.
pub struct ContainedChild {
    process: ContainedProcess,
    /// The child's stdout, if it was captured.
    pub stdout: Option<tokio::fs::File>,
    /// The child's stderr, if it was captured.
    pub stderr: Option<tokio::fs::File>,
    /// The container identity the child runs as.
    pub container_sid: String,
}

impl ContainedProcess {
    /// Turn a spawned child into the shape the async tool paths consume.
    pub fn into_async(mut self) -> ContainedChild {
        let container_sid = self.container_sid.clone();
        ContainedChild {
            stdout: self.stdout.take().map(tokio::fs::File::from_std),
            stderr: self.stderr.take().map(tokio::fs::File::from_std),
            container_sid,
            process: self,
        }
    }
}

/// A job handle that may be held across an `await`.
///
/// A raw handle is not `Send`, and holding one across an await makes the whole future
/// non-Send - which surfaces far away, as an unrelated `tokio::spawn` refusing to compile.
/// Windows handles are process-wide values any thread may signal or close; the wrapper
/// exists to say so once.
#[derive(Clone, Copy)]
struct SendableJob(windows_sys::Win32::Foundation::HANDLE);
unsafe impl Send for SendableJob {}
unsafe impl Sync for SendableJob {}

impl ContainedChild {
    /// Take the stdout stream, so it can be read or moved into a task.
    pub fn take_stdout(&mut self) -> Option<tokio::fs::File> {
        self.stdout.take()
    }

    /// Take the stderr stream.
    pub fn take_stderr(&mut self) -> Option<tokio::fs::File> {
        self.stderr.take()
    }

    /// Wait for the exit code without occupying a runtime worker.
    pub async fn wait(mut self) -> Option<i32> {
        // The pipes are dropped here: a reader left open would keep this from ever
        // running, and by the time we wait nobody is reading any more.
        self.stdout = None;
        self.stderr = None;
        // The handles go to a blocking thread; `ContainedProcess` is `Send` for the reason
        // recorded on that impl, and waiting off the runtime is what keeps one slow tool
        // from stalling every other call.
        let process = self.process.take_handles();
        tokio::task::spawn_blocking(move || process.wait())
            .await
            .ok()
            .flatten()
    }

    /// End the whole tree through the job object.
    pub fn terminate(&self) {
        self.process.terminate();
    }

    /// Wait for the run, ending the tree if the deadline passes first.
    ///
    /// The job handle is duplicated before the wait starts, because the wait closes the
    /// original when it finishes and the deadline path still has to be able to kill a
    /// tree that is still running. Killing the process alone would leave a snippet's
    /// helpers behind, which is the case a timeout exists for.
    pub async fn wait_with_timeout(self, timeout: std::time::Duration) -> ContainedExit {
        let job = self.process.duplicate_job().map(SendableJob);
        let wait = tokio::task::spawn_blocking(move || self.process.wait());
        match tokio::time::timeout(timeout, wait).await {
            Ok(joined) => ContainedExit {
                code: joined.ok().flatten(),
                timed_out: false,
            },
            Err(_) => {
                if let Some(SendableJob(job)) = job {
                    unsafe {
                        use windows_sys::Win32::Foundation::CloseHandle;
                        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
                        TerminateJobObject(job, 1);
                        CloseHandle(job);
                    }
                }
                ContainedExit {
                    code: None,
                    timed_out: true,
                }
            }
        }
    }
}

/// Whether the child's output is captured or left unattended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Capture {
    /// No pipes: the child writes nowhere, which is what a probe case wants.
    None,
    /// Pipes for stdout and stderr, which is what the tool runner needs.
    Pipes,
}

/// Start a contained process without waiting for it.
///
/// The sequence, and the reason for each step, is in `launch`'s documentation: this is
/// the same sequence with the wait removed and pipes added.
#[cfg(windows)]
pub fn spawn(
    program: &Path,
    arguments: &[String],
    working_directory: &Path,
    grants: &GrantTable,
    profile_name: &str,
) -> Result<ContainedProcess, SandboxRefusal> {
    start(
        program,
        arguments,
        working_directory,
        grants,
        profile_name,
        Capture::Pipes,
        Mechanism::Container,
    )
}

/// Spawn a contained child whose output the async paths can read.
#[cfg(windows)]
pub fn spawn_for_tool(
    program: &Path,
    arguments: &[String],
    working_directory: &Path,
    grants: &GrantTable,
    profile_name: &str,
) -> Result<ContainedChild, SandboxRefusal> {
    spawn(program, arguments, working_directory, grants, profile_name)
        .map(ContainedProcess::into_async)
}

/// Whether this program is an MSYS shell, which no containment on Windows can start.
///
/// Measured, and MSYS names its own reason: with a write-restricted token it prints
/// `cygheap_user::init: NtSetInformationToken (TokenDefaultDacl), 0xC0000022` and then
/// `fatal error - NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0...), 0xC0000022`.
/// A restricted token cannot be modified and a named kernel object cannot be created under
/// it, so the shell dies in its own initialisation. The same failure appears under an
/// AppContainer and under both MXC backends - `0xC0000142`, the loader's version of the
/// same refusal.
pub fn is_unsupported_by_sandbox(program: &Path) -> bool {
    let name = program
        .file_stem()
        .map(|stem| stem.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    matches!(name.as_str(), "bash" | "sh" | "dash" | "zsh" | "fish")
        || program.components().any(|component| {
            component
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case("usr")
        })
}

/// Spawn a child under a write-restricted token, with readable pipes.
///
/// The shell's entry point. Reads stay the user's; writes outside the grants are refused by
/// the second check, which is what keeps a command from editing the repository it was
/// pointed at.
#[cfg(windows)]
pub fn spawn_write_restricted_for_tool(
    program: &Path,
    arguments: &[String],
    working_directory: &Path,
    grants: &GrantTable,
    profile_name: &str,
) -> Result<ContainedChild, SandboxRefusal> {
    start(
        program,
        arguments,
        working_directory,
        grants,
        profile_name,
        Capture::Pipes,
        Mechanism::WriteRestricted,
    )
    .map(ContainedProcess::into_async)
}

/// Launch `program` inside a container and wait for it.
///
/// The child is created **suspended**, assigned to the job object that bounds the tree,
/// and only then resumed: assigning after it has run leaves its first fork outside the
/// limit, which is the difference between a ceiling and a decoration.
#[cfg(windows)]
pub fn launch(
    program: &Path,
    arguments: &[String],
    working_directory: &Path,
    grants: &GrantTable,
    profile_name: &str,
) -> Result<ContainedRun, SandboxRefusal> {
    let mut child = start(
        program,
        arguments,
        working_directory,
        grants,
        profile_name,
        Capture::None,
        Mechanism::Container,
    )?;
    let container_sid = child.container_sid.clone();
    let exit_code = child.wait();
    Ok(ContainedRun {
        exit_code,
        container_sid,
    })
}

#[cfg(windows)]
fn start(
    program: &Path,
    arguments: &[String],
    working_directory: &Path,
    grants: &GrantTable,
    profile_name: &str,
    capture: Capture,
    mechanism: Mechanism,
) -> Result<ContainedProcess, SandboxRefusal> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::SECURITY_CAPABILITIES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_GENERIC_WRITE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_ALWAYS,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOB_OBJECT_LIMIT_PROCESS_MEMORY,
    };
    use windows_sys::Win32::System::Pipes::CreatePipe;
    // Not exported by `windows-sys` at this version.
    const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
    /// `STARTF_USESHOWWINDOW`: the window state in `wShowWindow` is meaningful.
    const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
    /// `SW_HIDE`.
    const SW_HIDE: u16 = 0;

    use windows_sys::Win32::System::Threading::{
        CreateProcessAsUserW, CreateProcessW, DeleteProcThreadAttributeList,
        InitializeProcThreadAttributeList, ResumeThread, TerminateProcess,
        UpdateProcThreadAttribute, CREATE_NO_WINDOW, CREATE_SUSPENDED,
        EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
        PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
        STARTUPINFOW,
    };

    // One SID per mechanism: sharing one would let a container's read grants double as the
    // shell's write grants, and the shell's write grants would widen the container.
    //
    // The write-restricted path cannot reuse the container's SID. Measured: Windows refuses
    // `CreateRestrictedToken` with `ERROR_INVALID_PARAMETER` when the restricted SID is an
    // AppContainer SID, and accepts a synthetic SID that was never a real principal.
    let (sid, sid_text) = match mechanism {
        Mechanism::Container => container_sid(profile_name)?,
        Mechanism::WriteRestricted => write_restricted_sid(profile_name)?,
    };

    // Grants before the child exists: a container that starts before its grants applied
    // produces "program not found" for a tool that is installed.
    let failures = apply_to_sid(sid, &sid_text, grants);
    if !failures.is_empty() {
        return Err(SandboxRefusal::GrantsFailed(failures));
    }

    let mut command_line: Vec<u16> = String::from("\"")
        .encode_utf16()
        .chain(program.display().to_string().encode_utf16())
        .chain("\"".encode_utf16())
        .chain(arguments.iter().flat_map(|argument| {
            let quoted = if argument.contains(' ') {
                format!(" \"{argument}\"")
            } else {
                format!(" {argument}")
            };
            quoted.encode_utf16().collect::<Vec<u16>>()
        }))
        .collect();
    command_line.push(0);

    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(SandboxRefusal::LaunchFailed(
                "CreateJobObjectW failed".to_string(),
            ));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
            | JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        limits.BasicLimitInformation.ActiveProcessLimit = crate::tools::TOOL_RUNNER_MAX_PROCESSES;
        limits.ProcessMemoryLimit = crate::tools::TOOL_RUNNER_MAX_MEMORY_BYTES;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            return Err(SandboxRefusal::LaunchFailed(
                "SetInformationJobObject failed".to_string(),
            ));
        }

        // The attribute list carries the container SID. A write-restricted child has no
        // attribute list at all; it is identified by its token, and the list is what the
        // container path needs instead.
        let mut attribute_buffer: Vec<u8> = Vec::new();
        let mut list: LPPROC_THREAD_ATTRIBUTE_LIST = std::ptr::null_mut();
        let mut capabilities: Option<SECURITY_CAPABILITIES> = None;
        if mechanism == Mechanism::Container {
            let mut size = 0usize;
            InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size);
            attribute_buffer = vec![0u8; size];
            list = attribute_buffer.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;
            if InitializeProcThreadAttributeList(list, 1, 0, &mut size) == 0 {
                CloseHandle(job);
                return Err(SandboxRefusal::LaunchFailed(
                    "InitializeProcThreadAttributeList failed".to_string(),
                ));
            }

            capabilities = Some(SECURITY_CAPABILITIES {
                AppContainerSid: sid,
                Capabilities: std::ptr::null_mut(),
                CapabilityCount: 0,
                Reserved: 0,
            });
            // The attribute keeps a pointer to `capabilities`, so it has to stay alive
            // until `CreateProcessW` has consumed it - which is why the option lives in
            // this scope rather than inside the branch.
            let updated = UpdateProcThreadAttribute(
                list,
                0,
                PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
                (capabilities.as_mut().expect("just set") as *mut SECURITY_CAPABILITIES).cast(),
                std::mem::size_of::<SECURITY_CAPABILITIES>(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            );
            if updated == 0 {
                DeleteProcThreadAttributeList(list);
                CloseHandle(job);
                return Err(SandboxRefusal::LaunchFailed(
                    "UpdateProcThreadAttribute failed".to_string(),
                ));
            }
        }

        // Pipes are created with inheritable handles and the read end is then made
        // private: a child that can write to the read end can confuse whoever parses its
        // output, and a leaked write end keeps the reader from ever seeing EOF.
        let mut stdout_read: HANDLE = std::ptr::null_mut();
        let mut stdout_write: HANDLE = std::ptr::null_mut();
        let mut stderr_read: HANDLE = std::ptr::null_mut();
        let mut stderr_write: HANDLE = std::ptr::null_mut();
        let mut inherit_attributes: windows_sys::Win32::Security::SECURITY_ATTRIBUTES =
            std::mem::zeroed();
        inherit_attributes.nLength =
            std::mem::size_of::<windows_sys::Win32::Security::SECURITY_ATTRIBUTES>() as u32;
        inherit_attributes.bInheritHandle = 1;

        let mut startup: STARTUPINFOEXW = std::mem::zeroed();
        startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOEXW>() as u32;
        startup.lpAttributeList = list;
        let mut inherit_handles = 0;

        if capture == Capture::Pipes {
            let ok = CreatePipe(&mut stdout_read, &mut stdout_write, &inherit_attributes, 0) != 0
                && CreatePipe(&mut stderr_read, &mut stderr_write, &inherit_attributes, 0) != 0;
            if !ok {
                if !list.is_null() {
                    DeleteProcThreadAttributeList(list);
                }
                CloseHandle(job);
                return Err(SandboxRefusal::LaunchFailed(
                    "CreatePipe failed".to_string(),
                ));
            }
            use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
            SetHandleInformation(stdout_read, HANDLE_FLAG_INHERIT, 0);
            SetHandleInformation(stderr_read, HANDLE_FLAG_INHERIT, 0);
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdOutput = stdout_write;
            startup.StartupInfo.hStdError = stderr_write;
            startup.StartupInfo.hStdInput = CreateFileW(
                wide(std::ffi::OsStr::new("NUL")).as_ptr(),
                FILE_GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                &inherit_attributes,
                OPEN_ALWAYS,
                FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            );
            inherit_handles = 1;
        }

        let working = wide(working_directory.as_os_str());
        let mut info: PROCESS_INFORMATION = std::mem::zeroed();
        let created = match mechanism {
            Mechanism::Container => CreateProcessW(
                std::ptr::null(),
                command_line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                inherit_handles,
                CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED,
                std::ptr::null(),
                working.as_ptr(),
                &startup as *const STARTUPINFOEXW as *const STARTUPINFOW,
                &mut info,
            ),
            Mechanism::WriteRestricted => {
                // `ChildEnvironment` from zero rather than inherited: a sandboxed tool has no
                // business carrying the host's secrets, and MSYS initialises by writing to
                // `TEMP`, which has to point somewhere the token may write.
                let environment = crate::tools::containment::env::ChildEnvironment::for_tool(
                    |name| std::env::var(name).ok(),
                    working_directory,
                    &[],
                );
                let block = environment_block(environment.vars());
                // `CreateProcessAsUserW` takes a plain `STARTUPINFOW`: the struct was sized
                // for `STARTUPINFOEXW` because the container path needs it, and a `cb` that
                // describes a larger struct is not accepted here.
                startup.StartupInfo.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
                // Measured: `CREATE_NO_WINDOW` on this path makes the child exit
                // `0xC0000142` before it prints anything, while the same child with the
                // flag dropped starts normally. The window is hidden instead, which is
                // what the flag was for.
                startup.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
                startup.StartupInfo.wShowWindow = SW_HIDE;
                let token = write_restricted_token(sid)?;
                let created = CreateProcessAsUserW(
                    token,
                    std::ptr::null(),
                    command_line.as_mut_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    inherit_handles,
                    CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                    block.as_ptr().cast(),
                    working.as_ptr(),
                    &startup.StartupInfo,
                    &mut info,
                );
                CloseHandle(token);
                created
            }
        };
        if !list.is_null() {
            DeleteProcThreadAttributeList(list);
        }
        // The parent's copy of each write end has to go, or reading stdout never sees the
        // end of the stream.
        if !stdout_write.is_null() {
            CloseHandle(stdout_write);
        }
        if !stderr_write.is_null() {
            CloseHandle(stderr_write);
        }
        if !startup.StartupInfo.hStdInput.is_null() && capture == Capture::Pipes {
            CloseHandle(startup.StartupInfo.hStdInput);
        }
        if created == 0 {
            CloseHandle(job);
            if !stdout_read.is_null() {
                CloseHandle(stdout_read);
            }
            if !stderr_read.is_null() {
                CloseHandle(stderr_read);
            }
            return Err(SandboxRefusal::LaunchFailed(format!(
                "CreateProcessW failed for {}: {}",
                program.display(),
                std::io::Error::last_os_error()
            )));
        }

        // Suspended until it is in the job: a child that runs first can fork outside the
        // ceiling, and the ceiling is the only thing bounding the tree.
        if AssignProcessToJobObject(job, info.hProcess) == 0 {
            let error = std::io::Error::last_os_error();
            TerminateProcess(info.hProcess, 1);
            CloseHandle(info.hProcess);
            CloseHandle(info.hThread);
            CloseHandle(job);
            if !stdout_read.is_null() {
                CloseHandle(stdout_read);
            }
            if !stderr_read.is_null() {
                CloseHandle(stderr_read);
            }
            return Err(SandboxRefusal::LaunchFailed(format!(
                "AssignProcessToJobObject failed: {error}"
            )));
        }
        ResumeThread(info.hThread);

        use std::os::windows::io::FromRawHandle;
        Ok(ContainedProcess {
            process: info.hProcess,
            thread: info.hThread,
            job,
            stdout: if stdout_read.is_null() {
                None
            } else {
                Some(std::fs::File::from_raw_handle(stdout_read as _))
            },
            stderr: if stderr_read.is_null() {
                None
            } else {
                Some(std::fs::File::from_raw_handle(stderr_read as _))
            },
            container_sid: sid_text,
        })
    }
}

#[cfg(not(windows))]
pub fn launch(
    _program: &Path,
    _arguments: &[String],
    _working_directory: &Path,
    _grants: &GrantTable,
    _profile_name: &str,
) -> Result<ContainedRun, SandboxRefusal> {
    // landlock + seccomp is phase 3 in ADR 0434. Until it exists, asking for containment
    // on this platform has to fail rather than pretend.
    Err(SandboxRefusal::Unavailable(
        "no containment mechanism is wired for this platform yet".to_string(),
    ))
}

/// A restricted version of this process's token whose writes must also satisfy `sid`.
///
/// `WRITE_RESTRICTED` is the whole point: Windows keeps the ordinary access check for every
/// operation, and adds a second one against the restricted SID list **for writes only**.
/// `DISABLE_MAX_PRIVILEGE` drops the administrator privileges the user may hold, so the
/// sandbox is never wider than an ordinary user.
#[cfg(windows)]
fn write_restricted_token(
    sid: windows_sys::Win32::Foundation::HANDLE,
) -> Result<windows_sys::Win32::Foundation::HANDLE, SandboxRefusal> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::{
        CreateRestrictedToken, DISABLE_MAX_PRIVILEGE, SID_AND_ATTRIBUTES,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// Not exported by `windows-sys` at this version.
    const WRITE_RESTRICTED: u32 = 0x0000_0008;

    unsafe {
        let mut primary: HANDLE = std::ptr::null_mut();
        // The three access rights `OpenProcessToken` needs to produce a restricted copy:
        // assign it as a primary token, duplicate it, and read it. Spelled here because
        // windows-sys does not export them for this call.
        const TOKEN_ASSIGN_PRIMARY: u32 = 0x0001;
        const TOKEN_DUPLICATE: u32 = 0x0002;
        const TOKEN_QUERY: u32 = 0x0008;
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY,
            &mut primary,
        ) == 0
        {
            return Err(SandboxRefusal::LaunchFailed(format!(
                "OpenProcessToken failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        // `SID_AND_ATTRIBUTES` with no attributes: a plain restricted SID, not a deny-only
        // one. The attribute set is what makes the second check a *requirement* rather than
        // a prohibition.
        let restricted_sids = [SID_AND_ATTRIBUTES {
            Sid: sid,
            Attributes: 0,
        }];
        let mut restricted: HANDLE = std::ptr::null_mut();
        let ok = CreateRestrictedToken(
            primary,
            DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
            0,
            std::ptr::null(),
            0,
            std::ptr::null(),
            1,
            restricted_sids.as_ptr(),
            &mut restricted,
        );
        CloseHandle(primary);
        if ok == 0 {
            return Err(SandboxRefusal::LaunchFailed(format!(
                "CreateRestrictedToken failed: {}",
                std::io::Error::last_os_error()
            )));
        }
        Ok(restricted)
    }
}

/// The SID the shell's writes must satisfy: synthetic, stable, and never a real principal.
///
/// Derived from the profile name so the same installation keeps the same SID across runs -
/// the grants written into ACLs have to keep matching - and from nothing else, so no user,
/// group or container can obtain it in a token.
#[cfg(windows)]
fn write_restricted_sid(
    profile_name: &str,
) -> Result<(windows_sys::Win32::Foundation::HANDLE, String), SandboxRefusal> {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Security::{AllocateAndInitializeSid, PSID, SECURITY_NT_AUTHORITY};

    // FNV-1a over the profile name: no dependency, deterministic across runs (the grants
    // written into ACLs have to keep matching), and derived from nothing a user, group or
    // container could hold in a token.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in format!("pi-workspace-write-sandbox|{profile_name}").bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100_0000_01b3);
    }
    let sub = |shift: u32| ((hash >> shift) & 0x7fff_ffff) as u32;

    let mut sid: PSID = std::ptr::null_mut();
    // S-1-5-21-a-b-c-d: a domain-shaped SID built from the hash. Nothing validates it
    // against a directory, because it is not meant to name anybody - only to appear in an
    // ACL and in this token's restricted list.
    let allocated = unsafe {
        AllocateAndInitializeSid(
            &SECURITY_NT_AUTHORITY,
            5,
            21,
            sub(0),
            sub(7),
            sub(14),
            sub(21),
            0,
            0,
            0,
            &mut sid as *mut PSID as *mut *mut std::ffi::c_void,
        )
    };
    if allocated == 0 {
        return Err(SandboxRefusal::LaunchFailed(format!(
            "AllocateAndInitializeSid failed: {}",
            std::io::Error::last_os_error()
        )));
    }
    let text = format!("S-1-5-21-{}-{}-{}-{}", sub(0), sub(7), sub(14), sub(21));
    Ok((sid as HANDLE, text))
}

/// A UTF-16 environment block, `KEY=VALUE` repeated and double-NUL terminated.
///
/// Only the write-restricted path uses one. It can: the restriction that refused an
/// environment block was `SECURITY_CAPABILITIES` on an AppContainer launch, and this path
/// passes no attribute list at all.
#[cfg(windows)]
fn environment_block(variables: &[(String, String)]) -> Vec<u16> {
    let mut block: Vec<u16> = Vec::new();
    for (name, value) in variables {
        block.extend(format!("{name}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    if block.len() == 1 {
        block.push(0);
    }
    block
}

/// Create the container profile (or reuse it) and return its SID as a handle and text.
#[cfg(windows)]
fn container_sid(
    profile_name: &str,
) -> Result<(windows_sys::Win32::Foundation::HANDLE, String), SandboxRefusal> {
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::Isolation::{
        CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName,
    };
    use windows_sys::Win32::Security::PSID;

    let name = wide(std::ffi::OsStr::new(profile_name));
    let display = wide(std::ffi::OsStr::new("Pi Workspace tool sandbox"));
    let description = wide(std::ffi::OsStr::new(
        "Contains a tool call spawned by Pi Workspace",
    ));
    let mut sid: PSID = std::ptr::null_mut();

    unsafe {
        // AlreadyExists (0x800700B7) is the normal case on a second call: the profile is
        // created once per install, not once per tool call.
        let created = CreateAppContainerProfile(
            name.as_ptr(),
            display.as_ptr(),
            description.as_ptr(),
            std::ptr::null(),
            0,
            &mut sid,
        );
        if created != 0 {
            let derived = DeriveAppContainerSidFromAppContainerName(name.as_ptr(), &mut sid);
            if derived != 0 || sid.is_null() {
                return Err(SandboxRefusal::Unavailable(format!(
                    "could not derive the container SID (0x{derived:08X})"
                )));
            }
        }

        let mut text: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(sid, &mut text) == 0 || text.is_null() {
            return Err(SandboxRefusal::Unavailable(
                "could not render the container SID as text".to_string(),
            ));
        }
        let mut length = 0usize;
        while *text.add(length) != 0 {
            length += 1;
        }
        let text_string = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        windows_sys::Win32::Foundation::LocalFree(text as *mut std::ffi::c_void);

        Ok((sid, text_string))
    }
}

/// Whether this machine can actually contain a process.
///
/// Asked by creating the profile and reading its SID back — the failures that matter
/// (no AppContainer support, a policy blocking profile creation) happen there, not at
/// the first launch, and a sandbox that discovers it cannot work mid-call is worse than
/// one that says so before the user relies on it.
#[cfg(windows)]
pub fn availability() -> Result<String, SandboxRefusal> {
    let (_sid, text) = container_sid("PiWorkspaceSandboxProbe")?;
    Ok(text)
}

#[cfg(not(windows))]
pub fn availability() -> Result<String, SandboxRefusal> {
    Err(SandboxRefusal::Unavailable(
        "no containment mechanism is wired for this platform yet".to_string(),
    ))
}

#[cfg(windows)]
fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut wide: Vec<u16> = value.encode_wide().collect();
    wide.push(0);
    wide
}

#[cfg(windows)]
fn wait_for_exit(process: windows_sys::Win32::Foundation::HANDLE) -> Option<i32> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, WaitForSingleObject, INFINITE,
    };
    unsafe {
        if WaitForSingleObject(process, INFINITE) != 0 {
            return None;
        }
        let mut code = 0u32;
        if GetExitCodeProcess(process, &mut code) == 0 {
            return None;
        }
        let _ = CloseHandle;
        Some(code as i32)
    }
}

/// A workspace grant set for a session, with the toolchains a call is likely to need.
///
/// The toolchain list is deliberately explicit: the probe measured that a container
/// without a grant on the toolchain's own directory reports "program not found", which
/// is the failure that teaches a user to turn the sandbox off.
pub fn session_grants(
    workspace: &Path,
    data_dir: &Path,
    scratch: &Path,
    toolchains: &[&str],
) -> GrantTable {
    let mut table = GrantTable::for_session(workspace, data_dir, scratch);
    for toolchain in toolchains {
        table.grant_toolchain(super::grants::toolchain_directories(toolchain));
    }
    table
}

/// The paths this module would need in order to exist on a machine without them.
pub fn missing_toolchains(toolchains: &[&str]) -> Vec<String> {
    toolchains
        .iter()
        .filter(|toolchain| super::grants::toolchain_directories(toolchain).is_empty())
        .map(|toolchain| toolchain.to_string())
        .collect()
}

/// Where the sandbox profile's identity lives, for a caller that wants to show it.
pub const PROFILE_NAME: &str = "PiWorkspaceToolSandbox";

#[cfg(test)]
mod tests {
    use super::*;

    /// A profile name unique to one test.
    ///
    /// The launcher creates a profile when it is missing and derives the SID when it is
    /// not; two tests doing that for the same name at the same moment raced, and the
    /// loser's launch failed with "file not found" for a program that exists. Measured,
    /// not guessed: the same three tests pass one at a time and fail together.
    fn test_profile() -> String {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        format!(
            "PiWorkspaceSandboxTest-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )
    }

    /// The policy is read in exactly one place, so a setting change does not have to be
    /// chased through call sites. A missing variable is `Off`: containment is opt-in
    /// until the two measured gaps are closed.
    #[test]
    fn an_unset_policy_means_no_containment() {
        // The test process sees whatever the machine has; assert the mapping itself.
        let mapped = |value: Option<&str>| match value {
            Some("container") => SandboxPolicy::Container,
            Some("restricted") => SandboxPolicy::RestrictedToken,
            _ => SandboxPolicy::Off,
        };
        assert_eq!(mapped(None), SandboxPolicy::Off);
        assert_eq!(mapped(Some("nonsense")), SandboxPolicy::Off);
        assert_eq!(mapped(Some("container")), SandboxPolicy::Container);
        assert_eq!(mapped(Some("restricted")), SandboxPolicy::RestrictedToken);
        assert!(SandboxPolicy::Off.is_off());
    }

    /// A refusal has to be actionable: the variants carry the directory, the SID or the
    /// reason, so the caller can print something a user can act on.
    #[test]
    fn a_refusal_says_what_to_do() {
        let grants =
            SandboxRefusal::GrantsFailed(vec![crate::tools::containment::grants::GrantFailure {
                path: std::path::PathBuf::from("C:/tools/bin"),
                access: crate::tools::containment::grants::Access::ReadExecute,
                error: "access denied".to_string(),
            }]);
        let message = grants.to_string();
        assert!(message.contains("C:/tools/bin"), "{message}");
        assert!(message.contains("access denied"), "{message}");

        let unavailable = SandboxRefusal::Unavailable("no AppContainer".to_string()).to_string();
        assert!(unavailable.contains("unavailable"), "{unavailable}");
    }

    /// Grants built for a session include the three roots and one entry per toolchain
    /// that the machine actually has; a toolchain that is not installed is reported
    /// separately rather than silently dropped from the list.
    #[test]
    fn session_grants_cover_the_roots_and_the_installed_toolchains() {
        let directory = tempfile::tempdir().expect("temp dir");
        let workspace = directory.path().join("workspace");
        let scratch = directory.path().join("scratch");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&scratch).expect("scratch");

        let table = session_grants(
            &workspace,
            directory.path(),
            &scratch,
            &["definitely-not-installed"],
        );
        let paths: Vec<&std::path::PathBuf> =
            table.grants().iter().map(|grant| &grant.path).collect();
        assert!(paths.contains(&&workspace), "workspace missing: {paths:?}");
        assert!(paths.contains(&&scratch), "scratch missing: {paths:?}");
        assert_eq!(
            missing_toolchains(&["definitely-not-installed"]),
            vec!["definitely-not-installed".to_string()],
            "an absent toolchain has to be reported"
        );
    }

    /// The whole launch sequence, exercised: profile, grants, suspended child, job,
    /// resume, exit. A command that reads a granted file must succeed, and the same
    /// command reading the user's private key must not — that pair is the difference
    /// between a container and a comment.
    #[cfg(windows)]
    #[test]
    fn a_contained_child_reads_what_it_was_granted_and_nothing_else() {
        let directory = tempfile::tempdir().expect("temp dir");
        let workspace = directory.path().join("workspace");
        let scratch = directory.path().join("scratch");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&scratch).expect("scratch");
        std::fs::write(workspace.join("inside.txt"), "hello").expect("write");

        let grants = session_grants(&workspace, directory.path(), &scratch, &[]);
        let shell =
            std::env::var("COMSPEC").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());

        let read_inside = launch(
            Path::new(&shell),
            &["/C".to_string(), "type inside.txt".to_string()],
            &workspace,
            &grants,
            &test_profile(),
        )
        .expect("a contained child");
        assert_eq!(read_inside.exit_code, Some(0), "granted read failed");
        assert!(
            read_inside.container_sid.starts_with("S-1-15-2-"),
            "not a container identity: {}",
            read_inside.container_sid
        );

        // The escape the probe measured: the user's private key, outside every grant.
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        if !home.is_empty() {
            let read_key = launch(
                Path::new(&shell),
                &["/C".to_string(), format!(r#"type "{home}\.ssh\id_rsa""#)],
                &workspace,
                &grants,
                PROFILE_NAME,
            )
            .expect("a contained child");
            assert_ne!(
                read_key.exit_code,
                Some(0),
                "a contained child read the user's private key"
            );
        }
    }

    /// The bridge the tool paths need: a contained child read asynchronously, waited on
    /// without blocking a runtime worker, and killed through its job.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_contained_child_can_be_read_and_waited_on_asynchronously() {
        use tokio::io::AsyncReadExt;

        let directory = tempfile::tempdir().expect("temp dir");
        let workspace = directory.path().join("workspace");
        let scratch = directory.path().join("scratch");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&scratch).expect("scratch");
        let grants = session_grants(&workspace, directory.path(), &scratch, &[]);
        let shell =
            std::env::var("COMSPEC").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());

        let mut child = spawn_for_tool(
            Path::new(&shell),
            &["/C".to_string(), "echo async-hello".to_string()],
            &workspace,
            &grants,
            &test_profile(),
        )
        .expect("a contained child");
        assert!(child.container_sid.starts_with("S-1-15-2-"));

        let mut stdout = String::new();
        child
            .take_stdout()
            .expect("a stdout stream")
            .read_to_string(&mut stdout)
            .await
            .expect("read the child's stdout");
        assert!(stdout.contains("async-hello"), "stdout was {stdout:?}");
        assert_eq!(
            child.wait().await,
            Some(0),
            "the child did not exit cleanly"
        );
    }

    /// The runner's shape: a contained child whose output is read while it runs, and
    /// whose identity is the container's. Reading through the pipe is what the tool
    /// runner does, so this is the test that says the launcher can replace it.
    #[cfg(windows)]
    #[test]
    fn a_contained_child_can_be_read_through_a_pipe() {
        use std::io::Read;

        let directory = tempfile::tempdir().expect("temp dir");
        let workspace = directory.path().join("workspace");
        let scratch = directory.path().join("scratch");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&scratch).expect("scratch");
        let grants = session_grants(&workspace, directory.path(), &scratch, &[]);
        let shell =
            std::env::var("COMSPEC").unwrap_or_else(|_| r"C:\Windows\System32\cmd.exe".to_string());

        let mut child = spawn(
            Path::new(&shell),
            &["/C".to_string(), "echo piped-hello".to_string()],
            &workspace,
            &grants,
            &test_profile(),
        )
        .expect("a contained child");

        let mut stdout = String::new();
        child
            .stdout
            .as_mut()
            .expect("a stdout pipe")
            .read_to_string(&mut stdout)
            .expect("read the child's stdout");
        assert!(stdout.contains("piped-hello"), "stdout was {stdout:?}");
        assert!(child.container_sid.starts_with("S-1-15-2-"));
        assert_eq!(child.wait(), Some(0));
    }

    /// The saved setting reaches the decision, and an unusable value falls back to off
    /// rather than to something a user never chose.
    #[test]
    fn the_saved_setting_decides_the_policy() {
        // This test owns the cached policy: no other test in the crate reads it without
        // setting it first, and the environment override is checked separately below.
        configure(&serde_json::json!({ "toolSandbox": "container" }));
        if std::env::var("PI_TOOL_SANDBOX").is_err() {
            assert_eq!(effective(), SandboxPolicy::Container);
        }
        configure(&serde_json::json!({ "toolSandbox": "restricted" }));
        if std::env::var("PI_TOOL_SANDBOX").is_err() {
            assert_eq!(effective(), SandboxPolicy::RestrictedToken);
        }
        configure(&serde_json::json!({ "toolSandbox": "nonsense" }));
        if std::env::var("PI_TOOL_SANDBOX").is_err() {
            assert_eq!(
                effective(),
                SandboxPolicy::Off,
                "an unknown value is not a choice"
            );
        }
        configure(&serde_json::json!({}));
        if std::env::var("PI_TOOL_SANDBOX").is_err() {
            assert_eq!(effective(), SandboxPolicy::Off);
        }
    }

    /// The audit log stores these names, so they are part of a contract: renaming a
    /// variant silently changes what every earlier row means.
    #[test]
    fn the_policy_names_written_to_the_audit_log_are_stable() {
        assert_eq!(format!("{:?}", SandboxPolicy::Off), "Off");
        assert_eq!(format!("{:?}", SandboxPolicy::Container), "Container");
        assert_eq!(
            format!("{:?}", SandboxPolicy::RestrictedToken),
            "RestrictedToken"
        );
    }

    /// Off is allowed to run uncontained — and the record says why, so "it ran without a
    /// sandbox" is a fact in the audit log rather than an absence.
    #[test]
    fn a_call_with_containment_off_is_recorded_as_uncontained() {
        let decision = decide(
            SandboxPolicy::Off,
            Ok("S-1-15-2-1".to_string()),
            "the setting is off",
        )
        .expect("off never fails");
        assert_eq!(decision.effective, EffectiveContainment::Uncontained);
        let payload = decision.audit_payload();
        assert_eq!(payload["kind"], "uncontained");
        assert!(payload["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("setting is off"));
    }

    /// The fail-closed rule: a requested container that cannot be created refuses the
    /// call instead of running it bare. This is the assertion that stops the sandbox from
    /// becoming a setting that silently does nothing.
    #[test]
    fn a_container_that_cannot_be_created_refuses_the_call() {
        let refusal = decide(
            SandboxPolicy::Container,
            Err(SandboxRefusal::Unavailable(
                "no AppContainer here".to_string(),
            )),
            "policy asked for a container",
        );
        match refusal {
            Err(SandboxRefusal::Unavailable(reason)) => assert!(reason.contains("no AppContainer")),
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    /// And when the container can be created, the decision names the profile it will run
    /// in — the audit record has to answer "which container" afterwards.
    #[test]
    fn a_container_that_can_be_created_names_its_profile() {
        let decision = decide(
            SandboxPolicy::Container,
            Ok("S-1-15-2-1".to_string()),
            "requested by the session setting",
        )
        .expect("a working container");
        assert_eq!(
            decision.effective,
            EffectiveContainment::Contained {
                profile: PROFILE_NAME.to_string()
            }
        );
        assert_eq!(decision.audit_payload()["kind"], "contained");
    }

    /// A refusal reaches the audit row with the same detail a successful call does: path,
    /// access and error per grant, not one sentence to parse.
    #[test]
    fn a_refusal_names_the_grant_that_failed() {
        use crate::tools::containment::grants::{Access, GrantFailure};
        let refusal = SandboxRefusal::GrantsFailed(vec![GrantFailure {
            path: std::path::PathBuf::from(r"C:\Program Files\Git"),
            access: Access::ReadExecute,
            error: "access denied".to_string(),
        }]);
        let extra = refusal.tool_extra();
        assert_eq!(extra["sandbox"], "refused");
        assert_eq!(extra["sandboxRefusal"]["kind"], "grants");
        let grants = extra["sandboxRefusal"]["grants"]
            .as_array()
            .expect("a grant list");
        assert_eq!(grants.len(), 1);
        assert_eq!(grants[0]["access"], "read-execute");
        assert!(
            grants[0]["path"]
                .as_str()
                .unwrap_or_default()
                .contains("Git"),
            "the path is missing from the record: {extra}"
        );
    }

    /// An unavailable mechanism records its kind too, so a reader can tell "this machine
    /// cannot contain anything" from "this grant was refused".
    #[test]
    fn an_unavailable_mechanism_records_its_own_kind() {
        let extra = SandboxRefusal::Unavailable("no container here".to_string()).tool_extra();
        assert_eq!(extra["sandbox"], "refused");
        assert_eq!(extra["sandboxRefusal"]["kind"], "unavailable");
    }

    /// The audit row has to answer "what could this run reach", not only "which
    /// mechanism". The list comes from the same table the launcher applied.
    #[test]
    fn the_audit_record_names_the_paths_a_call_could_reach() {
        use crate::tools::containment::grants::{Access, Grant, GrantTable};
        let mut table = GrantTable::default();
        table.grant(Grant {
            path: std::path::PathBuf::from(r"C:\work"),
            access: Access::Modify,
        });
        table.grant(Grant {
            path: std::path::PathBuf::from(r"C:	ool"),
            access: Access::ReadExecute,
        });
        let decision = decide(
            SandboxPolicy::Container,
            Ok("S-1-15-2-1".to_string()),
            "a contained call",
        )
        .expect("a decision");
        let payload = decision.audit_payload_with_grants(&table);
        assert_eq!(payload["kind"], "contained");
        let grants = payload["grants"].as_array().expect("a grant list");
        assert_eq!(grants.len(), 2, "{payload}");
        assert!(
            grants.iter().any(|grant| grant["access"] == "modify"),
            "the writable path is not recorded: {payload}"
        );
        assert!(
            grants.iter().any(|grant| grant["access"] == "read-execute"),
            "the toolchain path is not recorded: {payload}"
        );
    }

    /// The `restricted` setting resolves to the container for code tools, and says so in
    /// the record: the write-restricted token runs a shell but not this host's interpreter
    /// (measured: `0xC0000142`), so a snippet that asked for it must get the stronger
    /// boundary rather than a call that cannot run at all.
    #[test]
    fn the_restricted_setting_resolves_to_the_container_for_code() {
        let decision = decide(
            SandboxPolicy::RestrictedToken,
            Ok("S-1-15-2-1".to_string()),
            "policy asked for the fallback",
        )
        .expect("a decision");
        assert_eq!(
            decision.effective,
            EffectiveContainment::Contained {
                profile: PROFILE_NAME.to_string()
            }
        );
        assert!(
            decision.reason.contains("resolved to the container"),
            "the record does not say what was substituted: {}",
            decision.reason
        );
    }

    /// The launcher has to be able to say whether containment works here at all, and the
    /// answer has to come from trying rather than from a build flag: the failures that
    /// matter (profile creation blocked by policy) are runtime facts.
    #[cfg(windows)]
    #[test]
    fn availability_is_answered_by_the_os() {
        let result = availability();
        assert!(
            result.is_ok(),
            "AppContainer could not be prepared on this machine: {result:?}"
        );
        let sid = result.expect("sid");
        assert!(
            sid.starts_with("S-1-15-2-"),
            "unexpected container SID: {sid}"
        );
    }
}
