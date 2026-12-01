//! User hooks: commands the user configures to run around a tool call (ADR 0431).
//!
//! The in-process hook chain in `agent-core::hooks` is the product's own policy.
//! This module is the other thing: a *user's* script, run around a call the agent
//! makes, so a team can enforce its own rules — "no writes outside `src/`", "run
//! the license checker before any shell command", "log every Bash call".
//!
//! Three properties make running someone's script safe enough to be useful:
//!
//! * **Trust is by hash, not by path or by name.** A hook runs only when the exact
//!   command text has been trusted. Editing the command invalidates the trust,
//!   because the hash changes — a hook that could be edited into something else and
//!   still run is a remote code execution feature wearing a config file's clothes.
//! * **A hook cannot silently do nothing.** An untrusted hook, a timeout, or a
//!   crash is reported: "the hook you configured did not run" is a fact the user
//!   needs, not noise to suppress.
//! * **Only two outcomes change behaviour**: exit code 2 blocks the call and its
//!   stderr becomes the reason the model reads; any other non-zero exit is a
//!   warning attached to the call and does not block. That is the convention Claude
//!   Code's hooks established, and matching it means a hook written for one works
//!   here.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// How long a hook may run before it is abandoned.
pub const HOOK_TIMEOUT: Duration = Duration::from_secs(10);

/// Longest reason text carried into a tool result.
const MAX_REASON_CHARS: usize = 2_000;

/// Events a hook can subscribe to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum HookEvent {
    /// Before a tool runs. Exit code 2 refuses the call.
    PreToolUse,
    /// After a tool ran, with its result. Cannot undo the call, only advise.
    PostToolUse,
}

impl HookEvent {
    pub fn id(&self) -> &'static str {
        match self {
            Self::PreToolUse => "PreToolUse",
            Self::PostToolUse => "PostToolUse",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "PreToolUse" => Some(Self::PreToolUse),
            "PostToolUse" => Some(Self::PostToolUse),
            _ => None,
        }
    }
}

/// One configured hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookConfig {
    /// Tool names this hook applies to; `*` matches every tool.
    #[serde(default)]
    pub matcher: String,
    /// The command, run through the platform shell.
    pub command: String,
    /// Per-hook timeout in milliseconds; clamped to [`HOOK_TIMEOUT`].
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

impl HookConfig {
    /// Whether this hook applies to `tool`.
    pub fn matches(&self, tool: &str) -> bool {
        let matcher = self.matcher.trim();
        matcher.is_empty() || matcher == "*" || matcher == tool
    }

    /// `matcher:command`, hashed for trust. The event is part of the hash: the
    /// same command under a different event is a different hook.
    pub fn identity(&self, event: HookEvent) -> String {
        format!("{}|{}|{}", event.id(), self.matcher.trim(), self.command)
    }
}

/// The parsed `hooks` setting.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HookSet {
    pub pre_tool_use: Vec<HookConfig>,
    pub post_tool_use: Vec<HookConfig>,
}

