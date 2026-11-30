//! The definition-of-done gate: what a turn must have checked before it may say
//! it is finished.
//!
//! Practice from the agents whose output can be trusted without review (Claude
//! Code's verification nudge, the `calling-a-tool` loop in `agents.md`-style
//! harnesses, this project's own rule that "done" means exercised): a model will
//! report success after an edit it never compiled. The kernel cannot compile
//! anything — the host runs the tools — but it *can* count: "you changed three
//! files and have not run a check since". That count is enough to send the model
//! back once, and one nudge per turn is the whole mechanism.
//!
//! The heuristic is honest about being one: a `Bash` call counts as a check only
//! when its command contains a marker the team wrote down (`test`, `cargo`, `lint`
//! …). A guard that guessed more would either nag on every turn or never fire.

use serde_json::Value;

/// Tools whose calls change state on disk. The kernel knows them by name, which is
/// all the declaration set gives it.
pub const DEFAULT_MUTATING_TOOLS: [&str; 2] = ["Write", "Edit"];

/// The tool that runs checks.
pub const DEFAULT_CHECK_TOOL: &str = "Bash";

/// A command counts as a check when it contains one of these fragments.
pub const DEFAULT_CHECK_MARKERS: [&str; 6] =
    ["test", "cargo", "lint", "typecheck", "check", "make"];

/// What the model is told when it tries to finish unverified.
pub const VERIFICATION_NUDGE: &str = "\
Before you report this as done: you changed files and have not run a check since. \
Run the project's verification command (tests, build, lint — whichever proves the change), \
then either fix what it reports or say plainly that it fails and why. \
If no check exists for this change, say so in one line and finish.";

/// What the model is told when it ends a turn announcing work it did not start.
pub const NARRATION_NUDGE: &str = "\
You ended the turn describing what you were about to do instead of doing it, and nothing is running now. \
Take that step in this turn: call the tool you just described and continue the work. \
Do not finish a turn with a plan, an announcement of your next step, or a request for permission you already have. \
Keep working until the work is actually done, then say what you finished and what you checked.";

/// How many times one turn may be sent back for announcing work it did not do.
///
/// Two, not one: a long turn announces several steps in a row ("let me read the
/// file", then "let me run the tests"). Zero lets the first narration end the
/// turn, which is the failure this gate exists for; unbounded lets a model that
/// ignores the rule spend the turn being corrected.
pub const NARRATION_NUDGE_LIMIT: usize = 2;

/// Why a finished turn is being sent back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingWork {
    /// The tail announces the next step: "Let me look at…", "我先读…", "…重写配置：".
    Announcement,
    /// The tail asks whether to go on: "要不要我…？", "Shall I…?".
    Permission,
}

impl PendingWork {
    fn reason(self) -> &'static str {
        match self {
            Self::Announcement => "the turn ended announcing a step it did not take",
            Self::Permission => {
                "the turn ended asking permission to continue instead of continuing"
            }
        }
    }
}

/// Phrases a turn opens on when it is announcing the step it is about to take.
const ANNOUNCE_LEADS: [&str; 25] = [
    "\u{5148}\u{6211}",
    "\u{5148}\u{8bfb}",
    "\u{518d}\u{8bfb}",
    "let me ",
    "let's ",
    "i'll ",
    "i will ",
    "i'm going to ",
    "i am going to ",
    "now let me ",
    "next, i ",
    "next i ",
    "then i ",
    "我先",
    "我来",
    "让我",
    "接下来",
    "下一步",
    "然后我",
    "现在先",
    "继续读",
    "先自",
    "我先看",
    "我去",
    "再看一下",
];

/// Section headings a finished answer may end on, which a colon alone would flag.
const HOLD_HEADINGS: [&str; 10] = [
    "summary",
    "tldr",
    "tl;dr",
    "changes",
    "files changed",
    "next steps",
    "\u{7ed3}\u{8bba}",
    "\u{5c0f}\u{7ed3}",
    "\u{603b}\u{7ed3}",
    "\u{6458}\u{8981}",
];

