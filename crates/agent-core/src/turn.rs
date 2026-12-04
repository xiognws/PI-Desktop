//! The turn loop.
//!
//! Upstream counterpart: `agent/conversation_loop.py` plus `turn_context.py`.
//! One *turn* is one user request; inside it the loop may take several *steps*,
//! each one provider request followed by the tool calls it asked for. The loop
//! ends when the model answers without calling a tool, when the turn is
//! cancelled, or when a caller that named a step ceiling reached it. The kernel
//! itself names none: a turn runs until the work is done.
//!
//! Responsibilities kept here on purpose:
//! * ordering of the events the renderer sees;
//! * transcript mutation (assistant message, then one result per call);
//! * pairing repair before every provider request;
//! * cancellation and any step ceiling the caller named;
//!
//! Responsibilities deliberately *not* here: retry/backoff policy, compaction,
//! prompt composition, subagents. Each arrives with its own subsystem so this
//! function stays readable.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use serde_json::Value;

use crate::budget::{BudgetDecision as RunBudgetDecision, BudgetMeter, RunBudget};
use crate::cancel::CancelToken;
use crate::compaction::{
    build_summary_request, checkpoint_message, chunk_summary_input, plan_compaction,
    reduce_summary_input, retained_tail_fallback, CompactionMode, SummaryInput,
    COMPACTION_SUMMARY_MAX_RETRIES, COMPACTION_SUMMARY_RETRY_BASE_MS, RETAINED_TAIL_NOTICE,
};
use crate::context::{estimate_context_tokens, BudgetDecision, ContextLimits, ModelLimits};
use crate::delegate::{pending_delegations, DelegationRegistry};
use crate::error::{AgentError, Result};
use crate::event::{
    tool_result_payload, AgentEvent, AgentEventEnvelope, CompactionFailure, CompactionFallback,
    CompactionReason, EventSink,
};
use crate::message::{ContentPart, Message, Role, StopReason, ToolCall, ToolResult, Usage};
use crate::provider::{
    CacheRetention, ChatRequest, Provider, ResponseAssembler, StreamEvent, ThinkingLevel,
};
use crate::session::Transcript;
use crate::tool::{ToolContext, ToolRegistry};
use crate::verify::{
    CompletionPolicy, CompletionTracker, GateVerdict, NARRATION_NUDGE, VERIFICATION_NUDGE,
};

#[derive(Debug, Clone)]
pub struct TurnConfig {
    pub model: String,
    pub system: Option<String>,
    /// Provider requests per turn. `None` — the default — is no ceiling: the turn
    /// ends when the model stops calling tools, when the user stops it, or when
    /// the provider fails.
    ///
    /// A ceiling stays available to a caller that genuinely has one (the
    /// background review, a bounded probe, an explicit `stepBudget`), but it is
    /// never imposed on the conversation. A working turn cut off at an arbitrary
    /// count loses the work it was about to finish, and that count says nothing
    /// about whether the work was worth doing.
    pub max_steps: Option<usize>,
    /// Refuse the worker's tools on this turn until a delegate has reported.
    ///
    /// Set for a smart-mode turn the host routed to the orchestrating half when a
    /// worker model resolved. The pair only saves anything if the mechanical work
    /// runs on the cheap half, and asking for that in the prompt alone was
    /// measured to lose: three turns, 87 tool calls, zero `Task` calls. A refusal
    /// is a tool error the model reads, so "you did the work yourself" is visible
    /// inside the turn instead of being discovered afterwards.
    pub delegate_mechanical: bool,
    pub temperature: Option<f32>,
    pub max_output_tokens: Option<u32>,
    pub thinking: ThinkingLevel,
    /// Retry a transient provider failure without a budget.
    ///
    /// A session that opts in keeps waiting through an outage instead of ending
    /// the turn; the default is bounded, because a turn that never gives up is
    /// indistinguishable from a hung app.
    pub infinite_provider_retry: bool,
    /// How many times a response cut mid-stream is re-requested.
    ///
    /// A user-facing turn retries: the person is waiting, and re-sending the same
    /// request is the whole recovery. A background pass that retries its own run —
    /// the skill review does — sets this to zero, because the two budgets multiply:
    /// one cut would then cost ten requests for a review the reference says is worth
    /// exactly one retry.
    pub truncated_retries: u32,
    /// Whether the main-line request asks the provider to cache its prefix.
    pub cache: CacheRetention,
    /// The model's price, when the catalog has one. `None` reports tokens and no
    /// money — the honest answer for a model nobody priced.
    pub price: Option<crate::pricing::ModelPrice>,
    /// JSON Schema the final answer must satisfy (ADR 0427). `None` — the default —
    /// means the caller reads prose and nothing is validated.
    pub output_schema: Option<serde_json::Value>,
}

impl TurnConfig {
    pub fn new(model: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            system: None,
            max_steps: None,
            delegate_mechanical: false,
            temperature: None,
            max_output_tokens: None,
            thinking: ThinkingLevel::Off,
            infinite_provider_retry: false,
            truncated_retries: crate::retry::TRUNCATED_MAX_RETRIES,
            cache: CacheRetention::default(),
            price: None,
            output_schema: None,
        }
    }
}

/// The tools the orchestrating half keeps while the pair is split.
///
/// Everything else belongs to the worker: reading, searching, editing, running
/// commands and tests, fetching a page. Planning, asking the user and the
/// delegation verbs themselves stay with the orchestrator — delegating a
/// `TodoWrite` costs a worker turn and decides nothing.
pub const ORCHESTRATOR_TOOLS: &[&str] = &["TodoWrite", "ToolSearch", "Skill", "memory", "asktool"];

/// Whether `name` is one the orchestrating half may call itself.
///
/// The delegation verbs are `Task`, `TaskWait`, `TaskStop` and whatever else the
/// host names in that family, so the prefix is matched rather than listed: a host
/// that adds a fourth verb must not be read as "not a delegation".
pub fn keeps_with_orchestrator(name: &str) -> bool {
    let lowered = name.to_ascii_lowercase();
    lowered.starts_with("task")
        || ORCHESTRATOR_TOOLS
            .iter()
            .any(|tool| tool.eq_ignore_ascii_case(name))
}

/// What the model reads when it reaches for a worker's tool itself.
pub fn delegation_refusal(name: &str) -> String {
    format!(
        "Refused: `{name}` is the worker half's job on this turn. Dispatch the step          with `Task` and omit `model` — that runs it on the pair's worker, which is          what this half exists for. Read the report it sends back, then start the          next step. Worker tools are open to you again only after a report has          arrived, and only for the remainder a report leaves behind."
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct TurnOutcome {
    /// Messages this turn added to the transcript, in order.
    pub message_ids: Vec<String>,
    pub usage: Usage,
    pub steps: usize,
    /// Tool calls this turn executed. The background skill review is gated on
    /// this: a turn that only talked taught nothing worth a completion.
    pub tool_calls: usize,
    pub stop_reason: StopReason,
    /// The turn ended at a boundary the user asked for (`agent.stop`), not
    /// because the model finished. `stop_reason` still reports what the last
    /// assistant message said — usually `ToolUse` — so this flag is what tells a
    /// graceful stop apart from a completed answer, and from a failed turn
    /// (`Err`), which is what `agent.abort` produces.
    pub graceful_stop: bool,
}

/// Where a running turn looks for messages the user sent while it was working.
/// The sidecar owns the queue; the loop only drains it, which keeps the loop
/// free of RPC concerns and testable with a plain vector.
pub use crate::steering::SteeringSource;

/// The ambient state one turn runs under: what to ask the provider for and how
/// the caller stops it. They travel together through compaction, which needs
/// both and nothing else from the turn.
pub struct TurnRun<'a> {
    pub config: &'a TurnConfig,
    pub cancel: &'a CancelToken,
    /// This turn's own user row: the newest message when the turn started.
    ///
    /// A checkpoint rewrites the history before it and must leave it alone — the
    /// reference estimates the budget with the pending message appended but its
    /// `runCompaction` never sees it, because it is a local and only joins the
    /// transcript after the request. Without that split, a prompt that is itself over
    /// the trigger gets summarized before it is ever sent. `None` for a compaction
    /// that runs between turns, where there is no pending prompt.
    pub pending_user: Option<&'a str>,
}

/// The strong half of a smart-mode pair, and the evidence that hands over.
///
/// A cheap turn starts on the session's provider and keeps going on it until the
/// work itself argues otherwise: repeated tool failures, or a spent step budget.
/// The hand-over reuses the transcript — the delegate machinery's fallback does
/// the same for its own model — so nothing is replayed except the one request the
/// next step was going to make anyway.
#[derive(Clone)]
pub struct EscalationTarget {
    /// Where the turn continues.
    pub provider: Arc<dyn Provider>,
    pub model: String,
    /// Context facts of the strong model: the window the rest of the turn
    /// compacts against after a hand-over.
    pub limits: Option<ModelLimits>,
    /// Consecutive tool failures that end the cheap attempt.
    pub after_tool_errors: usize,
    /// Tool failures in the whole attempt, consecutive or not.
    ///
    /// The consecutive count resets on every success, so a turn that fails one call in
    /// five never reaches it: a live turn recorded 135 failures that way and never
    /// handed over.
    pub after_total_tool_errors: usize,
    /// Steps the cheap attempt may spend at all before it hands over.
    pub after_steps: usize,
    /// Share of the step budget after which the cheap attempt ends.
    pub after_budget_used: f32,
}

/// Content a killed or unreachable child leaves in its result.
///
/// These are the environment refusing to finish in time: `exec::run` appends
/// `[timed out, the child was killed]`, and the host bridge answers an unanswered call
/// with ``host call `x` timed out after N ms``. Neither is a mistake in the call the
/// model wrote, so neither is evidence that the cheap model cannot do the work.
const ENVIRONMENT_FAILURE_MARKERS: [&str; 2] =
    ["[timed out, the child was killed]", "timed out after"];

/// Whether a failed call is evidence the model is struggling, rather than the machine.
///
/// Counted by the hand-over brake. A killed child would otherwise end a cheap turn that
/// was doing exactly what it was told: rebuilding a project takes minutes, and two of
/// those in a row is a normal turn, not a stuck one.
fn failure_is_model_quality(result: &ToolResult) -> bool {
    if !result.is_error {
        return false;
    }
    !ENVIRONMENT_FAILURE_MARKERS
        .iter()
        .any(|marker| result.content.contains(marker))
}

impl EscalationTarget {
    /// Why this turn should hand over now, if it should.
    ///
    /// `None` keeps the turn where it is. The two reasons are named so the log
    /// line says which evidence fired rather than only that something did.
    pub fn trigger(
        &self,
        consecutive_tool_errors: usize,
        total_tool_errors: usize,
        step: usize,
        max_steps: Option<usize>,
    ) -> Option<&'static str> {
        if self.after_tool_errors > 0 && consecutive_tool_errors >= self.after_tool_errors {
            return Some("tool-errors");
        }
        // A turn that keeps failing with successes in between is stuck too, and this
        // count cannot be reset by an unrelated call that happened to work.
        if self.after_total_tool_errors > 0 && total_tool_errors >= self.after_total_tool_errors {
            return Some("tool-errors-total");
        }
        // The absolute ceiling: past it the "cheap" attempt is no longer cheap, so the
        // turn continues on the strong half with the transcript it already has.
        if self.after_steps > 0 && step >= self.after_steps {
            return Some("steps");
        }
        // A turn with no ceiling has no share of one to measure, so this signal
        // cannot fire; the hand-over still happens on repeated tool failures.
        if self.after_budget_used > 0.0 {
            if let Some(max_steps) = max_steps.filter(|limit| *limit > 0) {
                let used = step as f32 / max_steps as f32;
                if used >= self.after_budget_used {
                    return Some("budget");
                }
            }
        }
        None
    }
}

