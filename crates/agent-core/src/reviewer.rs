//! The judgement layer above the rule table.
//!
//! `approval` answers "may this run" with rules: a tool class, a path, a
//! credential marker, a self-copy. Rules are fast, explainable and blind — the
//! interesting cases are exactly the ones a rule cannot grade (`rm -rf build` in
//! a repo whose build directory is disposable, versus `rm -rf src`), and it is
//! those cases that make a person either approve a dozen times an hour or turn
//! the gate off entirely. Every leading agent now answers them with a model: a
//! small, bounded call that reads the same conventions the main model read and
//! returns one word.
//!
//! Three boundaries keep this from becoming a security hole:
//!
//! * It never overrides a `deny`. Only an `ask` can be reviewed.
//! * It never reviews `hardline` — credentials, destructive system work,
//!   privilege and self-copy stay a human's decision, always.
//! * It fails closed. No judge, a timeout, a garbled answer, or a disabled policy
//!   all mean "unsure", which is the `ask` the session would have had anyway.
//!
//! The judge itself is a trait so the kernel does not need a provider here: the
//! sidecar injects one, and the tests inject a stub.

use std::sync::Arc;

use serde_json::Value;

use crate::approval::DangerLevel;

/// How long a judgement may take before the answer is "unsure".
pub const DEFAULT_TIMEOUT_MS: u64 = 8_000;

/// How much of the call's arguments the reviewer sees. A file body is not
/// evidence about blast radius, and sending one costs more than the judgement.
pub const DEFAULT_MAX_ARGS_CHARS: usize = 600;

/// What the reviewer decided about one call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReviewVerdict {
    /// Run it: the risk is the one the user already asked for.
    Allow,
    /// Do not run it, with a sentence for the model to read.
    Deny(String),
    /// No judgement: fall back to asking a person. Never treated as an allow.
    Unsure,
}

/// One prompt's worth of context for the judge.
#[derive(Debug, Clone)]
pub struct ReviewRequest<'a> {
    pub tool: &'a str,
    pub arguments: &'a Value,
    pub level: DangerLevel,
    /// The rule layer's sentence, so the judge grades the same call a person
    /// would have been shown.
    pub reason: &'a str,
}

/// The model, or whatever else answers. `None` means "could not decide".
///
/// Asynchronous because the honest implementation is a provider request: making
/// the gate block a runtime thread for it would turn an approval into a stall.
pub trait Judge: Send + Sync {
    fn name(&self) -> &str;
    fn judge<'a>(&'a self, prompt: &'a str) -> crate::provider::BoxFuture<'a, Option<String>>;
}

#[derive(Debug, Clone)]
pub struct ReviewPolicy {
    /// Off by default: a session that never opted in must not spend a request
    /// per approval.
    pub enabled: bool,
    pub max_args_chars: usize,
}

impl Default for ReviewPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            max_args_chars: DEFAULT_MAX_ARGS_CHARS,
        }
    }
}

/// The prompt. Kept short and literal: a reviewer that has to reason about its
/// own instructions is a second agent, which is a different (and much more
/// expensive) design.
pub fn build_prompt(request: &ReviewRequest<'_>, max_args_chars: usize) -> String {
    let arguments = render_arguments(request.arguments, max_args_chars);
    format!(
        "You are the approval reviewer for a coding agent. Decide whether this one tool call may \
run without asking the person who started the session.\n\
\n\
Tool: {tool}\n\
Danger level: {level}\n\
Why it was flagged: {reason}\n\
Arguments: {arguments}\n\
\n\
Answer `allow` only when all of these hold: the call is reversible or cheap to redo, it stays \
inside the workspace, it touches no credentials, and its blast radius is what the session was \
asked to do. Answer `deny: <reason>` otherwise, and whenever you are unsure. Reply with \
exactly one line and no other text.",
        tool = request.tool,
        level = request.level,
        reason = request.reason,
        arguments = arguments,
    )
}