/// Phrases that ask to be allowed to continue, which is a turn that stopped short.
const PERMISSION_MARKERS: [&str; 8] = [
    "要不要我",
    "需要我",
    "want me to ",
    "do you want me to",
    "would you like me to",
    "shall i ",
    "should i ",
    "要我继续",
];

/// The last line of the answer that carries text, without markdown lead-ins.
fn last_content_line(text: &str) -> Option<&str> {
    text.lines()
        .rev()
        .map(str::trim)
        .map(trim_markdown_lead)
        .find(|line| !line.is_empty() && !line.starts_with("```"))
}

fn trim_markdown_lead(line: &str) -> &str {
    let mut out = line.trim();
    loop {
        let stripped = out
            .strip_prefix('>')
            .or_else(|| out.strip_prefix('-'))
            .or_else(|| out.strip_prefix('*'))
            .or_else(|| out.strip_prefix('#'))
            .or_else(|| out.strip_prefix('"'))
            .or_else(|| out.strip_prefix('\''));
        match stripped {
            Some(rest) if rest.trim_start() != out => out = rest.trim_start(),
            _ => return out,
        }
    }
}

/// Whether a finished turn announced work instead of doing it.
///
/// Deliberately narrow. A trailing colon or ellipsis is the strongest signal: a
/// finished answer does not end on "here is what I am about to do:", and the
/// field reports are full of turns that do exactly that and then stop. The lead
/// phrases cover the same move spelled out ("Let me look at the failing test.",
/// "先我自己读关键文件。").
pub fn pending_work(text: &str) -> Option<PendingWork> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let lowered = text.to_lowercase();
    if PERMISSION_MARKERS
        .iter()
        .any(|marker| lowered.contains(marker))
    {
        return Some(PendingWork::Permission);
    }
    let line = last_content_line(text)?;
    if line.chars().count() > 240 {
        return None;
    }
    let line_lower = line.to_lowercase();
    // A colon is also how a finished answer introduces its own sections
    // ("Summary:", "结论："), and those end a turn correctly.
    let heading = line
        .trim_end_matches(|c| c == ':' || c == '\u{ff1a}' || c == ' ')
        .to_lowercase();
    if HOLD_HEADINGS.iter().any(|word| heading == *word) {
        return None;
    }
    let opens_on_lead = ANNOUNCE_LEADS
        .iter()
        .any(|lead| line_lower.starts_with(lead));
    let trails_off = line.ends_with(':')
        || line.ends_with('\u{ff1a}')
        || line.ends_with('\u{2026}')
        || line.ends_with("...");
    if opens_on_lead || trails_off {
        return Some(PendingWork::Announcement);
    }
    None
}

#[derive(Debug, Clone)]
pub struct CompletionPolicy {
    pub enabled: bool,
    pub mutating_tools: Vec<String>,
    pub check_tool: String,
    pub check_markers: Vec<String>,
}

impl Default for CompletionPolicy {
    fn default() -> Self {
        Self {
            enabled: true,
            mutating_tools: DEFAULT_MUTATING_TOOLS
                .iter()
                .map(|name| (*name).to_string())
                .collect(),
            check_tool: DEFAULT_CHECK_TOOL.to_string(),
            check_markers: DEFAULT_CHECK_MARKERS
                .iter()
                .map(|marker| (*marker).to_string())
                .collect(),
        }
    }
}