pub struct TurnEngine {
    provider: Arc<dyn Provider>,
    tools: Arc<ToolRegistry>,
    sink: Arc<dyn EventSink>,
    steering: Option<Arc<dyn SteeringSource>>,
    /// Context budget for the model this turn targets. Without it the loop
    /// never compacts: a caller that does not know the window cannot be told
    /// its request was too large.
    model_limits: Option<ModelLimits>,
    /// Durable memories relevant to this turn's prompt. Prepended to the user
    /// message while a request is built, never written into the transcript: the
    /// row the UI shows stays exactly what the user typed.
    memory_prefix: Option<String>,
    /// The session's delegations. When set, a delegate that is still working (or
    /// whose report nobody read yet) keeps the turn open until its report has
    /// been handed to the model.
    delegations: Option<Arc<DelegationRegistry>>,
    /// What this turn may spend. A `None` meter means the loop has no ceiling of
    /// its own and only the step budget applies.
    budget: Option<std::sync::Mutex<BudgetMeter>>,
    /// The definition-of-done gate: a turn that changed files without a check
    /// since is sent back once before it may report success.
    completion: Option<CompletionPolicy>,
    /// Repeat suppression: an identical read inside one turn reuses its earlier
    /// result instead of paying for it twice.
    repeats: Option<crate::tool_use::RepeatPolicy>,
    /// Run a step's independent calls concurrently. Off by default: a host that
    /// approves calls one by one wants them one at a time, and a log read in call
    /// order is easier to follow.
    parallel_tool_calls: bool,
    /// Which declarations each request carries, and which of them the model has
    /// activated. `None` declares the whole registry, which is what the
    /// self-check, the compaction turn and a subagent want: none of them is in
    /// the on-demand business.
    activation: Option<Arc<crate::tool_activation::ToolActivation>>,
    /// Trusted extensions listening to this turn. `None` — the default — leaves
    /// the loop byte-identical to the turn that had no extensions at all.
    extensions: Option<crate::extensions::ExtensionHost>,
    /// Where a smart-mode cheap turn hands over. `None` — the default — keeps
    /// the turn on one provider from its first step to its last.
    escalation: Option<EscalationTarget>,
    /// Where a compaction's durable record goes. The engine cannot write to the
    /// host itself — the bridge belongs to the sidecar — so it appends here and
    /// the turn's owner drains it after `run_turn`.
    compaction_log: Option<Arc<std::sync::Mutex<Vec<crate::compaction::CompactionOutcome>>>>,
}

impl TurnEngine {
    pub fn new(
        provider: Arc<dyn Provider>,
        tools: Arc<ToolRegistry>,
        sink: Arc<dyn EventSink>,
    ) -> Self {
        Self {
            provider,
            tools,
            sink,
            steering: None,
            model_limits: None,
            memory_prefix: None,
            delegations: None,
            budget: None,
            completion: None,
            repeats: None,
            parallel_tool_calls: false,
            activation: None,
            extensions: None,
            escalation: None,
            compaction_log: None,
        }
    }

    /// Declare only the core tools plus whatever this session has activated.
    ///
    /// The declarations are re-read on every step, not once per turn: the model
    /// activates a tool mid-turn with `ToolSearch`, and the next request in the
    /// same turn has to carry it or the activation did nothing.
    pub fn with_tool_activation(
        mut self,
        activation: Arc<crate::tool_activation::ToolActivation>,
    ) -> Self {
        self.activation = Some(activation);
        self
    }

    /// Record every compaction this turn performs.
    ///
    /// The durable write stays on the sidecar's side of the bridge (the same
    /// path that journals the system prompt), so the engine only collects the
    /// outcomes and its owner drains them once the turn is over.
    pub fn with_compaction_log(
        mut self,
        log: Arc<std::sync::Mutex<Vec<crate::compaction::CompactionOutcome>>>,
    ) -> Self {
        self.compaction_log = Some(log);
        self
    }

    /// Attach the queue a steer lands in. Without it the turn ignores steering
    /// entirely, which is what the self-check and the loop tests want.
    pub fn with_steering(mut self, source: Arc<dyn SteeringSource>) -> Self {
        self.steering = Some(source);
        self
    }

    /// Let this session's trusted extensions watch the turn.
    ///
    /// An extension may block one call (`tool_call`), replace one result
    /// (`tool_result`) and rewrite one request's messages (`context`); the other
    /// events it hears are notifications. Every one of them degrades to "no
    /// change" — see [`crate::extensions`] — so a broken extension cannot fail a
    /// turn, only miss its own hook.
    pub fn with_extensions(mut self, extensions: crate::extensions::ExtensionHost) -> Self {
        self.extensions = Some(extensions);
        self
    }

    /// Attach the model's context facts, which enables automatic compaction.
    pub fn with_model_limits(mut self, limits: ModelLimits) -> Self {
        self.model_limits = Some(limits);
        self
    }

    /// Let a cheap turn continue on the strong model when it gets stuck.
    pub fn with_escalation(mut self, target: EscalationTarget) -> Self {
        self.escalation = Some(target);
        self
    }

    /// Attach the recalled memory block for this turn.
    pub fn with_memory_prefix(mut self, prefix: Option<String>) -> Self {
        self.memory_prefix = prefix;
        self
    }

    /// Attach the session's delegations, which lets a settled report resume the
    /// turn instead of waiting for the model to ask.
    pub fn with_delegations(mut self, delegations: Arc<DelegationRegistry>) -> Self {
        self.delegations = Some(delegations);
        self
    }

    /// Give this turn a spending ceiling. The warning at
    /// [`crate::budget::RunBudget::warn_at`] reaches the model as a steer, so it
    /// can wrap up instead of being cut off; the ceiling itself ends the turn.
    pub fn with_budget(mut self, budget: RunBudget) -> Self {
        self.budget = Some(std::sync::Mutex::new(BudgetMeter::new(budget)));
        self
    }

    /// Require a check after the last change before the turn may call itself done.
    pub fn with_completion(mut self, completion: CompletionPolicy) -> Self {
        self.completion = Some(completion);
        self
    }

    /// Reuse the earlier answer when the model repeats an identical read.
    pub fn with_repeat_suppression(mut self, policy: crate::tool_use::RepeatPolicy) -> Self {
        self.repeats = Some(policy);
        self
    }

    /// Run a step's independent calls concurrently.
    pub fn with_parallel_tool_calls(mut self, parallel: bool) -> Self {
        self.parallel_tool_calls = parallel;
        self
    }

    /// What the turn has spent so far, for a status panel.
    pub fn budget_summary(&self) -> Option<String> {
        self.budget
            .as_ref()
            .and_then(|meter| meter.lock().ok().map(|meter| meter.summary()))
    }