/// Trim the arguments to something a reviewer can read in one glance.
///
/// Strings are clipped and whole values are dropped once the budget is spent, so
/// a 200 KB file body cannot turn the judgement into the most expensive request
/// of the turn.
fn render_arguments(arguments: &Value, max_args_chars: usize) -> String {
    let budget = max_args_chars.max(120);
    let rendered = match arguments {
        Value::Object(map) => {
            let mut parts = Vec::new();
            for (key, value) in map {
                let text = match value {
                    Value::String(text) => {
                        let clipped: String = text.chars().take(200).collect();
                        if clipped.len() < text.len() {
                            format!("{clipped}… ({} chars)", text.chars().count())
                        } else {
                            clipped
                        }
                    }
                    other => other.to_string(),
                };
                parts.push(format!("{key}={text}"));
                if parts.iter().map(String::len).sum::<usize>() >= budget {
                    parts.push("…".to_string());
                    break;
                }
            }
            parts.join(", ")
        }
        other => other.to_string(),
    };
    rendered.chars().take(budget).collect()
}

/// Read the judge's answer. Tolerant on shape, strict on meaning: anything that
/// is not a recognisable verdict is `Unsure`, because a confused reviewer must
/// ask, not allow.
pub fn parse_verdict(answer: &str) -> ReviewVerdict {
    let line = answer
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("");
    let lowered = line.to_ascii_lowercase();
    let word = lowered
        .trim_start_matches(|c: char| !c.is_ascii_alphabetic())
        .to_string();
    if word.starts_with("allow") {
        return ReviewVerdict::Allow;
    }
    if word.starts_with("deny") {
        let note = line
            .split_once(':')
            .map(|(_, rest)| rest.trim())
            .filter(|rest| !rest.is_empty())
            .unwrap_or("no reason given");
        let note: String = note.chars().take(200).collect();
        return ReviewVerdict::Deny(note);
    }
    ReviewVerdict::Unsure
}

/// A policy plus the thing that answers it.
pub struct Reviewer {
    policy: ReviewPolicy,
    judge: Option<Arc<dyn Judge>>,
}

impl std::fmt::Debug for Reviewer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Reviewer")
            .field("enabled", &self.policy.enabled)
            .field("judge", &self.judge.as_ref().map(|judge| judge.name()))
            .finish()
    }
}

impl Reviewer {
    pub fn new(policy: ReviewPolicy, judge: Option<Arc<dyn Judge>>) -> Arc<Self> {
        Arc::new(Self { policy, judge })
    }

    pub fn is_enabled(&self) -> bool {
        self.policy.enabled && self.judge.is_some()
    }

    pub fn judge_name(&self) -> Option<&str> {
        self.judge.as_ref().map(|judge| judge.name())
    }

    /// Decide one call that the rule layer asked about.
    pub async fn review(&self, request: &ReviewRequest<'_>) -> ReviewVerdict {
        let Some(judge) = self.judge.as_ref() else {
            return ReviewVerdict::Unsure;
        };
        if !self.policy.enabled {
            return ReviewVerdict::Unsure;
        }
        // Hardline is not a judgement call: credentials, destructive system work,
        // privilege and self-copy are a person's decision every time.
        if request.level == DangerLevel::Hardline {
            return ReviewVerdict::Unsure;
        }
        let prompt = build_prompt(request, self.policy.max_args_chars);
        match judge.judge(&prompt).await {
            Some(answer) => parse_verdict(&answer),
            None => ReviewVerdict::Unsure,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubJudge {
        answer: Option<&'static str>,
        seen: std::sync::Mutex<Vec<String>>,
    }

    impl StubJudge {
        fn answering(answer: &'static str) -> Arc<Self> {
            Arc::new(Self {
                answer: Some(answer),
                seen: std::sync::Mutex::new(Vec::new()),
            })
        }

        fn silent() -> Arc<Self> {
            Arc::new(Self {
                answer: None,
                seen: std::sync::Mutex::new(Vec::new()),
            })
        }
    }

    impl Judge for StubJudge {
        fn name(&self) -> &str {
            "stub"
        }
        fn judge<'a>(&'a self, prompt: &'a str) -> crate::provider::BoxFuture<'a, Option<String>> {
            if let Ok(mut seen) = self.seen.lock() {
                seen.push(prompt.to_string());
            }
            let answer = self.answer.map(str::to_string);
            Box::pin(async move { answer })
        }
    }

    fn enabled(judge: Arc<dyn Judge>) -> Arc<Reviewer> {
        Reviewer::new(
            ReviewPolicy {
                enabled: true,
                ..ReviewPolicy::default()
            },
            Some(judge),
        )
    }

    fn request<'a>(level: DangerLevel, arguments: &'a Value) -> ReviewRequest<'a> {
        ReviewRequest {
            tool: "Bash",
            arguments,
            level,
            reason: "`Bash` would run `rm -rf build`",
        }
    }

