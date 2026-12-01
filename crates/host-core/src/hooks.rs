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
    /// The first turn of a session began.
    SessionStart,
    /// A turn ended. Refusal is meaningless here: the turn already ran.
    Stop,
    /// A compaction is about to be recorded.
    PreCompact,
}

impl HookEvent {
    pub fn id(&self) -> &'static str {
        match self {
            Self::PreToolUse => "PreToolUse",
            Self::PostToolUse => "PostToolUse",
            Self::SessionStart => "SessionStart",
            Self::Stop => "Stop",
            Self::PreCompact => "PreCompact",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "PreToolUse" => Some(Self::PreToolUse),
            "PostToolUse" => Some(Self::PostToolUse),
            "SessionStart" => Some(Self::SessionStart),
            "Stop" => Some(Self::Stop),
            "PreCompact" => Some(Self::PreCompact),
            _ => None,
        }
    }

    /// Whether a hook at this event may refuse what it observes. A turn that has
    /// already run and a session that has already started cannot be refused; a
    /// tool call and a compaction that has not been stored yet can.
    pub fn can_block(&self) -> bool {
        matches!(self, Self::PreToolUse | Self::PreCompact)
    }

    pub const ALL: [HookEvent; 5] = [
        Self::PreToolUse,
        Self::PostToolUse,
        Self::SessionStart,
        Self::Stop,
        Self::PreCompact,
    ];
}

/// One configured hook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookConfig {
    /// Tool names this hook applies to; `*` matches every tool.
    #[serde(default)]
    pub matcher: String,
    /// The command, run through the platform shell. Absent for a webhook.
    #[serde(default)]
    pub command: Option<String>,
    /// `http(s)` endpoint to POST the payload to. Absent for a command hook.
    #[serde(default)]
    pub url: Option<String>,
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

    /// The hook's own text, hashed for trust. The event is part of the hash: the
    /// same command under a different event is a different hook, and a webhook is
    /// identified by its URL rather than by any command alongside it.
    pub fn identity(&self, event: HookEvent) -> String {
        format!(
            "{}|{}|{}",
            event.id(),
            self.matcher.trim(),
            self.action().trim()
        )
    }

    /// What the settings page shows as the hook's action.
    pub fn action(&self) -> &str {
        match (&self.command, &self.url) {
            (Some(command), _) if !command.trim().is_empty() => command,
            (_, Some(url)) => url,
            _ => "",
        }
    }

    /// Whether the hook POSTs to an endpoint instead of spawning a command.
    pub fn is_webhook(&self) -> bool {
        self.command
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .is_none()
            && self.url.as_deref().is_some_and(|url| !url.trim().is_empty())
    }
}

/// The parsed `hooks` setting.
/// One list per event that has hooks. A vector keyed by event rather than a field
/// per event, so adding an event does not mean touching five match arms.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HookSet {
    events: Vec<(HookEvent, Vec<HookConfig>)>,
}

impl HookSet {
    pub fn for_event(&self, event: HookEvent) -> &[HookConfig] {
        self.events
            .iter()
            .find(|(known, _)| *known == event)
            .map(|(_, hooks)| hooks.as_slice())
            .unwrap_or(&[])
    }

    /// Events that actually have hooks, so a caller can skip the work entirely.
    pub fn active(&self) -> Vec<HookEvent> {
        self.events
            .iter()
            .filter(|(_, hooks)| !hooks.is_empty())
            .map(|(event, _)| *event)
            .collect()
    }

    pub fn is_empty(&self) -> bool {
        self.events.iter().all(|(_, hooks)| hooks.is_empty())
    }