    fn emit(&self, session_id: &str, turn_id: &str, event: AgentEvent) {
        self.sink
            .emit(AgentEventEnvelope::new(session_id, turn_id, event));
    }

    pub async fn run_turn(
        &self,
        session_id: &str,
        turn_id: &str,
        transcript: &mut Transcript,
        config: &TurnConfig,
        cancel: CancelToken,
    ) -> Result<TurnOutcome> {
        self.emit(session_id, turn_id, AgentEvent::AgentStart);
        if let Some(extensions) = &self.extensions {
            extensions.notify("agent_start").await;
        }

        let repaired = transcript.repair_tool_pairs();
        if repaired.repaired_anything() {
            tracing::debug!(
                target: "agent_core::turn",
                synthesized = repaired.synthesized_results,
                orphan = repaired.dropped_orphan_results,
                duplicate = repaired.dropped_duplicate_results,
                "repaired tool pairing before the request"
            );
        }

        self.emit(session_id, turn_id, AgentEvent::TurnStart);

        // This turn's own user row is the newest message at entry: the prompt handler
        // pushes it before calling `run_turn`. Compaction must not consume it — the
        // reference estimates the budget with the pending message appended
        // (`automaticCompactionNeeded([incomingUserMessage])`) but its `runCompaction`
        // only rewrites the history before it, and the pending row never enters the
        // transcript at all. Without this, a prompt that was itself over the trigger —
        // a long document pasted into the composer — was summarized before it was ever
        // sent, and the model answered that it never received the document.
        let pending_user_id = transcript
            .messages()
            .last()
            .filter(|message| message.role == Role::User)
            .map(|message| message.id.clone());

        let mut total_usage = Usage::default();
        // The turn's price, when the catalog has one: every step's usage is priced
        // with the same table and folded here (ADR 0419).
        let mut total_cost: Option<crate::pricing::UsageCost> = None;
        let mut tool_calls = 0usize;
        let mut added_ids: Vec<String> = Vec::new();
        let mut stop_reason: Option<StopReason> = None;
        let mut graceful_stop = false;
        let mut steps_taken = 0usize;
        // pi's turn index for extension handlers: one per provider request, 1-based
        // (`extensionTurnIndex` in `packages/agent-runtime/src/runtime.ts`).
        let mut extension_turns = 0usize;
        // The definition-of-done tracker and the repeat cache live for exactly one
        // turn: both are about "what did this turn already do", and carrying either
        // across turns would be a cache with no expiry.
        let mut completion = self
            .completion
            .clone()
            .map(|policy| (policy, CompletionTracker::new()));
        let mut repeats = self.repeats.clone().map(crate::tool_use::RepeatGuard::new);
        // What the rest of this turn runs on. It starts as the engine's own
        // target and may be replaced exactly once, by the escalation target.
        let mut active_provider = self.provider.clone();
        let mut active_model = config.model.clone();
        let mut active_limits = self.model_limits;
        let mut escalated = false;
        let mut consecutive_tool_errors: usize = 0;
        let mut total_tool_errors: usize = 0;
        // Failures the machine caused (a killed child, an unanswered host call). Reported
        // so "the brake never fired" stays distinguishable from "the turn never failed".
        let mut environment_failures: usize = 0;
        // Whether a delegate has reported in this turn, which is what reopens the
        // worker's tools to the orchestrating half.
        let mut delegate_reported = false;
        // How many times this turn was sent back for an answer that did not match
        // the request's schema (ADR 0427).
        let mut schema_retries: usize = 0;

        // The ceiling this turn was given, if any. `None` is an unbounded turn:
        // the loop ends when the model answers without a tool call, when the user
        // stops it, or when a provider or tool failure ends it — never on a count
        // of steps.
        let step_ceiling = config.max_steps.unwrap_or(usize::MAX);
        for step in 0..step_ceiling {
            steps_taken += 1;
            if cancel.is_cancelled() {
                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::Error {
                        code: AgentError::Cancelled.code().into(),
                        message: AgentError::Cancelled.to_string(),
                    },
                );
                return Err(AgentError::Cancelled);
            }

            // A steer the user sent while this turn was working becomes an
            // ordinary user row on the next step: the model sees it in the
            // request that follows, and the transcript keeps the order it was
            // typed in.
            if let Some(meter) = &self.budget {
                let decision = meter.lock().expect("budget meter poisoned").note_step();
                match decision {
                    RunBudgetDecision::Continue => {}
                    // The warning reaches the model for the rest of the turn but is
                    // not persisted: it is the harness talking, and a persisted user
                    // row is drawn as something the user typed. Same rule as the
                    // verification nudge below.
                    RunBudgetDecision::Wrap { used, limit } => {
                        transcript.push(Message::user_text(format!(
                            "[run budget] {used} of {limit} tokens used for this turn. Finish the current step and report; do not start new work."
                        )));
                    }
                    RunBudgetDecision::Exhausted {
                        used,
                        limit,
                        reason,
                    } => {
                        let error = AgentError::Budget(format!(
                            "{used} of {limit} {} used",
                            reason.as_str()
                        ));
                        self.emit(
                            session_id,
                            turn_id,
                            AgentEvent::Error {
                                code: error.code().into(),
                                message: error.to_string(),
                            },
                        );
                        return Err(error);
                    }
                }
                self.emit_budget_status(session_id, turn_id, meter);
            }

            if let Some(steering) = &self.steering {
                for message in steering.drain() {
                    added_ids.push(message.id.clone());
                    transcript.push(message.clone());
                    self.emit(session_id, turn_id, AgentEvent::MessageEnd { message });
                }
            }

            // Compaction gate: a request at or above the hard boundary must not
            // be issued, and a session at the trigger compacts before it grows
            // further. Both run here, between steps, never on a background path.
            // The hand-over, checked before this step spends anything: a stale
            // cheap attempt must not pay for another request. Once only, so a
            // strong model that also struggles ends the turn instead of looping.
            if let (Some(target), false) = (self.escalation.as_ref(), escalated) {
                if let Some(reason) = target.trigger(
                    consecutive_tool_errors,
                    total_tool_errors,
                    step,
                    config.max_steps,
                ) {
                    tracing::warn!(
                        target: "agent_core::turn",
                        from = %active_model,
                        to = %target.model,
                        reason,
                        step,
                        "smart-mode turn escalated"
                    );
                    active_provider = target.provider.clone();
                    active_model = target.model.clone();
                    active_limits = target.limits;
                    escalated = true;
                    // The failures that caused the hand-over belong to the other
                    // model's attempt; the strong one starts with a clean count.
                    consecutive_tool_errors = 0;
                    total_tool_errors = 0;
                }
            }

            if let Some(model_limits) = active_limits {
                let limits = ContextLimits::for_model(model_limits);
                // Once per step, cheap, and it answers the question a cost
                // investigation starts with: what window is this turn actually
                // planning against, and when will it compact?
                tracing::info!(
                    target: "agent_core::turn",
                    window = limits.window,
                    hard_limit = limits.hard_limit,
                    trigger = limits.trigger,
                    compaction_enabled = limits.compaction_enabled,
                    "context limits for this step"
                );
                // Age first, then decide. A single oversized tool result is often the
                // whole overrun, and a summary cannot shrink it: the same bytes come
                // back on the next step and trigger another compaction, which is how a
                // turn ends up at `STEP_LIMIT` after five pointless summaries.
                let pre_aged = crate::aging::age_tool_results(
                    transcript.messages(),
                    Some(&limits),
                    crate::aging::ToolResultAging::default(),
                );
                let decision = limits.decide(estimate_context_tokens(&pre_aged.messages).tokens);
                if decision != BudgetDecision::Proceed {
                    // With the user's compaction switch off, the hard boundary is
                    // a refusal, not a summary trigger: the reference stops the
                    // turn here (`CONTEXT_TOO_LARGE`, thrown from
                    // `prepareNextTurn` in `packages/agent-runtime/src/runtime.ts`)
                    // rather than spending a checkpoint on a session whose owner
                    // asked for no checkpoints. Continuing would issue exactly the
                    // over-budget request this boundary exists to prevent.
                    if !limits.compaction_enabled && decision == BudgetDecision::Overflow {
                        let error = AgentError::ContextTooLarge;
                        self.emit(
                            session_id,
                            turn_id,
                            AgentEvent::Error {
                                code: error.code().into(),
                                message: error.to_string(),
                            },
                        );
                        return Err(error);
                    }
                    let reason = match decision {
                        BudgetDecision::Overflow => CompactionReason::Overflow,
                        _ => CompactionReason::Threshold,
                    };
                    self.compact(
                        session_id,
                        turn_id,
                        transcript,
                        &limits,
                        reason,
                        TurnRun {
                            config,
                            cancel: &cancel,
                            pending_user: pending_user_id.as_deref(),
                        },
                    )
                    .await?;

                    // A checkpoint cannot make the request smaller than the prompt
                    // itself. When this turn's own row is still at or over the hard
                    // boundary afterwards — the prompt alone can be, or its summary
                    // plus a retained tail can — the request is refused instead of
                    // sent, which is what the reference does with its post-compaction
                    // `automaticCompactionWouldExceedHardLimit([incomingUserMessage])`
                    // and `CONTEXT_TOO_LARGE`. Sending it produces a provider error the
                    // user reads as a broken model rather than an oversized prompt.
                    let after_compaction = estimate_context_tokens(transcript.messages()).tokens;
                    if limits.decide(after_compaction) == BudgetDecision::Overflow {
                        let error = AgentError::ContextTooLarge;
                        self.emit(
                            session_id,
                            turn_id,
                            AgentEvent::Error {
                                code: error.code().into(),
                                message: error.to_string(),
                            },
                        );
                        return Err(error);
                    }
                }
            }

            let messages = match &self.memory_prefix {
                Some(prefix) => {
                    crate::memory_context::prepend_to_last_user(transcript.messages(), prefix)
                }
                None => transcript.messages().to_vec(),
            };
            // Old tool output is the bulk of a long session's history. It is aged
            // in the request only: the transcript keeps every byte, and a request
            // with room in the window is sent untouched so the cached prefix holds.
            let aging_limits = active_limits.map(ContextLimits::for_model);
            let aged = crate::aging::age_tool_results(
                &messages,
                aging_limits.as_ref(),
                crate::aging::ToolResultAging::default(),
            );
            if aged.changed() {
                tracing::debug!(
                    target: "agent_core::turn",
                    aged = aged.aged,
                    chars_elided = aged.chars_elided,
                    "aged old tool output for this request"
                );
            }
            // `turn_start` / `context`: pi's turn is one response plus the tools it
            // asked for, so the extension's turn boundary is this request. The
            // context hook may rewrite the messages of *this* request only — the
            // transcript keeps every byte the model already saw.
            let mut request_messages = aged.messages;
            if let Some(extensions) = &self.extensions {
                extension_turns += 1;
                extensions.turn_start(extension_turns).await;
                if let Some(replaced) = extensions.context(&request_messages).await {
                    request_messages = replaced;
                }
            }
            let mut request = ChatRequest::new(&active_model, request_messages);
            request.system = config.system.clone();
            // One conversation, one cache-routing name. The session id is stable across
            // every step of every turn, which is exactly the scope a prefix cache has.
            request.cache_key = Some(session_id.to_string());
            // Re-read every step: `ToolSearch` changes this set mid-turn.
            request.tools = match &self.activation {
                Some(activation) => activation.declared(),
                None => self.tools.specs(),
            };
            request.temperature = config.temperature;
            request.max_output_tokens = config.max_output_tokens;
            request.thinking = config.thinking;
            request.cache = config.cache;
            // What this step actually costs, itemised. A "trivial" task once measured
            // 177k prompt tokens over eleven steps and nothing on the wire said where
            // it went: the per-step floor is the system prompt, and a jump is either a
            // large message or a wider tool set. Both are counts, not guesses.
            if tracing::enabled!(target: "agent_core::turn", tracing::Level::INFO) {
                let messages_chars = serde_json::to_string(&request.messages)
                    .map(|text| text.chars().count())
                    .unwrap_or(0);
                let tools_chars = serde_json::to_string(&request.tools)
                    .map(|text| text.chars().count())
                    .unwrap_or(0);
                let system_chars = request
                    .system
                    .as_ref()
                    .map(|text| text.chars().count())
                    .unwrap_or(0);
                tracing::info!(
                    target: "agent_core::turn",
                    messages = request.messages.len(),
                    messages_chars,
                    tools = request.tools.len(),
                    tools_chars,
                    system_chars,
                    approx_tokens = (messages_chars + tools_chars + system_chars) / 4,
                    "request composition for this step"
                );
            }
            // A transient provider failure is not the end of the turn. Quota,
            // auth, a malformed request and a cancellation are terminal; a 502,
            // a dropped socket and a 429 are not, and re-sending the same request
            // is the whole recovery.
            let mut rate_limit_attempts: u32 = 0;
            let mut transient_attempts: u32 = 0;
            let mut truncated_attempts: u32 = 0;
            let assembled = loop {
                match self
                    .run_step(
                        session_id,
                        turn_id,
                        request.clone(),
                        &cancel,
                        &active_provider,
                    )
                    .await
                {
                    Ok(assembled) => break assembled,
                    Err(error) => {
                        let Some(budget) = crate::retry::budget_for(&error) else {
                            self.emit(
                                session_id,
                                turn_id,
                                AgentEvent::Error {
                                    code: error.code().into(),
                                    message: error.to_string(),
                                },
                            );
                            return Err(error);
                        };
                        // A cut stream leaves nothing behind, so record what the request
                        // looked like: the next occurrence can then be compared instead of
                        // guessed at.
                        tracing::warn!(
                            target: "agent_core::turn",
                            code = error.code(),
                            messages = request.messages.len() as u64,
                            tools = request.tools.len() as u64,
                            system_chars = request.system.as_ref().map(|text| text.chars().count() as u64).unwrap_or(0),
                            max_output_tokens = request.max_output_tokens.unwrap_or(0),
                            "provider request failed"
                        );
                        let used = match budget {
                            crate::retry::RetryBudget::RateLimit => &mut rate_limit_attempts,
                            crate::retry::RetryBudget::Transient => &mut transient_attempts,
                            crate::retry::RetryBudget::Truncated => &mut truncated_attempts,
                        };
                        let limit = match budget {
                            crate::retry::RetryBudget::Truncated => config.truncated_retries,
                            _ => budget.max_retries(),
                        };
                        if !config.infinite_provider_retry && *used >= limit {
                            self.emit(
                                session_id,
                                turn_id,
                                AgentEvent::Error {
                                    code: error.code().into(),
                                    message: error.to_string(),
                                },
                            );
                            return Err(error);
                        }
                        *used += 1;
                        let retry_after = match &error {
                            AgentError::Provider { retry_after_ms, .. } => *retry_after_ms,
                            _ => None,
                        };
                        let wait = crate::retry::delay_ms(budget, *used, retry_after, jitter());
                        tracing::debug!(
                            target: "agent_core::turn",
                            attempt = *used,
                            budget = ?budget,
                            wait_ms = wait,
                            %error,
                            "retrying the provider request"
                        );
                        tokio::select! {
                            biased;
                            _ = cancel.cancelled() => {
                                self.emit(
                                    session_id,
                                    turn_id,
                                    AgentEvent::Error {
                                        code: AgentError::Cancelled.code().into(),
                                        message: AgentError::Cancelled.to_string(),
                                    },
                                );
                                return Err(AgentError::Cancelled);
                            }
                            _ = tokio::time::sleep(std::time::Duration::from_millis(wait)) => {}
                        }
                    }
                }
            };
            // Price the step as soon as it arrives: the branches below `break`
            // out of the loop on the final step, and that step is where most of
            // the output tokens — and therefore most of the money — are.
            let step_cost = config.price.map(|price| price.cost_of(&assembled.usage));
            if let Some(cost) = step_cost {
                match total_cost.as_mut() {
                    Some(total) => total.merge(&cost),
                    None => total_cost = Some(cost),
                }
            }

            total_usage.merge(&assembled.usage);
            transcript.push(assembled.message.clone());
            added_ids.push(assembled.message.id.clone());
            // The ceiling is checked against what the provider *reported*, not an
            // estimate: the budget guards money, and money is billed by tokens.
            if let Some(meter) = &self.budget {
                let decision = meter
                    .lock()
                    .expect("budget meter poisoned")
                    .observe(&assembled.usage);
                if let RunBudgetDecision::Exhausted {
                    used,
                    limit,
                    reason,
                } = decision
                {
                    let error =
                        AgentError::Budget(format!("{used} of {limit} {} used", reason.as_str()));
                    self.emit(
                        session_id,
                        turn_id,
                        AgentEvent::Error {
                            code: error.code().into(),
                            message: error.to_string(),
                        },
                    );
                    return Err(error);
                }
                self.emit_budget_status(session_id, turn_id, meter);
            }

            let calls = assembled.message.tool_calls();
            if calls.is_empty() {
                // The model answered, but a delegate it started is still working
                // — or settled with a report nobody read. Keeping the turn open
                // is the difference between "the report arrives" and "the user
                // has to ask for it again" (ADR 0089 / D328).
                if self
                    .resume_after_delegations(
                        session_id,
                        turn_id,
                        transcript,
                        &cancel,
                        &mut added_ids,
                    )
                    .await?
                {
                    continue;
                }
                // Definition of done: a turn that changed files and has not run a
                // check since is sent back once. The gate fires at most once, so a
                // model that still refuses ends the turn instead of looping.
                if let Some((policy, tracker)) = completion.as_mut() {
                    // Two corrections, one seam. Verification asks whether "done" is
                    // proven; narration asks whether the model finished at all — a
                    // turn that ends on "let me run the tests:" with no call after it
                    // leaves the session idle, which reads to the user as a message
                    // that went nowhere.
                    let announcement = assembled.message.text();
                    let verdict = match tracker.verdict(policy) {
                        GateVerdict::Nudge { reason } => GateVerdict::Nudge { reason },
                        _ => tracker.narration_verdict(&announcement, policy),
                    };
                    match verdict {
                        GateVerdict::Nudge { reason } => {
                            tracker.mark_nudged();
                            tracing::debug!(
                                target: "agent_core::turn",
                                %reason,
                                "sending the turn back for verification"
                            );
                            // Delivered to the model, not persisted: this is the harness
                            // talking ("you changed files and have not run a check"), and
                            // every persisted user row is drawn as a bubble the user is
                            // assumed to have typed — which is how this sentence ended up
                            // in the middle of someone's conversation. It stays in the
                            // transcript for the rest of the turn, which is all the next
                            // step reads, and it is not part of the history a resumed
                            // session restores.
                            transcript.push(Message::user_text(VERIFICATION_NUDGE));
                            continue;
                        }
                        GateVerdict::Narration { reason } => {
                            tracing::debug!(
                                target: "agent_core::turn",
                                %reason,
                                "sending the turn back to do what it announced"
                            );
                            // Same rule as the verification nudge: harness speech,
                            // visible for the rest of this turn, never persisted as a
                            // user row.
                            transcript.push(Message::user_text(NARRATION_NUDGE));
                            continue;
                        }
                        GateVerdict::Allow => {}
                    }
                }
                // A schema-constrained answer that does not match is sent back
                // once, with the paths that failed (ADR 0427). Same shape as the
                // verification nudge: harness speech in the transcript for the rest
                // of this turn, and a bounded number of attempts.
                if let Some(schema) = config.output_schema.as_ref() {
                    if schema_retries < crate::structured::SCHEMA_RETRY_LIMIT {
                        if let Some(text) = assistant_text(transcript) {
                            let verdict = crate::structured::validate(schema, &text);
                            if !verdict.ok {
                                schema_retries += 1;
                                transcript.push(Message::user_text(
                                    crate::structured::retry_nudge(
                                        &verdict.errors,
                                        &verdict.unsupported,
                                    ),
                                ));
                                continue;
                            }
                        }
                    }
                }
                if let Some(extensions) = &self.extensions {
                    extensions
                        .turn_end(extension_turns, Some(&assembled.message), &[])
                        .await;
                }
                stop_reason = Some(assembled.stop_reason);
                break;
            }

            self.emit(
                session_id,
                turn_id,
                AgentEvent::Usage {
                    usage: assembled.usage,
                    cost: step_cost,
                },
            );

            let step_calls: Vec<ToolCall> = calls.into_iter().cloned().collect();
            for call in &step_calls {
                if let Some((policy, tracker)) = completion.as_mut() {
                    let policy = policy.clone();
                    tracker.record(&call.name, &call.arguments, &policy);
                }
                tool_calls += 1;
                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::ToolStart {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        arguments: call.arguments.clone(),
                    },
                );
            }