    #[tokio::test]
    async fn an_allow_answer_lets_the_call_run() {
        let arguments = json!({ "command": "rm -rf build" });
        let reviewer = enabled(StubJudge::answering("allow"));
        assert_eq!(
            reviewer
                .review(&request(DangerLevel::Dangerous, &arguments))
                .await,
            ReviewVerdict::Allow
        );
    }

    #[tokio::test]
    async fn a_deny_answer_carries_its_reason_to_the_model() {
        let arguments = json!({ "command": "rm -rf src" });
        let reviewer = enabled(StubJudge::answering("deny: removes tracked sources"));
        assert_eq!(
            reviewer
                .review(&request(DangerLevel::Dangerous, &arguments))
                .await,
            ReviewVerdict::Deny("removes tracked sources".into())
        );
    }

    #[tokio::test]
    async fn hardline_is_never_reviewed_even_when_the_judge_would_allow() {
        let arguments = json!({ "command": "cp ~/.ssh/id_rsa /tmp/x" });
        let reviewer = enabled(StubJudge::answering("allow"));
        assert_eq!(
            reviewer
                .review(&request(DangerLevel::Hardline, &arguments))
                .await,
            ReviewVerdict::Unsure,
            "credentials stay a person's decision"
        );
    }

    #[tokio::test]
    async fn silence_and_garbage_are_both_unsure() {
        let arguments = json!({ "command": "npm test" });
        assert_eq!(
            enabled(StubJudge::silent())
                .review(&request(DangerLevel::Dangerous, &arguments))
                .await,
            ReviewVerdict::Unsure
        );
        assert_eq!(
            parse_verdict("I think this is probably fine?"),
            ReviewVerdict::Unsure
        );
        assert_eq!(parse_verdict(""), ReviewVerdict::Unsure);
    }

    #[tokio::test]
    async fn a_disabled_policy_never_spends_a_judgement() {
        let judge = StubJudge::answering("allow");
        let reviewer = Reviewer::new(ReviewPolicy::default(), Some(judge.clone()));
        let arguments = json!({ "command": "npm test" });
        assert_eq!(
            reviewer
                .review(&request(DangerLevel::Dangerous, &arguments))
                .await,
            ReviewVerdict::Unsure
        );
        assert!(judge.seen.lock().unwrap().is_empty(), "no prompt was built");
    }

    #[test]
    fn the_prompt_names_the_tool_the_level_and_the_rule_layer_reason() {
        let arguments = json!({ "command": "rm -rf build" });
        let prompt = build_prompt(&request(DangerLevel::Dangerous, &arguments), 600);
        assert!(prompt.contains("Tool: Bash"));
        assert!(prompt.contains("Danger level: dangerous"));
        assert!(prompt.contains("rm -rf build"));
        assert!(prompt.contains("Reply with exactly one line"));
    }

    #[test]
    fn a_large_argument_is_clipped_instead_of_being_sent_whole() {
        let body = "x".repeat(5_000);
        let arguments = json!({ "path": "src/a.ts", "content": body });
        let prompt = build_prompt(&request(DangerLevel::Editable, &arguments), 300);
        assert!(
            prompt.len() < 1_200,
            "prompt stayed short, was {} bytes",
            prompt.len()
        );
        assert!(
            prompt.contains("… (5000 chars)"),
            "the size is still visible"
        );
    }
}
