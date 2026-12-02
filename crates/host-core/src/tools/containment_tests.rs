//! What the containment seam actually configured.
//!
//! These assert the two ways a seam silently does nothing: the flags are computed but
//! never applied, and the limits are set but not in force. Both look fine in review.

use super::*;

/// A job object that limits nothing is indistinguishable from no job at all, so the
/// limits are read back from the kernel rather than trusted from the call that set
/// them.
#[cfg(windows)]
#[tokio::test]
async fn a_shell_runner_job_carries_its_ceilings() {
    use windows_sys::Win32::System::JobObjects::{
        JobObjectExtendedLimitInformation, QueryInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_PROCESS_MEMORY,
    };

    let mut command = tokio::process::Command::new("cmd");
    command.args(["/C", "timeout", "/T", "5", "/NOBREAK"]);
    containment::contain(command.as_std_mut());
    let mut child = command.spawn().expect("spawn a runner");
    let ownership = ProcessOwnership::assign(&child).expect("assign the job");
    let job = ownership.job_handle().expect("a job handle");

    let mut readback: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    let queried = unsafe {
        QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&mut readback as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            std::ptr::null_mut(),
        )
    };
    assert_ne!(queried, 0, "the job could not be read back");

    let flags = readback.BasicLimitInformation.LimitFlags;
    assert_ne!(
        flags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        0,
        "tree is not tied to the runner's lifetime"
    );
    assert_ne!(
        flags & JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
        0,
        "no process ceiling"
    );
    assert_ne!(
        flags & JOB_OBJECT_LIMIT_PROCESS_MEMORY,
        0,
        "no memory ceiling"
    );
    assert_eq!(
        readback.BasicLimitInformation.ActiveProcessLimit, TOOL_RUNNER_MAX_PROCESSES,
        "the process ceiling is not the configured one"
    );
    assert_eq!(
        readback.ProcessMemoryLimit, TOOL_RUNNER_MAX_MEMORY_BYTES,
        "the memory ceiling is not the configured one"
    );

    // Killing through the job is what the flag is for: if this leaves a child behind,
    // every later assertion about containment is theatre.
    let _ = child.kill().await;
}

/// The floor that phase 1 measured: a limit that a tool and its helpers exceed turns
/// every toolchain into a quota failure, so the ceiling has to sit far above real work.
#[test]
fn the_process_ceiling_leaves_room_for_a_tool_and_its_helpers() {
    assert!(
        TOOL_RUNNER_MAX_PROCESSES >= 16,
        "a ceiling this low fails the toolchains it is meant to protect"
    );
    assert!(
        TOOL_RUNNER_MAX_MEMORY_BYTES >= 2 * 1024 * 1024 * 1024,
        "a build that needs 2 GiB must not be killed by the backstop"
    );
}