            // Smart mode's split, enforced rather than requested: until a report
            // has come back, the orchestrating half may not run the worker's tools
            // itself. The refusal is a tool result, so the model reads it inside the
            // turn instead of the user discovering afterwards that the cheap half
            // was never used.
            let gate_delegation = config.delegate_mechanical && !delegate_reported;
            let mut gate_indices: BTreeSet<usize> = BTreeSet::new();
            let mut gate_refusals: BTreeMap<usize, ToolResult> = BTreeMap::new();
            let mut runnable: Vec<ToolCall> = Vec::with_capacity(step_calls.len());
            for (index, call) in step_calls.iter().enumerate() {
                if gate_delegation && !keeps_with_orchestrator(&call.name) {
                    gate_indices.insert(index);
                    gate_refusals.insert(
                        index,
                        ToolResult {
                            call_id: call.id.clone(),
                            name: call.name.clone(),
                            content: delegation_refusal(&call.name),
                            is_error: true,
                            truncated: false,
                        },
                    );
                } else {
                    runnable.push(call.clone());
                }
            }

            if !gate_refusals.is_empty() {
                // One line per step, not per call: the evidence that the split was
                // enforced is this log, and a turn that refuses five tools at once
                // is still one refusal.
                tracing::info!(
                    target: "agent_core::turn",
                    step,
                    tools = ?gate_refusals
                        .values()
                        .map(|refusal| refusal.name.as_str())
                        .collect::<Vec<_>>(),
                    "smart-mode delegation gate refused the worker's tools"
                );
            }