impl HookSet {
    pub fn for_event(&self, event: HookEvent) -> &[HookConfig] {
        match event {
            HookEvent::PreToolUse => &self.pre_tool_use,
            HookEvent::PostToolUse => &self.post_tool_use,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.pre_tool_use.is_empty() && self.post_tool_use.is_empty()
    }
}

/// Read `hooks` out of the `app` settings object.
///
/// A malformed entry is skipped rather than fatal, the same rule the permission
/// profiles follow: one broken hook must not disable the others.
pub fn parse(settings: Option<&Value>) -> HookSet {
    let mut set = HookSet::default();
    let Some(hooks) = settings.and_then(|value| value.get("hooks")) else {
        return set;
    };
    let Some(map) = hooks.as_object() else {
        return set;
    };
    for (name, entries) in map {
        let Some(event) = HookEvent::parse(name) else {
            continue;
        };
        let Some(entries) = entries.as_array() else {
            continue;
        };
        let mut parsed: Vec<HookConfig> = entries
            .iter()
            .filter_map(|entry| serde_json::from_value::<HookConfig>(entry.clone()).ok())
            .filter(|hook| !hook.command.trim().is_empty())
            .collect();
        // A bounded list: hooks run inline with a tool call, and fifty shell
        // spawns per call is not a policy, it is an outage.
        parsed.truncate(16);
        match event {
            HookEvent::PreToolUse => set.pre_tool_use = parsed,
            HookEvent::PostToolUse => set.post_tool_use = parsed,
        }
    }
    set
}

/// The trusted hashes, from `hooksTrusted` in settings.
pub fn trusted(settings: Option<&Value>) -> Vec<String> {
    settings
        .and_then(|value| value.get("hooksTrusted"))
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// `sha256` of a hook's identity, hex. Stable across runs and platforms.
pub fn trust_hash(identity: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(identity.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// What running one hook produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HookOutcome {
    /// Exit 0: nothing to say.
    Passed,
    /// Exit 2: the call is refused, with this reason.
    Blocked(String),
    /// Any other non-zero exit, or a timeout: reported, not enforced.
    Warned(String),
    /// Not run, and why. Never silent.
    Skipped(String),
}

/// What the hooks of one event decided together.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HookVerdict {
    /// The first blocking reason, when a hook refused the call.
    pub blocked: Option<String>,
    /// One line per hook that passed, warned, or was skipped.
    pub notes: Vec<String>,
}

impl HookVerdict {
    pub fn is_blocked(&self) -> bool {
        self.blocked.is_some()
    }
}

/// Run `event`'s hooks for one call.
///
/// Stops at the first block: a later hook cannot override a refusal, which is the
/// same rule the in-process chain follows.
pub fn run(
    root: &Path,
    event: HookEvent,
    set: &HookSet,
    trusted_hashes: &[String],
    tool: &str,
    session_id: &str,
    tool_call_id: &str,
    payload: &Value,
) -> HookVerdict {
    let mut verdict = HookVerdict::default();
    for hook in set.for_event(event) {
        if !hook.matches(tool) {
            continue;
        }
        let hash = trust_hash(&hook.identity(event));
        if !trusted_hashes.iter().any(|known| known == &hash) {
            verdict.notes.push(format!(
                "{} hook for `{tool}` was not run: its command is not trusted (hash {})",
                event.id(),
                &hash[..12]
            ));
            continue;
        }
        match execute(root, event, hook, tool, session_id, tool_call_id, payload) {
            HookOutcome::Passed => {}
            HookOutcome::Blocked(reason) => {
                verdict.notes.push(format!("{} hook refused the call: {reason}", event.id()));
                verdict.blocked = Some(reason);
                return verdict;
            }
            HookOutcome::Warned(message) => {
                verdict
                    .notes
                    .push(format!("{} hook warned: {message}", event.id()));
            }
            HookOutcome::Skipped(reason) => verdict.notes.push(reason),
        }
    }
    verdict
}

/// Spawn one hook, feed it the call as JSON on stdin, and read its exit code.
fn execute(
    root: &Path,
    event: HookEvent,
    hook: &HookConfig,
    tool: &str,
    session_id: &str,
    tool_call_id: &str,
    payload: &Value,
) -> HookOutcome {
    let input = json!({
        "event": event.id(),
        "toolName": tool,
        "sessionId": session_id,
        "toolCallId": tool_call_id,
        "cwd": root.to_string_lossy(),
        "tool": payload,
    });
    let timeout = hook
        .timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(HOOK_TIMEOUT)
        .min(HOOK_TIMEOUT);
    let (program, args) = shell_command(&hook.command);
    let mut child = match Command::new(program)
        .args(args)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            return HookOutcome::Skipped(format!(
                "{} hook could not start: {error}",
                event.id()
            ))
        }
    };
    if let Some(stdin) = child.stdin.as_mut() {
        // A hook that closes stdin early is not an error; it just does not read.
        let _ = stdin.write_all(input.to_string().as_bytes());
    }
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let output = child.wait_with_output().ok();
                let stderr = output
                    .as_ref()
                    .map(|out| String::from_utf8_lossy(&out.stderr).trim().to_string())
                    .unwrap_or_default();
                let code = status.code().unwrap_or(-1);
                return match code {
                    0 => HookOutcome::Passed,
                    2 => HookOutcome::Blocked(one_line(&stderr, tool)),
                    _ => HookOutcome::Warned(format!(
                        "exited with {code}{}",
                        if stderr.is_empty() {
                            String::new()
                        } else {
                            format!(": {}", one_line(&stderr, tool))
                        }
                    )),
                };
            }
            Ok(None) => {
                if started.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    return HookOutcome::Warned(format!(
                        "did not finish within {}ms",
                        timeout.as_millis()
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                return HookOutcome::Warned(format!("could not be waited on: {error}"));
            }
        }
    }
}

/// The shell a hook command runs under, matching how the platform runs scripts.
fn shell_command(command: &str) -> (&'static str, Vec<String>) {
    #[cfg(windows)]
    {
        (
            "cmd",
            vec!["/C".to_string(), command.to_string()],
        )
    }
    #[cfg(not(windows))]
    {
        ("sh", vec!["-c".to_string(), command.to_string()])
    }
}

fn one_line(text: &str, tool: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let bounded: String = collapsed.chars().take(MAX_REASON_CHARS).collect();
    if bounded.is_empty() {
        format!("refused `{tool}`")
    } else {
        bounded
    }
}

/// The `hooksTrusted` list with `hash` added, deduplicated.
pub fn trust_add(existing: &[String], hash: &str) -> Vec<String> {
    let mut next: Vec<String> = existing.to_vec();
    if !next.iter().any(|known| known == hash) {
        next.push(hash.to_string());
    }
    next
}

/// Everything the settings page needs to show: each configured hook, its hash and
/// whether it is trusted. Never the command's *output*, only its identity.
pub fn describe(set: &HookSet, trusted_hashes: &[String]) -> Vec<Value> {
    let mut rows = Vec::new();
    for event in [HookEvent::PreToolUse, HookEvent::PostToolUse] {
        for hook in set.for_event(event) {
            let hash = trust_hash(&hook.identity(event));
            rows.push(json!({
                "event": event.id(),
                "matcher": hook.matcher,
                "command": hook.command,
                "hash": hash,
                "trusted": trusted_hashes.iter().any(|known| known == &hash),
            }));
        }
    }
    rows
}