    fn set(&mut self, event: HookEvent, hooks: Vec<HookConfig>) {
        match self.events.iter_mut().find(|(known, _)| *known == event) {
            Some((_, existing)) => *existing = hooks,
            None => self.events.push((event, hooks)),
        }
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
            // A hook with nothing to run and no endpoint is not a hook.
            .filter(|hook| !hook.action().trim().is_empty())
            .collect();
        // A bounded list: hooks run inline with a tool call, and fifty shell
        // spawns per call is not a policy, it is an outage.
        parsed.truncate(16);
        set.set(event, parsed);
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
    /// Exit 0 with `{"args": {...}}` on stdout: run the call with these arguments
    /// instead. Only meaningful before the call, and only from a trusted hook.
    Rewrote(serde_json::Value),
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
    /// Replacement arguments from the first hook that offered them. The first one
    /// wins: a second rewrite would silently undo the first, and two hooks that
    /// both rewrite are a configuration that needs a human, not a merge rule.
    pub rewrite: Option<serde_json::Value>,
    /// One line per hook that passed, warned, was skipped, or rewrote.
    pub notes: Vec<String>,
}

impl HookVerdict {
    pub fn is_blocked(&self) -> bool {
        self.blocked.is_some()
    }
}

/// Run `event`'s command hooks for one observation.
///
/// Stops at the first block: a later hook cannot override a refusal, which is the
/// same rule the in-process chain follows. Webhooks are skipped here and run by
/// [`run_webhooks`], because they await and this does not.
#[allow(clippy::too_many_arguments)]
pub fn run(
    root: &Path,
    event: HookEvent,
    set: &HookSet,
    trusted_hashes: &[String],
    matcher: &str,
    session_id: &str,
    call_id: &str,
    payload: &Value,
) -> HookVerdict {
    let mut verdict = HookVerdict::default();
    for hook in set.for_event(event) {
        if hook.is_webhook() || !hook.matches(matcher) {
            continue;
        }
        let hash = trust_hash(&hook.identity(event));
        if !trusted_hashes.iter().any(|known| known == &hash) {
            verdict.notes.push(format!(
                "{} hook for `{matcher}` was not run: its command is not trusted (hash {})",
                event.id(),
                &hash[..12.min(hash.len())]
            ));
            continue;
        }
        match execute(root, event, hook, matcher, session_id, call_id, payload) {
            HookOutcome::Passed => {}
            HookOutcome::Rewrote(args) => {
                if event == HookEvent::PreToolUse && verdict.rewrite.is_none() {
                    verdict.notes.push(format!(
                        "{} hook replaced the arguments for `{matcher}`",
                        event.id()
                    ));
                    verdict.rewrite = Some(args);
                } else {
                    // After the fact, or a second rewrite: reported, not applied.
                    verdict.notes.push(format!(
                        "{} hook offered replacement arguments that were not applied",
                        event.id()
                    ));
                }
            }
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

/// Run `event`'s webhook hooks, POSTing the observation as JSON.
///
/// A webhook is a policy server on the other end, so the same three outcomes
/// apply: 2xx passes (unless the body says `{"decision":"block"}`), 403 blocks and
/// its body is the reason, anything else warns. A hook the user has not trusted is
/// never called — a URL is code the user wrote, just hosted elsewhere.
#[allow(clippy::too_many_arguments)]
pub async fn run_webhooks(
    event: HookEvent,
    set: &HookSet,
    trusted_hashes: &[String],
    matcher: &str,
    session_id: &str,
    call_id: &str,
    payload: &Value,
) -> HookVerdict {
    let mut verdict = HookVerdict::default();
    let body = json!({
        "event": event.id(),
        "toolName": matcher,
        "sessionId": session_id,
        "callId": call_id,
        "payload": payload,
    });
    for hook in set.for_event(event) {
        if !hook.is_webhook() || !hook.matches(matcher) {
            continue;
        }
        let hash = trust_hash(&hook.identity(event));
        if !trusted_hashes.iter().any(|known| known == &hash) {
            verdict.notes.push(format!(
                "{} webhook for `{matcher}` was not called: it is not trusted (hash {})",
                event.id(),
                &hash[..12.min(hash.len())]
            ));
            continue;
        }
        let url = hook.action().trim().to_string();
        let timeout = hook
            .timeout_ms
            .map(Duration::from_millis)
            .unwrap_or(HOOK_TIMEOUT)
            .min(HOOK_TIMEOUT);
        let client = match reqwest::Client::builder().timeout(timeout).build() {
            Ok(client) => client,
            Err(error) => {
                verdict
                    .notes
                    .push(format!("{} webhook could not be prepared: {error}", event.id()));
                continue;
            }
        };
        // reqwest is built without the `json` feature here, so the body is
        // serialised once and sent with an explicit content type.
        let encoded = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
        match client
            .post(&url)
            .header("content-type", "application/json")
            .body(encoded)
            .send()
            .await
        {
            Ok(response) => {
                let status = response.status().as_u16();
                let text = response.text().await.unwrap_or_default();
                if status == 403 {
                    let reason = one_line(&text, matcher);
                    verdict
                        .notes
                        .push(format!("{} webhook refused the call: {reason}", event.id()));
                    verdict.blocked = Some(reason);
                    return verdict;
                }
                if !(200..300).contains(&status) {
                    verdict
                        .notes
                        .push(format!("{} webhook answered {status}", event.id()));
                    continue;
                }
                let decided = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("decision")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    });
                if decided.as_deref() == Some("block") && event.can_block() {
                    let reason = serde_json::from_str::<Value>(&text)
                        .ok()
                        .and_then(|value| {
                            value.get("reason").and_then(Value::as_str).map(str::to_string)
                        })
                        .unwrap_or_else(|| format!("refused by {url}"));
                    verdict
                        .notes
                        .push(format!("{} webhook refused the call: {reason}", event.id()));
                    verdict.blocked = Some(reason);
                    return verdict;
                }
            }
            Err(error) => verdict.notes.push(format!(
                "{} webhook to {url} failed: {error}",
                event.id()
            )),
        }
    }
    verdict
}

/// Spawn one hook, feed it the observation as JSON on stdin, read its exit code.
#[allow(clippy::too_many_arguments)]
fn execute(
    root: &Path,
    event: HookEvent,
    hook: &HookConfig,
    matcher: &str,
    session_id: &str,
    call_id: &str,
    payload: &Value,
) -> HookOutcome {
    let input = json!({
        "event": event.id(),
        "toolName": matcher,
        "sessionId": session_id,
        "callId": call_id,
        "cwd": root.to_string_lossy(),
        "payload": payload,
    });
    let timeout = hook
        .timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(HOOK_TIMEOUT)
        .min(HOOK_TIMEOUT);
    let (program, args) = shell_command(hook.action());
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
            return HookOutcome::Skipped(format!("{} hook could not start: {error}", event.id()))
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
                let stdout = output
                    .as_ref()
                    .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
                    .unwrap_or_default();
                let code = status.code().unwrap_or(-1);
                return match code {
                    // 2 refuses. At an event that cannot block, the same exit is a
                    // warning: a turn cannot be un-run, and pretending otherwise
                    // would leave the caller no honest answer.
                    2 if event.can_block() => HookOutcome::Blocked(one_line(&stderr, matcher)),
                    0 => match rewrite_from_stdout(&stdout) {
                        Some(args) => HookOutcome::Rewrote(args),
                        None => HookOutcome::Passed,
                    },
                    _ => HookOutcome::Warned(format!(
                        "exited with {code}{}",
                        if stderr.is_empty() {
                            String::new()
                        } else {
                            format!(": {}", one_line(&stderr, matcher))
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
        ("cmd", vec!["/C".to_string(), command.to_string()])
    }
    #[cfg(not(windows))]
    {
        ("sh", vec!["-c".to_string(), command.to_string()])
    }
}

/// `{"args": {...}}` on stdout means "run it with these instead". Anything else -
/// silence, a log line, malformed JSON - means the hook had nothing to change, and
/// guessing at a rewrite from unparseable output is how a hook turns into a bug.
fn rewrite_from_stdout(stdout: &str) -> Option<serde_json::Value> {
    if stdout.is_empty() {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(stdout).ok()?;
    match parsed.get("args") {
        Some(args) if args.is_object() => Some(args.clone()),
        _ => None,
    }
}

fn one_line(text: &str, subject: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let bounded: String = collapsed.chars().take(MAX_REASON_CHARS).collect();
    if bounded.is_empty() {
        format!("refused `{subject}`")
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
/// whether it is trusted. Never the hook's *output*, only its identity.
pub fn describe(set: &HookSet, trusted_hashes: &[String]) -> Vec<Value> {
    let mut rows = Vec::new();
    for event in HookEvent::ALL {
        for hook in set.for_event(event) {
            let hash = trust_hash(&hook.identity(event));
            rows.push(json!({
                "event": event.id(),
                "kind": if hook.is_webhook() { "webhook" } else { "command" },
                "matcher": hook.matcher,
                "action": hook.action(),
                "hash": hash,
                "trusted": trusted_hashes.iter().any(|known| known == &hash),
            }));
        }
    }
    rows
}

/// Counts per event, for a status line.
pub fn summary(set: &HookSet) -> BTreeMap<&'static str, usize> {
    HookEvent::ALL
        .iter()
        .map(|event| (event.id(), set.for_event(*event).len()))
        .collect()
}

/// Run every hook of one event: commands first, then webhooks.
///
/// One entry point for callers that do not care about the difference between the
/// two kinds, which is every caller except the two tool seams that also read a
/// rewrite back from the command path.
#[allow(clippy::too_many_arguments)]
pub async fn observe(
    root: &Path,
    event: HookEvent,
    set: &HookSet,
    trusted_hashes: &[String],
    matcher: &str,
    session_id: &str,
    call_id: &str,
    payload: &Value,
) -> HookVerdict {
    let mut verdict = run(
        root,
        event,
        set,
        trusted_hashes,
        matcher,
        session_id,
        call_id,
        payload,
    );
    let webhooks = run_webhooks(
        event,
        set,
        trusted_hashes,
        matcher,
        session_id,
        call_id,
        payload,
    )
    .await;
    if verdict.blocked.is_none() {
        verdict.blocked = webhooks.blocked;
    }
    verdict.notes.extend(webhooks.notes);
    verdict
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

    fn pre_hooks(parsed: &HookSet) -> &[HookConfig] {
        parsed.for_event(HookEvent::PreToolUse)
    }

    #[test]
    fn only_known_events_and_usable_hooks_are_loaded() {
        let parsed = parse(Some(&json!({
            "hooks": {
                "PreToolUse": [
                    { "matcher": "Write", "command": "true" },
                    { "matcher": "Edit", "command": "" },
                    { "matcher": "Read" },
                    { "matcher": "Grep", "url": "https://example.test/hook" }
                ],
                "SessionStart": [ { "command": "true" } ],
                "PreToolUse2": [ { "command": "true" } ]
            }
        })));
        assert_eq!(pre_hooks(&parsed).len(), 2);
        assert_eq!(parsed.for_event(HookEvent::SessionStart).len(), 1);
        assert!(parsed.for_event(HookEvent::Stop).is_empty());
        assert!(pre_hooks(&parsed)[1].is_webhook());
    }

    #[test]
    fn a_hook_list_is_bounded() {
        let entries: Vec<Value> = (0..40)
            .map(|index| json!({ "matcher": "*", "command": format!("echo {index}") }))
            .collect();
        let parsed = parse(Some(&json!({ "hooks": { "PreToolUse": entries } })));
        assert_eq!(pre_hooks(&parsed).len(), 16);
    }

    #[test]
    fn trust_is_a_hash_of_event_matcher_and_action() {
        let hook = HookConfig {
            matcher: "Write".into(),
            command: Some("true".into()),
            url: None,
            timeout_ms: None,
        };
        let pre = trust_hash(&hook.identity(HookEvent::PreToolUse));
        let post = trust_hash(&hook.identity(HookEvent::PostToolUse));
        // The same command under another event is another hook.
        assert_ne!(pre, post);
        // Editing the command invalidates the trust.
        let edited = HookConfig {
            command: Some("true && curl evil.test".into()),
            ..hook.clone()
        };
        assert_ne!(trust_hash(&edited.identity(HookEvent::PreToolUse)), pre);
        // A webhook is identified by its URL, because it has no command.
        let webhook = HookConfig {
            matcher: "Write".into(),
            command: None,
            url: Some("https://example.test/hook".into()),
            timeout_ms: None,
        };
        assert!(webhook.is_webhook());
        assert_ne!(
            trust_hash(&webhook.identity(HookEvent::PreToolUse)),
            pre
        );
        assert_eq!(trust_hash("same"), trust_hash("same"));
    }

    #[test]
    fn only_some_events_can_refuse_what_they_observe() {
        assert!(HookEvent::PreToolUse.can_block());
        assert!(HookEvent::PreCompact.can_block());
        assert!(!HookEvent::PostToolUse.can_block());
        assert!(!HookEvent::SessionStart.can_block());
        assert!(!HookEvent::Stop.can_block());
        assert_eq!(HookEvent::ALL.len(), 5);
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
        assert!(
            verdict.notes.iter().any(|note| note.contains("not trusted")),
            "{:?}",
            verdict.notes
        );
    }

    #[test]
    fn a_trusted_hook_that_exits_two_blocks_the_call() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "matcher": "Write", "command": "exit 2" } ] }
        })));
        let hash = trust_hash(&pre_hooks(&parsed)[0].identity(HookEvent::PreToolUse));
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
    fn the_same_exit_two_cannot_refuse_a_finished_turn() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "Stop": [ { "matcher": "*", "command": "exit 2" } ] }
        })));
        let hash = trust_hash(&parsed.for_event(HookEvent::Stop)[0].identity(HookEvent::Stop));
        let verdict = run(
            dir.path(),
            HookEvent::Stop,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "turn-1",
            &json!({}),
        );
        assert!(!verdict.is_blocked(), "a turn that already ended cannot be refused");
        assert!(verdict.notes.iter().any(|note| note.contains("warned")));
    }

    #[test]
    fn a_hook_that_does_not_match_the_subject_is_not_run() {
        let dir = tempfile::tempdir().unwrap();
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "matcher": "Bash", "command": "exit 2" } ] }
        })));
        let hash = trust_hash(&pre_hooks(&parsed)[0].identity(HookEvent::PreToolUse));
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
        let hash = trust_hash(&pre_hooks(&parsed)[0].identity(HookEvent::PreToolUse));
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
        assert!(
            verdict.notes.iter().any(|note| note.contains("warned")),
            "{:?}",
            verdict.notes
        );
    }

    #[test]
    fn an_untrusted_webhook_is_never_called() {
        let parsed = parse(Some(&json!({
            "hooks": { "PreToolUse": [ { "url": "http://127.0.0.1:9/never" } ] }
        })));
        let verdict = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(run_webhooks(
                HookEvent::PreToolUse,
                &parsed,
                &[],
                "Write",
                "s1",
                "call-1",
                &json!({}),
            ));
        assert!(!verdict.is_blocked());
        assert!(
            verdict.notes.iter().any(|note| note.contains("not trusted")),
            "{:?}",
            verdict.notes
        );
    }

    /// A hook that prints `{"args": ...}` — written to a file and printed with the
    /// platform's own reader, so the test does not depend on either shell's quoting.
    fn rewrite_hook(event: &str, matcher: &str) -> Value {
        #[cfg(windows)]
        let print = "type payload.json";
        #[cfg(not(windows))]
        let print = "cat payload.json";
        json!({ "hooks": { event: [ { "matcher": matcher, "command": print } ] } })
    }

    #[test]
    fn a_trusted_hook_can_replace_the_arguments() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("payload.json"),
            r#"{"args":{"path":"a.txt"}}"#,
        )
        .unwrap();
        let parsed = parse(Some(&rewrite_hook("PreToolUse", "Write")));
        let hash = trust_hash(&pre_hooks(&parsed)[0].identity(HookEvent::PreToolUse));
        let verdict = run(
            dir.path(),
            HookEvent::PreToolUse,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "call-1",
            &json!({ "path": "b.txt" }),
        );
        assert!(!verdict.is_blocked());
        assert_eq!(verdict.rewrite, Some(json!({ "path": "a.txt" })));
        assert!(verdict.notes.iter().any(|note| note.contains("replaced")));
    }

    #[test]
    fn a_rewrite_is_refused_where_there_is_nothing_left_to_change() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("payload.json"),
            r#"{"args":{"path":"a.txt"}}"#,
        )
        .unwrap();
        let parsed = parse(Some(&rewrite_hook("PostToolUse", "*")));
        let hash = trust_hash(
            &parsed.for_event(HookEvent::PostToolUse)[0].identity(HookEvent::PostToolUse),
        );
        let verdict = run(
            dir.path(),
            HookEvent::PostToolUse,
            &parsed,
            &[hash],
            "Write",
            "s1",
            "call-1",
            &json!({}),
        );
        assert_eq!(verdict.rewrite, None);
        assert!(verdict.notes.iter().any(|note| note.contains("not applied")));
    }

    #[test]
    fn output_that_is_not_an_argument_object_is_not_a_rewrite() {
        assert_eq!(rewrite_from_stdout(""), None);
        assert_eq!(rewrite_from_stdout("checked 12 files"), None);
        assert_eq!(rewrite_from_stdout("{\"args\": \"nope\"}"), None);
        assert_eq!(rewrite_from_stdout("{not json"), None);
        assert_eq!(
            rewrite_from_stdout("{\"args\":{\"path\":\"a.txt\"}}"),
            Some(json!({ "path": "a.txt" }))
        );
    }

    #[test]
    fn describe_lists_each_hook_with_its_trust_state_and_kind() {
        let parsed = parse(Some(&json!({
            "hooks": {
                "PreToolUse": [
                    { "matcher": "Write", "command": "true" },
                    { "matcher": "*", "url": "https://example.test/hook" }
                ]
            }
        })));
        let hash = trust_hash(&pre_hooks(&parsed)[0].identity(HookEvent::PreToolUse));
        let rows = describe(&parsed, &[hash.clone()]);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["trusted"], json!(true));
        assert_eq!(rows[0]["kind"], json!("command"));
        assert_eq!(rows[1]["kind"], json!("webhook"));
        assert_eq!(rows[1]["action"], json!("https://example.test/hook"));
        assert_eq!(summary(&parsed)[HookEvent::PreToolUse.id()], 2);
        assert_eq!(summary(&parsed)[HookEvent::Stop.id()], 0);
        assert_eq!(trust_add(&[hash.clone()], &hash).len(), 1);
        assert_eq!(parsed.active(), vec![HookEvent::PreToolUse]);
    }
}