            // The calls of one step were asked for together, so they run together
            // when the caller allowed it, and the results are recorded in call order
            // either way. A repeated read is answered from this turn's cache.
            let results = self
                .run_step_calls(session_id, turn_id, &runnable, &cancel, repeats.as_mut())
                .await;
            // A refusal answers for a call that never ran, so the executed results
            // and the refusals are merged back into call order here: the model must
            // see its own step answered tool by tool.
            let mut executed = results.0.into_iter().zip(results.1);
            let mut refusals = gate_refusals;
            let results: Vec<(ToolResult, Option<Value>)> = (0..step_calls.len())
                .map(|index| match refusals.remove(&index) {
                    Some(refusal) => (refusal, None),
                    None => executed
                        .next()
                        .expect("run_step_calls answers once per dispatched call"),
                })
                .collect();
            // Node's `turn_end` fires once this response's calls are done and carries
            // both halves; the results are cloned for the notification because the
            // transcript takes ownership of them below.
            let extension_results: Vec<ToolResult> =
                results.iter().map(|(result, _)| result.clone()).collect();
            // Evidence for the hand-over: a failure streak, reset by any success.
            // One unlucky call is not a pattern, and a stuck turn is. A refusal this
            // gate issued is the turn's own rule, not the tool's failure, so it is
            // not counted here.
            for (index, (result, _)) in results.iter().enumerate() {
                if gate_indices.contains(&index) {
                    continue;
                }
                if failure_is_model_quality(result) {
                    consecutive_tool_errors += 1;
                    total_tool_errors += 1;
                } else if !result.is_error {
                    consecutive_tool_errors = 0;
                } else {
                    // The machine gave up, the call did not go wrong: neither a mistake
                    // to count nor a success to clear the streak.
                    environment_failures += 1;
                }
            }
            // A report that arrived is what reopens the worker's tools for the
            // remainder — and it has to have arrived, not merely been asked for.
            //
            // `Task` is the dispatch verb: it answers "started, working in the
            // background", which is a success and is not a report. Counting it
            // reopened the gate on the very next step, so the orchestrator ran the
            // worker's own commands itself — measured on a real pairing, two Bash
            // calls the worker was already running, and 19k paid tokens for a turn
            // the split exists to keep cheap.
            if !delegate_reported {
                delegate_reported = results.iter().any(|(result, _)| {
                    let name = result.name.to_ascii_lowercase();
                    !result.is_error && name.starts_with("task") && name != "task"
                });
            }

            for (result, details) in results {
                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::ToolEnd {
                        tool_call_id: result.call_id.clone(),
                        result: tool_result_payload(&result, details),
                        is_error: result.is_error,
                    },
                );

