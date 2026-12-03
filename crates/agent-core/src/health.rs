//! Process health for the kernel.
//!
//! The agent kernel is a long-lived child of the desktop app: one process serving
//! session after session, with a transcript, a tool list and a provider stream in
//! memory for each open turn. Windows noticed that shape on this machine and filed
//! a `RADAR_PRE_LEAK_64` report naming `nubo-proto.exe`, which is a warning that a
//! working set is growing, not a diagnosis — and by the time a run dies there is
//! nothing left to look at.
//!
//! One line a minute fixes that: the resident set is written to the kernel log, so
//! a leak shows up as a slope while it is still harmless and a later investigation
//! has a number instead of a hunch.

use std::time::Duration;

/// The interval between two samples. A minute is fine-grained enough to see a
/// slope across a session and rare enough to be free.
pub const HEALTH_SAMPLE_INTERVAL: Duration = Duration::from_secs(60);

/// Resident set size of this process, in bytes.
#[cfg(windows)]
pub fn current_rss_bytes() -> Option<u64> {
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    // The struct is plain data; the API fills it in when it reports success.
    let mut counters: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, size) };
    (ok != 0).then(|| counters.WorkingSetSize as u64)
}

/// Resident set size of this process, in bytes (Linux/macOS: `/proc` is not
/// portable, so the sample simply reports nothing rather than a wrong number).
#[cfg(not(windows))]
pub fn current_rss_bytes() -> Option<u64> {
    None
}

/// Log one `process.health` line per interval for the life of the process.
///
/// Detached on purpose: the reporter must never keep the kernel alive and must
/// never fail a turn. A missing measurement is logged as absent, not as zero.
pub fn spawn_reporter() {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(HEALTH_SAMPLE_INTERVAL).await;
            match current_rss_bytes() {
                Some(bytes) => tracing::info!(
                    event = "process.health",
                    rss_mb = bytes / (1024 * 1024),
                    "kernel memory"
                ),
                None => tracing::info!(
                    event = "process.health",
                    rss_mb = tracing::field::Empty,
                    "kernel memory unavailable on this platform"
                ),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_interval_is_a_minute() {
        assert_eq!(HEALTH_SAMPLE_INTERVAL, Duration::from_secs(60));
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_process_can_read_its_own_working_set() {
        let rss = current_rss_bytes().expect("own working set must be readable");
        // A running test binary is always larger than a page and smaller than a
        // terabyte; the point is that the number is real, not a placeholder.
        assert!(rss > 1024 * 1024, "rss should exceed 1 MB, got {rss}");
        assert!(rss < 1024u64.pow(4), "rss should be below 1 TB, got {rss}");
    }
}