/// Counts per event, for a status line.
pub fn summary(set: &HookSet) -> BTreeMap<&'static str, usize> {
    let mut counts = BTreeMap::new();
    counts.insert(HookEvent::PreToolUse.id(), set.pre_tool_use.len());
    counts.insert(HookEvent::PostToolUse.id(), set.post_tool_use.len());
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> Value {
        json!({
            "hooks": {
                "PreToolUse": [
                    { "matcher": "Write", "command": "exit 2" },
                    { "matcher": "*", "command": "true" }
                ]
            },
            "hooksTrusted": []
        })
    }

    #[test]
    fn only_known_events_and_usable_commands_are_loaded() {
        let parsed = parse(Some(&json!({
            "hooks": {
                "PreToolUse": [
                    { "matcher": "Write", "command": "true" },
                    { "matcher": "Edit", "command": "" },
                    { "matcher": "Read" }
                ],
                "SessionStart": [ { "command": "true" } ],
                "PreToolUse2": [ { "command": "true" } ]
            }
        })));
        assert_eq!(parsed.pre_tool_use.len(), 1);
        assert!(parsed.post_tool_use.is_empty());
    }

    #[test]
    fn a_hook_list_is_bounded() {
        let entries: Vec<Value> = (0..40)
            .map(|index| json!({ "matcher": "*", "command": format!("echo {index}") }))
            .collect();
        let parsed = parse(Some(&json!({ "hooks": { "PreToolUse": entries } })));
        assert_eq!(parsed.pre_tool_use.len(), 16);
    }

    #[test]
    fn trust_is_a_hash_of_event_matcher_and_command() {
        let hook = HookConfig {
            matcher: "Write".into(),
            command: "true".into(),
            timeout_ms: None,
        };
        let pre = trust_hash(&hook.identity(HookEvent::PreToolUse));
        let post = trust_hash(&hook.identity(HookEvent::PostToolUse));
        // The same command under another event is another hook.
        assert_ne!(pre, post);
        // Editing the command invalidates the trust.
        let edited = HookConfig {
            command: "true && rm -rf /".into(),
            ..hook.clone()
        };
        assert_ne!(
            trust_hash(&edited.identity(HookEvent::PreToolUse)),
            pre
        );
        assert_eq!(trust_hash("same"), trust_hash("same"));
    }

    #[test]
    fn an_untrusted_hook_is_reported_and_never_runs() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&settings()));
        let verdict = run(
            dir.path(),
            HookEvent::PreToolUse,
            &parsed,
            &[],
            "Write",
            "s1",
            "call-1",
            &json!({}),
        );
        assert!(!verdict.is_blocked());
        assert!(verdict.notes.iter().any(|note| note.contains("not trusted")), "{:?}", verdict.notes);
    }

    #[test]
    fn a_trusted_hook_that_exits_two_blocks_the_call() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "matcher": "Write", "command": "exit 2" } ] }
        })));
        let hash = trust_hash(&parsed.pre_tool_use[0].identity(HookEvent::PreToolUse));
        let verdict = run(
            dir.path(),
            HookEvent::PreToolUse,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "call-1",
            &json!({}),
        );
        assert!(verdict.is_blocked(), "{:?}", verdict.notes);
    }

    #[test]
    fn a_hook_that_does_not_match_the_tool_is_not_run() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "matcher": "Bash", "command": "exit 2" } ] }
        })));
        let hash = trust_hash(&parsed.pre_tool_use[0].identity(HookEvent::PreToolUse));
        let verdict = run(
            dir.path(),
            HookEvent::PreToolUse,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "call-1",
            &json!({}),
        );
        assert!(!verdict.is_blocked());
        assert!(verdict.notes.is_empty());
    }

    #[test]
    fn a_hook_that_exits_one_warns_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "matcher": "*", "command": "exit 1" } ] }
        })));
        let hash = trust_hash(&parsed.pre_tool_use[0].identity(HookEvent::PreToolUse));
        let verdict = run(
            dir.path(),
            HookEvent::PreToolUse,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "call-1",
            &json!({}),
        );
        assert!(!verdict.is_blocked());
        assert!(verdict.notes.iter().any(|note| note.contains("warned")), "{:?}", verdict.notes);
    }

    #[test]
    fn describe_lists_each_hook_with_its_trust_state() {
        let parsed = parse(Some(&settings()));
        let hash = trust_hash(&parsed.pre_tool_use[0].identity(HookEvent::PreToolUse));
        let rows = describe(&parsed, &[hash.clone()]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["trusted"], json!(true));
        assert_eq!(rows[1]["trusted"], json!(false));
        assert_eq!(summary(&parsed)[HookEvent::PreToolUse.id()], 2);
        assert_eq!(trust_add(&[hash.clone()], &hash).len(), 1);
    }
}
