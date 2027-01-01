//! Live progress of a clone or pull.
//!
//! The first clone of the customer repository takes minutes on the internal
//! network, so a spinner is not enough feedback. Git already prints progress on
//! stderr (`Receiving objects: 42% (518/1234)`); this module reads that stream,
//! keeps the last fragment in shared state, and lets the settings page poll it
//! while the sync request is still in flight.

use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

#[derive(Debug, Clone, Default)]
pub struct RepoProgress {
    pub active: bool,
    pub phase: String,
    pub percent: Option<u8>,
    pub detail: String,
    pub error: Option<String>,
}

pub type SharedRepoProgress = Arc<Mutex<RepoProgress>>;

pub fn new_shared() -> SharedRepoProgress {
    Arc::new(Mutex::new(RepoProgress::default()))
}

fn with<R>(progress: &SharedRepoProgress, update: impl FnOnce(&mut RepoProgress) -> R) -> R {
    let mut guard = progress
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    update(&mut guard)
}

pub fn begin(progress: &SharedRepoProgress, phase: &str) {
    with(progress, |state| {
        state.active = true;
        state.phase = phase.to_string();
        state.percent = None;
        state.detail = String::new();
        state.error = None;
    });
}

pub fn apply(progress: &SharedRepoProgress, phase: String, percent: u8, detail: String) {
    with(progress, |state| {
        state.active = true;
        state.phase = phase;
        state.percent = Some(percent);
        state.detail = detail;
    });
}

pub fn finish(progress: &SharedRepoProgress) {
    with(progress, |state| {
        state.active = false;
        state.percent = Some(100);
        // The transfer is over, so the last phase and detail describe a step
        // that is no longer running. Leaving them behind makes a finished
        // snapshot read as if git were still mid-transfer.
        state.phase.clear();
        state.detail.clear();
    });
}

pub fn fail(progress: &SharedRepoProgress, message: &str) {
    with(progress, |state| {
        state.active = false;
        state.error = Some(message.to_string());
    });
}

pub fn snapshot(progress: &SharedRepoProgress) -> Value {
    with(progress, |state| {
        json!({
            "active": state.active,
            "phase": state.phase,
            "percent": state.percent,
            "detail": state.detail,
            "error": state.error,
        })
    })
}

/// Read one git progress fragment such as
/// `Receiving objects:  42% (518/1234), 3.2 MiB | 1.1 MiB/s`, or the
/// `remote:`-prefixed counting phase. Anything without a percentage — the
/// `Cloning into ...` banner, a done line — is not a progress update.
pub fn parse_fragment(fragment: &str) -> Option<(String, u8, String)> {
    let trimmed = fragment.trim();
    if trimmed.is_empty() || !trimmed.contains('%') {
        return None;
    }
    let body = trimmed
        .strip_prefix("remote:")
        .map(str::trim)
        .unwrap_or(trimmed);
    let (phase, rest) = body.split_once(':')?;
    let percent_at = rest.find('%')?;
    let digits = rest[..percent_at]
        .rsplit(|character: char| !character.is_ascii_digit())
        .next()?;
    let percent: u8 = digits.parse().ok()?;
    if percent > 100 {
        return None;
    }
    Some((
        phase.trim().to_string(),
        percent,
        trimmed.chars().take(160).collect(),
    ))
}

/// Run a prepared git command, turning its stderr progress into shared state
/// while it works. The command must not set its own stdio: this function needs
/// the pipes. Callers pass an already configured [`Command`] so the environment
/// (`GIT_TERMINAL_PROMPT`, `core.quotepath`) stays in one place.
pub fn run_streaming(
    progress: &SharedRepoProgress,
    mut command: Command,
) -> std::io::Result<Output> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn()?;

    let mut stdout_pipe = child.stdout.take();
    let stdout_reader = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        if let Some(pipe) = stdout_pipe.as_mut() {
            let _ = pipe.read_to_end(&mut buffer);
        }
        buffer
    });

    let mut stderr_bytes = Vec::new();
    let mut pending = String::new();
    if let Some(mut pipe) = child.stderr.take() {
        let mut chunk = [0u8; 4096];
        loop {
            let count = pipe.read(&mut chunk)?;
            if count == 0 {
                break;
            }
            stderr_bytes.extend_from_slice(&chunk[..count]);
            pending.push_str(&String::from_utf8_lossy(&chunk[..count]));
            let mut last = None;
            for fragment in pending.split(['\r', '\n']) {
                if let Some(parsed) = parse_fragment(fragment) {
                    last = Some(parsed);
                }
            }
            if let Some((phase, percent, detail)) = last {
                apply(progress, phase, percent, detail);
            }
            // Git emits carriage-returned lines; keep only the tail so a long
            // clone cannot grow this buffer without bound.
            if pending.len() > 8192 {
                pending = pending.split_off(pending.len() - 2048);
            }
        }
    }

    let status = child.wait()?;
    let stdout = stdout_reader.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr: stderr_bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_are_reported_as_percentages() {
        let (phase, percent, _) =
            parse_fragment("remote: Counting objects:   7% (86/1234)").unwrap();
        assert_eq!(phase, "Counting objects");
        assert_eq!(percent, 7);

        let (phase, percent, _) =
            parse_fragment("Receiving objects:  42% (518/1234), 3.2 MiB | 1.1 MiB/s").unwrap();
        assert_eq!(phase, "Receiving objects");
        assert_eq!(percent, 42);

        let (phase, percent, _) = parse_fragment("Updating files: 100% (180/180), done.").unwrap();
        assert_eq!(phase, "Updating files");
        assert_eq!(percent, 100);
    }

    #[test]
    fn banners_and_errors_are_not_progress() {
        assert!(parse_fragment("Cloning into 'ComTestTool'...").is_none());
        assert!(parse_fragment("").is_none());
        assert!(parse_fragment("error: failed to push some refs").is_none());
        assert!(parse_fragment("Receiving objects: 140% (oops)").is_none());
    }

    #[test]
    fn state_round_trips_through_the_snapshot() {
        let progress = new_shared();
        begin(&progress, "准备中");
        apply(
            &progress,
            "Receiving objects".to_string(),
            42,
            "42% dummy".to_string(),
        );
        let view = snapshot(&progress);
        assert_eq!(view["active"], true);
        assert_eq!(view["percent"], 42);
        assert_eq!(view["phase"], "Receiving objects");

        finish(&progress);
        let done = snapshot(&progress);
        assert_eq!(done["active"], false);
        assert_eq!(done["percent"], 100);
        assert_eq!(done["phase"], "");
        assert_eq!(done["detail"], "");

        fail(&progress, "克隆失败");
        let failed = snapshot(&progress);
        assert_eq!(failed["error"], "克隆失败");
    }
}