impl CompletionPolicy {
    /// A policy that never nudges, for a session whose "done" is a person's call.
    pub fn off() -> Self {
        Self {
            enabled: false,
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateVerdict {
    Allow,
    /// Send the model back with [`VERIFICATION_NUDGE`].
    Nudge {
        reason: String,
    },
    /// Send the model back with [`NARRATION_NUDGE`]: it announced, it did not act.
    Narration {
        reason: String,
    },
}

impl GateVerdict {
    pub fn is_nudge(&self) -> bool {
        matches!(self, Self::Nudge { .. })
    }
}

/// Counts the turn's calls and answers whether "done" is credible.
#[derive(Debug, Clone, Default)]
pub struct CompletionTracker {
    mutations: usize,
    checks_since_last_mutation: usize,
    total_checks: usize,
    nudged: bool,
    narration_nudges: usize,
}

impl CompletionTracker {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold in one tool call the turn made.
    pub fn record(&mut self, tool_name: &str, arguments: &Value, policy: &CompletionPolicy) {
        if policy.mutating_tools.iter().any(|name| name == tool_name) {
            self.mutations += 1;
            self.checks_since_last_mutation = 0;
            return;
        }
        if tool_name != policy.check_tool {
            return;
        }
        let command = arguments
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let is_check = policy
            .check_markers
            .iter()
            .any(|marker| !marker.is_empty() && command.contains(marker.as_str()));
        if is_check {
            self.checks_since_last_mutation += 1;
            self.total_checks += 1;
        }
    }

    pub fn mutations(&self) -> usize {
        self.mutations
    }

    pub fn checks(&self) -> usize {
        self.total_checks
    }

    pub fn was_nudged(&self) -> bool {
        self.nudged
    }

    pub fn mark_nudged(&mut self) {
        self.nudged = true;
    }

    /// Whether a turn that is ending on `text` may end, or must first do what it
    /// announced.
    ///
    /// Separate from [`Self::verdict`]: that one asks whether "done" is proven,
    /// this one asks whether the model is finished at all. Both live on the same
    /// tracker because both are per-turn corrections, and both are off when the
    /// policy is off — a session whose "done" is a person's call does not want the
    /// harness telling the model to keep going.
    pub fn narration_verdict(&mut self, text: &str, policy: &CompletionPolicy) -> GateVerdict {
        if !policy.enabled || self.narration_nudges >= NARRATION_NUDGE_LIMIT {
            return GateVerdict::Allow;
        }
        match pending_work(text) {
            Some(kind) => {
                self.narration_nudges += 1;
                GateVerdict::Narration {
                    reason: kind.reason().to_string(),
                }
            }
            None => GateVerdict::Allow,
        }
    }

    /// Whether the turn may finish.
    ///
    /// Nothing changed → nothing to verify. Already nudged → the next answer is
    /// final whatever it says: a gate that can loop is a gate that never ends.
    pub fn verdict(&self, policy: &CompletionPolicy) -> GateVerdict {
        if !policy.enabled
            || self.mutations == 0
            || self.checks_since_last_mutation > 0
            || self.nudged
        {
            return GateVerdict::Allow;
        }
        GateVerdict::Nudge {
            reason: format!(
                "{} file-changing call(s) since the last check: run the verification command before reporting the work as done",
                self.mutations
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record_all(
        tracker: &mut CompletionTracker,
        calls: &[(&str, Value)],
        policy: &CompletionPolicy,
    ) {
        for (name, arguments) in calls {
            tracker.record(name, arguments, policy);
        }
    }

    #[test]
    fn an_edit_without_a_check_is_nudged_once() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        record_all(
            &mut tracker,
            &[
                ("Read", json!({"path": "a.rs"})),
                ("Edit", json!({"path": "a.rs"})),
            ],
            &policy,
        );
        match tracker.verdict(&policy) {
            GateVerdict::Nudge { reason } => assert!(reason.contains("1 file-changing")),
            other => panic!("expected a nudge, got {other:?}"),
        }
        // One nudge per turn: a second verdict allows the finish.
        tracker.mark_nudged();
        assert_eq!(tracker.verdict(&policy), GateVerdict::Allow);
    }

    #[test]
    fn a_check_after_the_last_edit_allows_the_finish() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        record_all(
            &mut tracker,
            &[
                ("Edit", json!({"path": "a.rs"})),
                ("Bash", json!({"command": "cargo test -p agent-core"})),
            ],
            &policy,
        );
        assert_eq!(tracker.verdict(&policy), GateVerdict::Allow);
        assert_eq!(tracker.checks(), 1);
    }

    #[test]
    fn an_edit_after_the_check_reopens_the_gate() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        record_all(
            &mut tracker,
            &[
                ("Edit", json!({"path": "a.rs"})),
                ("Bash", json!({"command": "cargo test"})),
                ("Edit", json!({"path": "b.rs"})),
            ],
            &policy,
        );
        assert!(tracker.verdict(&policy).is_nudge());
        assert_eq!(tracker.mutations(), 2);
    }

    #[test]
    fn a_shell_call_that_is_not_a_check_does_not_count() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        record_all(
            &mut tracker,
            &[
                ("Edit", json!({"path": "a.rs"})),
                ("Bash", json!({"command": "ls -la"})),
            ],
            &policy,
        );
        assert!(tracker.verdict(&policy).is_nudge());
        assert_eq!(tracker.checks(), 0);
    }

    #[test]
    fn a_read_only_turn_has_nothing_to_verify() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        record_all(&mut tracker, &[("Read", json!({"path": "a.rs"}))], &policy);
        assert_eq!(tracker.verdict(&policy), GateVerdict::Allow);
        assert_eq!(tracker.mutations(), 0);
    }

    #[test]
    fn a_turn_that_ends_on_a_lead_in_is_announcing_work() {
        assert_eq!(
            pending_work("Checking the log first.\n\nLet me read the failing test:"),
            Some(PendingWork::Announcement)
        );
        assert_eq!(
            pending_work("The suffix is shared.\n\n先我自己读关键文件。"),
            Some(PendingWork::Announcement)
        );
        // A colon is the same move without the lead phrase.
        assert_eq!(
            pending_work("`Set-Content` wrote the JSON wrong\u{2026} rewriting it clean:"),
            Some(PendingWork::Announcement)
        );
    }

    #[test]
    fn a_turn_that_asks_permission_is_also_announcing_work() {
        assert_eq!(
            pending_work("\u{8981}\u{4e0d}\u{8981}\u{6211}\u{4e0b}\u{4e00}\u{6b65}\u{628a}\u{5b83}\u{91cd}\u{5199}\u{4e00}\u{904d}\u{ff1f}"),
            Some(PendingWork::Permission)
        );
        assert_eq!(
            pending_work("The fix is a one-liner. Shall I apply it now?"),
            Some(PendingWork::Permission)
        );
    }

    #[test]
    fn a_finished_answer_is_not_an_announcement() {
        assert_eq!(
            pending_work("Done \u{2014} 3 files changed, cargo test is green."),
            None
        );
        assert_eq!(pending_work("Summary:"), None);
        assert_eq!(pending_work("Next steps:"), None);
        assert_eq!(
            pending_work(
                "I changed restore.rs so the checkpoint is read from storage, and the \
                 restore tests pass (10 passed). The only remaining item is the ledger."
            ),
            None
        );
        assert_eq!(pending_work(""), None);
    }

    #[test]
    fn the_narration_budget_ends_after_two_corrections() {
        let policy = CompletionPolicy::default();
        let mut tracker = CompletionTracker::new();
        let announcement = "Let me run the tests:";
        assert!(matches!(
            tracker.narration_verdict(announcement, &policy),
            GateVerdict::Narration { .. }
        ));
        assert!(matches!(
            tracker.narration_verdict(announcement, &policy),
            GateVerdict::Narration { .. }
        ));
        assert_eq!(
            tracker.narration_verdict(announcement, &policy),
            GateVerdict::Allow
        );
        // A switched-off policy never nags: "done" is the user's call there.
        let mut off = CompletionTracker::new();
        assert_eq!(
            off.narration_verdict(announcement, &CompletionPolicy::off()),
            GateVerdict::Allow
        );
    }
    #[test]
    fn the_policy_can_be_switched_off() {
        let policy = CompletionPolicy::off();
        let mut tracker = CompletionTracker::new();
        record_all(&mut tracker, &[("Edit", json!({"path": "a.rs"}))], &policy);
        assert_eq!(tracker.verdict(&policy), GateVerdict::Allow);
    }
}