                let message = Message::tool_result(result);
                added_ids.push(message.id.clone());
                transcript.push(message);
            }

            if let Some(extensions) = &self.extensions {
                extensions
                    .turn_end(
                        extension_turns,
                        Some(&assembled.message),
                        &extension_results,
                    )
                    .await;
            }

            // Only a ceiling the caller named stops the loop here. Without one
            // the range above ends at `usize::MAX`, so this never fires.
            if let Some(limit) = config.max_steps.filter(|limit| *limit == step + 1) {
                let error = AgentError::StepLimit { limit };
                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::Error {
                        code: error.code().into(),
                        message: error.to_string(),
                    },
                );
                return Err(error);
            }

            // `agent.stop` boundary: the assistant message that asked for these
            // calls is on the transcript and every call it asked for has its
            // result, so the step is finished — a boundary is exactly this point,
            // after the results and before the next request. Stopping here is what
            // makes the stop graceful: the tool that was already running ran to
            // completion (a cancel would have cut it off inside the registry), and
            // no further provider request is issued. The turn ends as an ordinary
            // turn with a distinguishable outcome rather than an error, because
            // nothing failed.
            if cancel.stop_requested() {
                tracing::debug!(
                    target: "agent_core::turn",
                    step,
                    tool_calls,
                    "stopping at the requested assistant boundary"
                );
                stop_reason = Some(assembled.stop_reason);
                graceful_stop = true;
                break;
            }
        }

        // A provider that answers with nothing at all is not a completed turn:
        // the silent-turn recovery of `agent/turn_recovery.py` replaces this
        // error once retry policies migrate.
        if added_ids.is_empty() {
            let error = AgentError::Invalid("provider returned no assistant message".into());
            self.emit(
                session_id,
                turn_id,
                AgentEvent::Error {
                    code: error.code().into(),
                    message: error.to_string(),
                },
            );
            return Err(error);
        }

        self.emit(
            session_id,
            turn_id,
            AgentEvent::Usage {
                usage: total_usage,
                cost: total_cost,
            },
        );
        self.emit(session_id, turn_id, AgentEvent::TurnEnd);
        if let Some(extensions) = &self.extensions {
            extensions.agent_end(transcript.messages()).await;
        }
        // The request's schema, read against the answer the turn produced (ADR
        // 0426). Computed once, here, so every caller — host event stream, RPC,
        // headless runner — sees the same verdict about the same text.
        let structured = config.output_schema.as_ref().and_then(|schema| {
            let text = assistant_text(transcript)?;
            Some(crate::structured::validate(schema, &text))
        });
        self.emit(
            session_id,
            turn_id,
            AgentEvent::AgentEnd {
                message_ids: added_ids.clone(),
                structured,
            },
        );

        // One line per turn that ran on the cheap half with a hand-over available.
        // Without it "the brake never fired" and "the brake was never armed" read the
        // same from the outside, which is how a 758-step turn looked like a working
        // safety net.
        if let Some(target) = self.escalation.as_ref() {
            tracing::info!(
                target: "agent_core::turn",
                steps = steps_taken,
                after_steps = target.after_steps,
                total_tool_errors,
                after_total_tool_errors = target.after_total_tool_errors,
                consecutive_tool_errors,
                environment_failures,
                escalated,
                "smart-mode cheap turn finished"
            );
        }

        Ok(TurnOutcome {
            message_ids: added_ids,
            tool_calls,
            usage: total_usage,
            steps: steps_taken,
            stop_reason: stop_reason.unwrap_or(StopReason::EndTurn),
            graceful_stop,
        })
    }

    /// Publish the turn's spending through the `usage` event's sibling: the same
    /// `status` channel the session already uses, so a panel needs no new shape.
    fn emit_budget_status(
        &self,
        session_id: &str,
        turn_id: &str,
        meter: &std::sync::Mutex<BudgetMeter>,
    ) {
        let Ok(meter) = meter.lock() else {
            return;
        };
        self.emit(
            session_id,
            turn_id,
            AgentEvent::Status {
                status: serde_json::json!({
                    "sessionId": session_id,
                    "budget": {
                        "usedTokens": meter.used_tokens(),
                        "usedSteps": meter.used_steps(),
                        "maxTokens": meter.budget().max_tokens,
                        "maxSteps": meter.budget().max_steps,
                    },
                }),
            },
        );
    }

    /// Run one step's calls and return their results in call order.
    ///
    /// Two coordination rules live here: an identical read is answered from this
    /// turn's cache instead of being run again, and independent calls run
    /// concurrently when the caller allowed it. Either way the transcript gets one
    /// result per call in the order the model asked, because pairing is positional.
    async fn run_step_calls(
        &self,
        session_id: &str,
        turn_id: &str,
        calls: &[ToolCall],
        cancel: &CancelToken,
        mut repeats: Option<&mut crate::tool_use::RepeatGuard>,
    ) -> (Vec<ToolResult>, Vec<Option<Value>>) {
        let mut slots: Vec<Option<(ToolResult, Option<Value>)>> =
            calls.iter().map(|_| None).collect();
        let mut pending: Vec<(usize, ToolCall)> = Vec::new();
        // Calls an extension blocked never ran, so they have no result to offer the
        // `tool_result` hook. Everything else does.
        let mut blocked: Vec<bool> = vec![false; calls.len()];

        for (index, call) in calls.iter().enumerate() {
            // A declaration is not activation: a tool the prompt listed as
            // on-demand, and the model did not switch on, is refused here rather
            // than executed. Node applies the same rule (`runtime.ts:3241`).
            if let Some(activation) = &self.activation {
                if activation.blocks(&call.name) {
                    slots[index] = Some((
                        ToolResult {
                            call_id: call.id.clone(),
                            name: call.name.clone(),
                            content: crate::tool_activation::ToolActivation::refusal(&call.name),
                            is_error: true,
                            truncated: false,
                        },
                        None,
                    ));
                    blocked[index] = true;
                    continue;
                }
            }
            // `tool_call`: an extension may refuse this one call with a reason.
            // The reason becomes the result the model reads — Node's `block`
            // answer is a tool error carrying the handler's sentence — and the
            // tool itself never runs.
            if let Some(extensions) = &self.extensions {
                if let Some(reason) = extensions.tool_call(call).await {
                    slots[index] = Some((
                        ToolResult {
                            call_id: call.id.clone(),
                            name: call.name.clone(),
                            content: reason,
                            is_error: true,
                            truncated: false,
                        },
                        None,
                    ));
                    blocked[index] = true;
                    continue;
                }
            }
            let cached = repeats
                .as_mut()
                .and_then(|guard| guard.previous(call).map(str::to_string));
            match cached {
                Some(content) => {
                    if let Some(guard) = repeats.as_mut() {
                        slots[index] = Some((guard.reuse(call, &content), None));
                    }
                }
                None => pending.push((index, call.clone())),
            }
        }

        if self.parallel_tool_calls && pending.len() > 1 {
            let mut set: tokio::task::JoinSet<(usize, (ToolResult, Option<Value>))> =
                tokio::task::JoinSet::new();
            for (index, call) in pending {
                let registry = self.tools.clone();
                let ctx = ToolContext {
                    session_id: session_id.to_string(),
                    turn_id: turn_id.to_string(),
                    tool_call_id: call.id.clone(),
                    cancel: cancel.clone(),
                    steering: self.steering.clone(),
                };
                set.spawn(async move { (index, registry.call_with_details(&call, &ctx).await) });
            }
            while let Some(joined) = set.join_next().await {
                match joined {
                    Ok((index, result)) => slots[index] = Some(result),
                    Err(error) => tracing::debug!(
                        target: "agent_core::turn",
                        %error,
                        "a concurrent tool task ended abnormally"
                    ),
                }
            }
        } else {
            for (index, call) in pending {
                let ctx = ToolContext {
                    session_id: session_id.to_string(),
                    turn_id: turn_id.to_string(),
                    tool_call_id: call.id.clone(),
                    cancel: cancel.clone(),
                    steering: self.steering.clone(),
                };
                slots[index] = Some(self.tools.call_with_details(&call, &ctx).await);
            }
        }

        // A call whose task ended without a result still owes the model one: a
        // missing result breaks pairing, and a silent gap is worse than an error.
        let completed: Vec<(ToolResult, Option<Value>)> = calls
            .iter()
            .enumerate()
            .map(|(index, call)| match slots[index].take() {
                Some(result) => result,
                None => (
                    ToolResult {
                        call_id: call.id.clone(),
                        name: call.name.clone(),
                        content: "the tool call produced no result (its task ended abnormally)"
                            .into(),
                        is_error: true,
                        truncated: false,
                    },
                    None,
                ),
            })
            .collect();
        let (mut results, mut details): (Vec<ToolResult>, Vec<Option<Value>>) =
            completed.into_iter().unzip();

        // `tool_result`: an extension may replace what the tool said. Applied
        // before the transcript stores it and before the repeat cache remembers it,
        // which is exactly where Node's `afterToolCall` sits.
        let mut rewritten = vec![false; calls.len()];
        if let Some(extensions) = &self.extensions {
            for (index, call) in calls.iter().enumerate() {
                if blocked[index] {
                    continue;
                }
                if let Some(patch) = extensions.tool_result(call, &results[index]).await {
                    crate::extensions::apply_tool_result_patch(&mut results[index], &patch);
                    rewritten[index] = true;
                }
            }
        }

        if let Some(guard) = repeats.as_mut() {
            for (call, result) in calls.iter().zip(&results) {
                if !result.is_error {
                    guard.remember(call, &result.content);
                }
            }
        }
        // A refused or rewritten result no longer describes the details the tool
        // published, so the row must not carry them.
        for (index, slot) in details.iter_mut().enumerate() {
            if blocked[index] || rewritten[index] {
                *slot = None;
            }
        }
        (results, details)
    }

    /// Wait for this session's pending delegations and hand their reports to the
    /// model as one resumed user turn.
    ///
    /// Returns whether anything was delivered; `false` leaves the caller free to
    /// end the turn.
    async fn resume_after_delegations(
        &self,
        session_id: &str,
        turn_id: &str,
        transcript: &mut Transcript,
        cancel: &CancelToken,
        added_ids: &mut Vec<String>,
    ) -> Result<bool> {
        let Some(delegations) = &self.delegations else {
            return Ok(false);
        };
        let pending = pending_delegations(delegations);
        if pending.is_empty() {
            return Ok(false);
        }
        let running: Vec<String> = pending
            .iter()
            .filter(|view| !view.status.is_settled())
            .map(|view| view.delegation_id.clone())
            .collect();
        if !running.is_empty() {
            delegations.wait_until_settled(&running, cancel).await;
        }
        // A user Stop ends the turn; the delegates were cancelled with it.
        if cancel.is_cancelled() {
            return Ok(false);
        }
        let after = pending_delegations(delegations);
        let settled: Vec<_> = after
            .iter()
            .filter(|view| view.status.is_settled() && view.report.is_some())
            .cloned()
            .collect();
        if settled.is_empty() {
            return Ok(false);
        }
        let still_running: Vec<_> = after
            .iter()
            .filter(|view| !view.status.is_settled())
            .cloned()
            .collect();
        let (text, delivered) = crate::delegate::format_resume_text(&settled, &still_running);
        // Marked before the request goes out: a report carried in this text must
        // never be delivered twice.
        delegations.mark_delivered(&delivered);
        let message = Message::user_text(text);
        self.emit(
            session_id,
            turn_id,
            AgentEvent::MessageStart {
                message: message.clone(),
            },
        );
        self.emit(
            session_id,
            turn_id,
            AgentEvent::MessageEnd {
                message: message.clone(),
            },
        );
        added_ids.push(message.id.clone());
        transcript.push(message);
        Ok(!delivered.is_empty())
    }

    /// Compact the transcript in place.
    ///
    /// Success installs the summary plus whatever the mode retains. A failed
    /// summary installs the retained-tail fallback instead — the turn continues,
    /// because a summary failure is not a reason to abandon the task — unless the
    /// context is *still* at the hard boundary afterwards, in which case the
    /// caller gets an error rather than a request the provider would reject.
    pub async fn compact(
        &self,
        session_id: &str,
        turn_id: &str,
        transcript: &mut Transcript,
        limits: &ContextLimits,
        reason: CompactionReason,
        run: TurnRun<'_>,
    ) -> Result<()> {
        self.emit(session_id, turn_id, AgentEvent::CompactionStart { reason });

        // Overflow happens mid-turn, so the current task's goal has to survive;
        // a threshold compaction at a turn boundary does not carry history.
        let mode = match reason {
            CompactionReason::Overflow => CompactionMode::ActiveTurn,
            _ => CompactionMode::CompletedTurn,
        };

        // The history a checkpoint may rewrite: everything except this turn's own user
        // row, which has not reached the provider yet. The budget count above still
        // includes it — that is how the reference decides to compact at all — but a
        // summary must not be the only copy of a prompt the user just pasted.
        let pending_message = run.pending_user.and_then(|pending| {
            transcript
                .messages()
                .iter()
                .find(|message| message.id == pending)
                .cloned()
        });
        let history: Vec<Message> = match &pending_message {
            Some(pending) => transcript
                .messages()
                .iter()
                .filter(|message| message.id != pending.id)
                .cloned()
                .collect(),
            None => transcript.messages().to_vec(),
        };

        let tokens_before = estimate_context_tokens(transcript.messages()).tokens;
        let Some(plan) = plan_compaction(&history, limits, mode) else {
            self.emit(
                session_id,
                turn_id,
                AgentEvent::CompactionEnd {
                    reason,
                    ok: false,
                    tokens_before: Some(tokens_before),
                    first_kept_message_id: None,
                    will_retry: false,
                    fallback: None,
                    error: Some(CompactionFailure {
                        code: "COMPACTION_NOTHING_TO_DO".into(),
                        message: "the transcript has no history to compact".into(),
                    }),
                },
            );
            return Ok(());
        };

        match self
            .run_summary(&plan.summary_input, limits, run.config, run.cancel)
            .await
        {
            Ok(summary) => {
                // Record the cut before the transcript is replaced: `plan` still
                // names what was summarized, and the store needs those ids while
                // they are still the ones it wrote.
                if let Some(log) = &self.compaction_log {
                    if let Some(through) = plan.through_message_id.clone() {
                        let outcome = crate::compaction::CompactionOutcome {
                            summary: summary.clone(),
                            tokens_before: plan.tokens_before,
                            through_message_id: through,
                            first_kept_message_id: plan.first_kept_message_id.clone(),
                            retained_ids: plan
                                .retained
                                .iter()
                                .map(|message| message.id.clone())
                                .filter(|id| !id.is_empty())
                                .collect(),
                        };
                        match log.lock() {
                            Ok(mut entries) => entries.push(outcome),
                            Err(_) => tracing::warn!(
                                target: "agent_core::turn",
                                "compaction log lock poisoned: this checkpoint will not be stored"
                            ),
                        }
                    }
                }
                let mut messages = vec![checkpoint_message(&summary)];
                messages.extend(plan.retained.iter().cloned());
                let first_kept = messages.get(1).map(|message| message.id.clone());
                // This turn's own row goes back at the end: it is what the next request
                // answers, and the checkpoint replaced only the history before it.
                if let Some(pending) = &pending_message {
                    messages.push(pending.clone());
                }
                *transcript = Transcript::from_messages(messages);
                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::CompactionEnd {
                        reason,
                        ok: true,
                        tokens_before: Some(plan.tokens_before),
                        first_kept_message_id: first_kept,
                        will_retry: false,
                        fallback: None,
                        error: None,
                    },
                );
                Ok(())
            }
            Err(error) => {
                let tail = retained_tail_fallback(&history, limits, mode);
                let mut messages = vec![Message::user_text(RETAINED_TAIL_NOTICE)];
                messages.extend(tail);
                // Same rule as the summary path: the pending row is not history.
                if let Some(pending) = &pending_message {
                    messages.push(pending.clone());
                }
                let recovered = Transcript::from_messages(messages);
                let first_kept = recovered
                    .messages()
                    .get(1)
                    .map(|message| message.id.clone());
                let still_over = limits
                    .decide(estimate_context_tokens(recovered.messages()).tokens)
                    == BudgetDecision::Overflow;
                *transcript = recovered;

                self.emit(
                    session_id,
                    turn_id,
                    AgentEvent::CompactionEnd {
                        reason,
                        ok: false,
                        tokens_before: Some(tokens_before),
                        first_kept_message_id: first_kept,
                        // Only worth another attempt when the provider itself is
                        // the problem rather than the amount of context.
                        will_retry: !still_over,
                        fallback: Some(CompactionFallback::RetainedTail),
                        error: Some(CompactionFailure {
                            code: error.code().into(),
                            message: error.to_string(),
                        }),
                    },
                );

                if still_over {
                    let fatal = AgentError::Invalid(
                        "context is still above the hard limit after a retained-tail recovery"
                            .into(),
                    );
                    self.emit(
                        session_id,
                        turn_id,
                        AgentEvent::Error {
                            code: fatal.code().into(),
                            message: fatal.to_string(),
                        },
                    );
                    return Err(fatal);
                }
                Ok(())
            }
        }
    }

    /// Ask the provider for a summary: chunk first, reduce once if the chunks do
    /// not fit, and refuse rather than send a request that cannot succeed.
    async fn run_summary(
        &self,
        input: &SummaryInput,
        limits: &ContextLimits,
        config: &TurnConfig,
        cancel: &CancelToken,
    ) -> Result<String> {
        let chunks = chunk_summary_input(input, limits)
            .or_else(|| {
                reduce_summary_input(input)
                    .and_then(|reduced| chunk_summary_input(&reduced, limits))
            })
            .ok_or_else(|| {
                AgentError::Invalid("the summary input cannot be split into chunks that fit".into())
            })?;

        let mut parts = Vec::with_capacity(chunks.len());
        for chunk in &chunks {
            parts.push(self.summarize_once(chunk, config, cancel).await?);
        }
        let summary = parts.join("\n\n");
        if summary.trim().is_empty() {
            return Err(AgentError::Invalid(
                "the provider returned an empty summary".into(),
            ));
        }
        Ok(summary)
    }

    async fn summarize_once(
        &self,
        input: &SummaryInput,
        config: &TurnConfig,
        cancel: &CancelToken,
    ) -> Result<String> {
        let request = build_summary_request(input);
        let mut chat = ChatRequest::new(&config.model, vec![Message::user_text(request.user)]);
        chat.system = Some(request.system);
        // Nobody re-reads a summary request: caching it would pay the write
        // premium for a prefix that is never sent again.
        chat.cache = CacheRetention::None;

        let mut attempts = 0u32;
        loop {
            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }
            let attempt: Result<String> = async {
                let mut stream = self.provider.stream(chat.clone(), cancel.clone()).await?;
                let mut assembler = ResponseAssembler::new();
                while let Some(event) = stream.next().await {
                    assembler.push(event)?;
                }
                Ok(assembler.finish()?.message.text())
            }
            .await;

            match attempt {
                Ok(text) if !text.trim().is_empty() => return Ok(text),
                Ok(_) => {
                    return Err(AgentError::Invalid(
                        "the provider returned an empty summary".into(),
                    ))
                }
                // Transient provider trouble is worth another request; quota,
                // auth and malformed requests are not.
                Err(error) if error.is_retryable() && attempts < COMPACTION_SUMMARY_MAX_RETRIES => {
                    attempts += 1;
                    let delay = std::time::Duration::from_millis(
                        COMPACTION_SUMMARY_RETRY_BASE_MS << (attempts - 1),
                    );
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(AgentError::Cancelled),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// One provider request: stream deltas to the renderer, then return the
    /// assembled assistant message.
    async fn run_step(
        &self,
        session_id: &str,
        turn_id: &str,
        request: ChatRequest,
        cancel: &CancelToken,
        provider: &Arc<dyn Provider>,
    ) -> Result<crate::provider::AssembledResponse> {
        // The user reads three different things from these numbers: how long the
        // network held the request before answering, how long the model then spent
        // producing tokens, and the two together. Only the first and last boundaries
        // are observable here, so they are captured where they happen.
        let request_sent = std::time::Instant::now();
        let mut stream = provider.stream(request, cancel.clone()).await?;
        let mut first_byte_at: Option<std::time::Instant> = None;
        let mut assembler = ResponseAssembler::new();
        let mut live = Message::new(Role::Assistant);
        let mut started = false;

        loop {
            let next = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(AgentError::Cancelled),
                event = stream.next() => event,
            };
            let Some(event) = next else {
                break;
            };
            if first_byte_at.is_none() {
                first_byte_at = Some(std::time::Instant::now());
            }

            match &event {
                StreamEvent::TextDelta(delta) => {
                    live.push_text(delta);
                    if !started {
                        started = true;
                        self.emit(
                            session_id,
                            turn_id,
                            AgentEvent::MessageStart {
                                message: live.clone(),
                            },
                        );
                    }
                    self.emit(
                        session_id,
                        turn_id,
                        AgentEvent::MessageUpdate {
                            message: live.clone(),
                            delta_text: Some(delta.clone()),
                            delta_thinking: None,
                            stream: Some("delta".into()),
                        },
                    );
                }
                StreamEvent::ThinkingDelta(delta) => {
                    live.push_thinking(delta);
                    if !started {
                        started = true;
                        self.emit(
                            session_id,
                            turn_id,
                            AgentEvent::MessageStart {
                                message: live.clone(),
                            },
                        );
                    }
                    self.emit(
                        session_id,
                        turn_id,
                        AgentEvent::MessageUpdate {
                            message: live.clone(),
                            delta_text: None,
                            delta_thinking: Some(delta.clone()),
                            stream: Some("delta".into()),
                        },
                    );
                }
                _ => {}
            }

            assembler.push(event)?;
        }

        let stream_closed = std::time::Instant::now();
        let (provider_wait_ms, model_stream_duration_ms, response_duration_ms) =
            step_timings(request_sent, first_byte_at, stream_closed);
        let mut assembled = assembler.finish()?;
        assembled.message.provider_wait_ms = Some(provider_wait_ms);
        assembled.message.model_stream_duration_ms = Some(model_stream_duration_ms);
        assembled.message.response_duration_ms = Some(response_duration_ms);
        // One row identity for the whole step: the streamed message and the
        // stored message must be the same id, or the renderer keeps a ghost.
        if started {
            assembled.message.id = live.id.clone();
        } else {
            // Nothing streamed, so the lazy `message_start` above never fired.
            // A message that only calls a tool is still a row the client has to
            // insert — the renderer creates it from this event, and without it
            // the tool call has no visible parent.
            self.emit(
                session_id,
                turn_id,
                AgentEvent::MessageStart {
                    message: assembled.message.clone(),
                },
            );
        }
        self.emit(
            session_id,
            turn_id,
            AgentEvent::MessageEnd {
                message: assembled.message.clone(),
            },
        );
        Ok(assembled)
    }
}

/// (provider wait, model stream, total) for one request, in milliseconds.
///
/// A provider that answers without a single streamed frame never starts the clock for
/// "model response", so its wait is the whole request: reporting zero there would tell
/// the user the model answered instantly.
pub fn step_timings(
    request_sent: std::time::Instant,
    first_byte_at: Option<std::time::Instant>,
    stream_closed: std::time::Instant,
) -> (i64, i64, i64) {
    let ms = |from: std::time::Instant, to: std::time::Instant| {
        to.saturating_duration_since(from).as_millis() as i64
    };
    let total = ms(request_sent, stream_closed);
    match first_byte_at {
        Some(first) => {
            let wait = ms(request_sent, first);
            (wait, ms(first, stream_closed), total)
        }
        None => (total, 0, total),
    }
}

/// Convenience accessor used by the self-check and by tests.
pub fn assistant_text(transcript: &Transcript) -> Option<String> {
    transcript
        .messages()
        .iter()
        .rev()
        .find(|message| message.role == Role::Assistant)
        .map(|message| {
            message
                .parts
                .iter()
                .filter_map(|part| match part {
                    ContentPart::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect()
        })
}

/// Jitter for the rate-limit curve, in `-1.0..=1.0`.
///
/// Wall-clock nanos rather than a random-number dependency: the point is only
/// that two clients retrying at the same moment do not do it in lockstep.
fn jitter() -> f64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.subsec_nanos())
        .unwrap_or_default();
    (f64::from(nanos % 2_000) / 1_000.0) - 1.0
}

#[cfg(test)]
mod escalation_tests {
    use super::EscalationTarget;
    use crate::provider::{BoxFuture, ChatRequest, Provider, ProviderStream};
    use std::sync::Arc;

    /// The trigger never reads the provider, so a provider that refuses every
    /// request is enough to build the target.
    struct UnusedProvider;

    impl Provider for UnusedProvider {
        fn name(&self) -> &str {
            "unused"
        }

        fn stream<'a>(
            &'a self,
            _request: ChatRequest,
            _cancel: crate::cancel::CancelToken,
        ) -> BoxFuture<'a, crate::error::Result<ProviderStream>> {
            Box::pin(async {
                Err(crate::error::AgentError::Refused(
                    "the trigger policy never sends a request".into(),
                ))
            })
        }
    }

    fn target(after_tool_errors: usize, after_budget_used: f32) -> EscalationTarget {
        // The absolute brakes off, so each existing case keeps testing the trigger it
        // names. `brakes()` below turns them on.
        EscalationTarget {
            provider: Arc::new(UnusedProvider),
            model: "strong-1".into(),
            limits: None,
            after_tool_errors,
            after_total_tool_errors: 0,
            after_steps: 0,
            after_budget_used,
        }
    }

    /// The policy as a real session gets it: every brake on.
    fn brakes() -> EscalationTarget {
        EscalationTarget {
            after_total_tool_errors: 8,
            after_steps: 120,
            ..target(2, 0.6)
        }
    }

    #[test]
    fn step_timings_split_the_wait_from_the_answer() {
        let sent = std::time::Instant::now();
        let first = sent + std::time::Duration::from_millis(400);
        let closed = first + std::time::Duration::from_millis(1_600);

        let (wait, stream, total) = crate::turn::step_timings(sent, Some(first), closed);

        assert_eq!(wait, 400, "the user blames the network for this part");
        assert_eq!(stream, 1_600, "and the model for this part");
        assert_eq!(total, 2_000, "the row that adds them up");
    }

    #[test]
    fn a_response_without_a_streamed_frame_is_all_wait() {
        // A provider that answers in one piece never starts the generation clock.
        // Reporting a zero wait there would claim the model answered instantly.
        let sent = std::time::Instant::now();
        let closed = sent + std::time::Duration::from_millis(900);

        let (wait, stream, total) = crate::turn::step_timings(sent, None, closed);

        assert_eq!((wait, stream, total), (900, 0, 900));
    }

    #[test]
    fn a_single_failure_is_not_evidence() {
        assert_eq!(target(2, 0.6).trigger(1, 0, 0, Some(10)), None);
        assert_eq!(
            target(2, 0.6).trigger(2, 0, 0, Some(10)),
            Some("tool-errors")
        );
    }

    #[test]
    fn a_spent_budget_hands_over_even_without_failures() {
        assert_eq!(target(2, 0.6).trigger(0, 0, 5, Some(10)), None);
        assert_eq!(target(2, 0.6).trigger(0, 0, 6, Some(10)), Some("budget"));
        // A turn with no declared ceiling never escalates on a ratio it cannot
        // compute; the tool-error threshold still applies to it.
        assert_eq!(target(2, 0.6).trigger(0, 0, 5, None), None);
        assert_eq!(target(2, 0.6).trigger(3, 0, 5, None), Some("tool-errors"));
    }

    #[test]
    fn either_threshold_can_be_switched_off() {
        assert_eq!(target(0, 0.0).trigger(99, 0, 9, Some(10)), None);
        assert_eq!(
            target(1, 0.0).trigger(1, 0, 0, Some(10)),
            Some("tool-errors")
        );
    }

    fn failed(content: &str) -> crate::message::ToolResult {
        crate::message::ToolResult {
            call_id: "c1".into(),
            name: "Bash".into(),
            content: content.into(),
            is_error: true,
            truncated: false,
        }
    }

    fn ok(content: &str) -> crate::message::ToolResult {
        crate::message::ToolResult {
            call_id: "c2".into(),
            name: "Bash".into(),
            content: content.into(),
            is_error: false,
            truncated: false,
        }
    }

    #[test]
    fn a_killed_child_is_not_a_mistake_the_model_made() {
        // Measured over one morning: 311 failures, 41% of them calls the tool timeout
        // killed after 30 s or more. Two of those in a row used to hand the whole turn,
        // and the next one, to the paid model.
        let killed = failed("pnpm build\n[timed out, the child was killed]");
        let unanswered = failed("host call `fs.read` timed out after 5000 ms");
        assert!(!crate::turn::failure_is_model_quality(&killed));
        assert!(!crate::turn::failure_is_model_quality(&unanswered));
        // A real mistake still counts: the model wrote the call, and it was wrong.
        assert!(crate::turn::failure_is_model_quality(&failed(
            "old_string not found in crates/agent-core/src/turn.rs"
        )));
        assert!(crate::turn::failure_is_model_quality(&failed(
            "rg: illegal option -- z"
        )));
        // Success is never evidence, whatever it says.
        assert!(!crate::turn::failure_is_model_quality(&ok(
            "npx tsc: timed out after nothing"
        )));
    }

    #[test]
    fn spread_out_failures_and_a_long_attempt_both_hand_over() {
        // The live shape: 135 failures with successes in between, so the consecutive
        // count stayed at 1, and 758 steps in one turn.
        assert_eq!(brakes().trigger(1, 7, 20, None), None);
        assert_eq!(
            brakes().trigger(1, 8, 20, None),
            Some("tool-errors-total"),
            "total failures are evidence even when they are not in a row"
        );
        assert_eq!(brakes().trigger(0, 0, 119, None), None);
        assert_eq!(
            brakes().trigger(0, 0, 120, None),
            Some("steps"),
            "past the ceiling the cheap attempt is not cheap any more"
        );
        // The consecutive trigger keeps its precedence, so the log names the sharper
        // evidence when both are true.
        assert_eq!(brakes().trigger(2, 9, 200, None), Some("tool-errors"));
    }
}
