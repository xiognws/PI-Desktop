//! How a tool process is contained.
//!
//! Every process this product starts for a tool call has to be reachable by
//! termination as a *tree*, not just as the one process we spawned: a shell that
//! started `pytest`, a browser with three renderer children, a formatter that
//! spawned a worker. That much existed before this module, copied into each tool
//! that needed it; this is the one place it lives so the capability layer (ADR
//! 0434) can grow here instead of in five call sites.
//!
//! What this is *not*: a sandbox. A process group and a job object decide who dies
//! with whom. They do not decide what the process may read, write, connect to, or
//! how many children it may start. Those are the grants and the limits, and they
//! are added here in the next stage so there is exactly one place to look.

pub mod env;
pub mod grants;
pub mod sandbox;

// The seam's surface for the next slice: the launcher builds a table and applies it.
// Until then nothing inside the crate names these, so the warning would be noise.
#[allow(unused_imports)]
pub use env::{is_secret_name, ChildEnvironment};
#[allow(unused_imports)]
pub use grants::{toolchain_directories, Access, Grant, GrantFailure, GrantTable};
#[allow(unused_imports)]
pub use sandbox::{
    decide, ContainedChild, ContainedExit, ContainedProcess, ContainedRun, ContainmentDecision,
    EffectiveContainment, SandboxPolicy, SandboxRefusal,
};

use std::process::Command;

#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Put a tool process in its own containment scope.
///
/// Call sites that drive a `tokio::process::Command` pass `command.as_std_mut()`:
/// the builder is the same one, and one seam that takes `std` keeps the two async
/// and sync callers from growing their own copies again.
///
/// On Unix that is a new process group, so a signal can reach the tree. On Windows
/// it is a job object, and the breakaway flag is only requested when the job this
/// process is in grants it — a host running under someone else's job would
/// otherwise fail the whole spawn with `ERROR_ACCESS_DENIED`.
pub fn contain(command: &mut Command) {
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(super::windows_tool_runner_creation_flags(
        super::windows_breakaway_allowed(),
    ));
    #[cfg(all(not(windows), not(unix)))]
    let _ = command;
}

#[cfg(any(windows, test))]
mod tests {
    use super::*;

    /// The hidden-runner flag has to survive the seam: without it every tool call
    /// flashes a console window on the user's desktop, and the breakaway flag is only
    /// legal when the enclosing job grants it.
    #[test]
    fn the_seam_hides_the_runner_and_asks_for_breakaway_only_when_granted() {
        let denied = super::super::windows_tool_runner_creation_flags(false);
        let granted = super::super::windows_tool_runner_creation_flags(true);
        assert_ne!(denied & super::super::WINDOWS_CREATE_NO_WINDOW, 0);
        assert_eq!(denied & super::super::WINDOWS_CREATE_BREAKAWAY_FROM_JOB, 0);
        assert_ne!(granted & super::super::WINDOWS_CREATE_BREAKAWAY_FROM_JOB, 0);
    }
}
