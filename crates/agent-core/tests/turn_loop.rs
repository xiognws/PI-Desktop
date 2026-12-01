//! End-to-end turn tests: real loop, real registry, scripted provider.
//!
//! These enter from the same public entry point the sidecar will use
//! (`TurnEngine::run_turn`) rather than from an extracted helper, so the
//! ordering the renderer depends on is actually covered.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_core::provider::scripted::ScriptedProvider;
use agent_core::{
    AgentError, AgentEvent, AllowAll, CancelToken, ContentPart, EventSink, Message, Provider,
    ProviderStream, RecordingSink, Result, Role, StopReason, StreamEvent, Tool, ToolCall,
    ToolContext, ToolRegistry, ToolSpec, TurnConfig, TurnEngine, Usage,
};
use serde_json::Value;

struct EchoTool;

impl Tool for EchoTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec::new(
            "echo",
            "Echo text",
            serde_json::json!({"type": "object", "properties": {"text": {"type": "string"}}}),
        )
    }

    fn call<'a>(
        &'a self,
        call: &'a ToolCall,
        _ctx: &'a ToolContext,
    ) -> agent_core::provider::BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            Ok(format!(
                "echo: {}",
                call.arguments
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            ))
        })
    }
}

fn registry() -> Arc<ToolRegistry> {
    let mut registry = ToolRegistry::new(Arc::new(AllowAll));
    registry.register(Arc::new(EchoTool));
    Arc::new(registry)
}

fn engine(provider: Arc<dyn Provider>, sink: Arc<RecordingSink>) -> TurnEngine {
    TurnEngine::new(provider, registry(), sink as Arc<dyn EventSink>)
}

fn tool_call_events(id: &str, name: &str, arguments: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::ToolCallStart {
            index: 0,
            id: id.into(),
            name: name.into(),
        },
        StreamEvent::ToolCallDelta {
            index: 0,
            arguments_delta: arguments.into(),
        },
        StreamEvent::Finish(StopReason::ToolUse),
    ]
}

fn answer_events(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta(text.into()),
        StreamEvent::Finish(StopReason::EndTurn),
    ]
}

#[tokio::test]
async fn a_turn_runs_the_tool_and_answers_with_its_output() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call_events("call_1", "echo", "{\"text\":\"hi\"}"),
        answer_events("echo: hi"),
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("say hi"));

    let outcome = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("turn must succeed");

    assert_eq!(outcome.steps, 2);
    assert_eq!(outcome.stop_reason, StopReason::EndTurn);
    assert_eq!(outcome.message_ids.len(), 3, "assistant, tool, assistant");

    // Transcript is the provider-visible truth: user, call, result, answer.
    let roles: Vec<Role> = transcript.messages().iter().map(|m| m.role).collect();
    assert_eq!(
        roles,
        vec![Role::User, Role::Assistant, Role::Tool, Role::Assistant]
    );
    let result = &transcript.messages()[2].tool_results()[0];
    assert_eq!(result.content, "echo: hi");
    assert!(!result.is_error);
    let answer = transcript.messages()[3].text();
    assert_eq!(answer, "echo: hi");

    // The second request must carry the tool result and the tool declarations.
    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1].messages.len(), 3);
    assert_eq!(requests[1].tools.len(), 1);
    assert_eq!(requests[1].tools[0].name, "echo");

    // Event ordering the renderer relies on.
    let events = sink.events();
    let first_tool_start = events
        .iter()
        .position(|event| matches!(event, AgentEvent::ToolStart { .. }))
        .expect("a tool start event");
    let first_message_end = events
        .iter()
        .position(|event| matches!(event, AgentEvent::MessageEnd { .. }))
        .expect("a message end event");
    assert!(first_message_end < first_tool_start);
    assert!(matches!(events.first(), Some(AgentEvent::AgentStart)));
    assert!(matches!(events.last(), Some(AgentEvent::AgentEnd { .. })));
    assert!(events
        .iter()
        .any(|event| matches!(event, AgentEvent::TurnEnd)));

    // Streamed row and stored row share one id.
    let ended_ids: Vec<String> = events
        .iter()
        .filter_map(|event| match event {
            AgentEvent::MessageEnd { message } => Some(message.id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(ended_ids[0], outcome.message_ids[0]);
}

#[tokio::test]
async fn a_failing_tool_becomes_a_result_and_the_turn_continues() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call_events("call_1", "missing_tool", "{}"),
        answer_events("I could not do that"),
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider, sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("go"));

    engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("a tool failure must not fail the turn");

    let tool_row = transcript
        .messages()
        .iter()
        .find(|message| message.role == Role::Tool)
        .expect("a tool row");
    assert!(tool_row.tool_results()[0].is_error);
    assert!(sink
        .events()
        .iter()
        .any(|event| matches!(event, AgentEvent::ToolEnd { is_error: true, .. })));
}

#[tokio::test]
async fn step_budget_stops_a_model_that_keeps_calling_tools() {
    let looping: Vec<Vec<StreamEvent>> = (0..3)
        .map(|index| tool_call_events(&format!("call_{index}"), "echo", "{\"text\":\"x\"}"))
        .collect();
    let provider = Arc::new(ScriptedProvider::new(looping));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider, sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("loop"));

    let mut config = TurnConfig::new("test-model");
    config.max_steps = Some(2);
    let error = engine
        .run_turn("s1", "t1", &mut transcript, &config, CancelToken::new())
        .await
        .expect_err("the step budget must stop the loop");

    assert!(matches!(error, AgentError::StepLimit { limit: 2 }));
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AgentEvent::Error { code, .. } if code == "STEP_LIMIT"
    )));
}

/// The kernel names no ceiling of its own: a turn that needs more requests than
/// the old fixed 24 runs all of them and answers, instead of being cut off with
/// the work half done.
#[tokio::test]
async fn a_turn_without_a_named_ceiling_runs_past_the_old_fixed_limit() {
    let mut scripted: Vec<Vec<StreamEvent>> = (0..40)
        .map(|index| tool_call_events(&format!("call_{index}"), "echo", "{\"text\":\"x\"}"))
        .collect();
    scripted.push(answer_events("done"));
    let provider = Arc::new(ScriptedProvider::new(scripted));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("work"));

    let outcome = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("a turn with no ceiling must reach its answer");

    assert_eq!(outcome.steps, 41, "40 tool steps and the answer");
    assert_eq!(provider.requests().len(), 41);
    assert!(
        !sink.events().iter().any(|event| matches!(
            event,
            AgentEvent::Error { code, .. } if code == "STEP_LIMIT"
        )),
        "STEP_LIMIT may only be emitted for a ceiling the caller named"
    );
}

/// Provider that never delivers an event, so cancellation is the only exit.
struct HangingProvider {
    keep_alive: Mutex<Option<tokio::sync::mpsc::Sender<StreamEvent>>>,
}

impl Provider for HangingProvider {
    fn name(&self) -> &str {
        "hanging"
    }

    fn stream<'a>(
        &'a self,
        _request: agent_core::ChatRequest,
        _cancel: CancelToken,
    ) -> agent_core::provider::BoxFuture<'a, Result<ProviderStream>> {
        Box::pin(async move {
            let (tx, rx) = tokio::sync::mpsc::channel(1);
            *self.keep_alive.lock().unwrap() = Some(tx);
            Ok(ProviderStream::new(rx))
        })
    }
}

#[tokio::test]
async fn cancellation_interrupts_a_streaming_turn() {
    let provider = Arc::new(HangingProvider {
        keep_alive: Mutex::new(None),
    });
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider, sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("hang"));

    let cancel = CancelToken::new();
    let token = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(20)).await;
        token.cancel();
    });

    let error = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            cancel,
        )
        .await
        .expect_err("cancellation must surface as an error");

    assert!(matches!(error, AgentError::Cancelled));
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AgentEvent::Error { code, .. } if code == "TURN_CANCELLED"
    )));
    assert!(transcript
        .messages()
        .iter()
        .all(|message| message.role == Role::User));
}

struct RefusingProvider;

impl Provider for RefusingProvider {
    fn name(&self) -> &str {
        "refusing"
    }

    fn stream<'a>(
        &'a self,
        _request: agent_core::ChatRequest,
        _cancel: CancelToken,
    ) -> agent_core::provider::BoxFuture<'a, Result<ProviderStream>> {
        Box::pin(async move {
            // A 429 that names its own delay: the retry path is the thing under
            // test, so waiting out the backoff curve adds a minute of wall clock for
            // no extra coverage. The provider's own answer is honoured first.
            Err(AgentError::provider(
                agent_core::error::ProviderErrorKind::Retryable,
                "429 too many requests",
            )
            .with_retry_after(Some(1)))
        })
    }
}

#[tokio::test]
async fn provider_failure_is_reported_as_an_error_event() {
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(Arc::new(RefusingProvider), sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("go"));

    let error = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect_err("a provider failure must surface");
    assert!(error.is_retryable());
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AgentEvent::Error { code, .. } if code == "PROVIDER_ERROR"
    )));
}

#[tokio::test]
async fn an_interrupted_transcript_is_repaired_before_the_next_request() {
    // A previous turn died after asking for a tool.
    let mut dead_assistant = Message::new(Role::Assistant);
    dead_assistant.push_tool_call(ToolCall {
        id: "call_orphan".into(),
        name: "echo".into(),
        arguments: serde_json::json!({"text": "x"}),
        raw_arguments: None,
    });
    let mut transcript = agent_core::session::Transcript::from_messages(vec![
        Message::user_text("first"),
        dead_assistant,
    ]);
    transcript.push(Message::user_text("try again"));

    let provider = Arc::new(ScriptedProvider::new(vec![answer_events("recovered")]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink);
    engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("the repaired turn must run");

    let sent = provider.requests()[0].messages.clone();
    let has_synthetic_result = sent.iter().any(|message| {
        message
            .tool_results()
            .iter()
            .any(|result| result.call_id == "call_orphan" && result.is_error)
    });
    assert!(has_synthetic_result, "a repair result must be sent");
    // And the pairing holds in the locally stored transcript too.
    let roles: Vec<Role> = transcript.messages().iter().map(|m| m.role).collect();
    assert_eq!(
        roles,
        vec![
            Role::User,
            Role::Assistant,
            Role::Tool,
            Role::User,
            Role::Assistant
        ]
    );
}

#[tokio::test]
async fn a_priced_turn_reports_its_cost_once_per_turn() {
    // $3 per million input tokens, $15 per million output tokens. Two steps, so the
    // per-turn number has to be a sum and not just the last step's.
    let provider = Arc::new(ScriptedProvider::new(vec![
        vec![
            StreamEvent::ToolCallStart {
                index: 0,
                id: "call_1".into(),
                name: "echo".into(),
            },
            StreamEvent::ToolCallDelta {
                index: 0,
                arguments_delta: "{\"text\":\"a\"}".into(),
            },
            StreamEvent::Usage(Usage {
                input_tokens: 1_000_000,
                output_tokens: 0,
                ..Usage::default()
            }),
            StreamEvent::Finish(StopReason::ToolUse),
        ],
        vec![
            StreamEvent::TextDelta("done".into()),
            StreamEvent::Usage(Usage {
                input_tokens: 0,
                output_tokens: 1_000_000,
                ..Usage::default()
            }),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider, sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("go"));

    let mut config = TurnConfig::new("test-model");
    config.price = agent_core::pricing::ModelPrice::from_model_config(&serde_json::json!({
        "input": 3.0, "output": 15.0
    }));

    engine
        .run_turn("s1", "t1", &mut transcript, &config, CancelToken::new())
        .await
        .unwrap();

    // The turn's last usage event carries the sum: $3 of input plus $15 of output.
    let cost = sink
        .events()
        .iter()
        .rev()
        .find_map(|event| match event {
            AgentEvent::Usage {
                cost: Some(cost), ..
            } => Some(*cost),
            _ => None,
        })
        .expect("a priced turn reports a cost");
    assert_eq!(cost.total, 18_000_000, "18 dollars in micro-dollars");
    assert_eq!(cost.input, 3_000_000);
    assert_eq!(cost.output, 15_000_000);
}

#[tokio::test]
async fn usage_from_every_step_is_reported() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        vec![
            StreamEvent::ToolCallStart {
                index: 0,
                id: "call_1".into(),
                name: "echo".into(),
            },
            StreamEvent::ToolCallDelta {
                index: 0,
                arguments_delta: "{\"text\":\"a\"}".into(),
            },
            StreamEvent::Usage(Usage {
                input_tokens: 10,
                output_tokens: 2,
                ..Usage::default()
            }),
            StreamEvent::Finish(StopReason::ToolUse),
        ],
        vec![
            StreamEvent::TextDelta("done".into()),
            StreamEvent::Usage(Usage {
                input_tokens: 15,
                output_tokens: 3,
                ..Usage::default()
            }),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider, sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("go"));

    let outcome = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(outcome.usage.input_tokens, 25);
    assert_eq!(outcome.usage.output_tokens, 5);
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AgentEvent::Usage { usage, .. } if usage.input_tokens == 25
    )));
    // No price was configured, so no cost is claimed — not even a zero one.
    assert!(sink
        .events()
        .iter()
        .filter(|event| matches!(event, AgentEvent::Usage { .. }))
        .all(|event| matches!(event, AgentEvent::Usage { cost: None, .. })));
    assert_eq!(
        transcript
            .messages()
            .last()
            .unwrap()
            .parts
            .iter()
            .filter(|part| matches!(part, ContentPart::Text { .. }))
            .count(),
        1
    );
}

/// A long session's old tool output is aged for the request, and only there.
///
/// This is the measured problem: on a 40-turn transcript tool output was 94.6% of
/// the request's tokens, almost none of it read again. The transcript must keep
/// every byte — export, re-read and later compaction all depend on it — while the
/// model is sent a head and a way to get the rest back.
#[tokio::test]
async fn old_tool_output_is_aged_for_the_request_and_kept_in_the_transcript() {
    use agent_core::context::ModelLimits;

    // The fixture is derived from the engine's own thresholds, not hard-coded: the
    // engine ages from the lower of the policy's absolute trigger and 60% of the
    // compaction trigger, so aim just above that effective threshold and below
    // the compaction trigger itself. This scenario exercises aging instead of
    // compaction, and keeps doing so when either threshold formula changes.
    let turns = 15usize;
    let policy = agent_core::aging::ToolResultAging::default();
    let context = agent_core::context::ContextLimits::for_model(ModelLimits {
        context_window: Some(60_000),
        max_tokens: Some(8_000),
        ..ModelLimits::default()
    });
    let effective_trigger = policy
        .trigger_tokens
        .min((context.trigger as f64 * 0.6) as u64);
    let target = effective_trigger.saturating_add(1);
    let per_result = (target as f64 * agent_core::context::ESTIMATED_TEXT_CHARS_PER_TOKEN
        / turns as f64) as usize;
    assert!(
        per_result > policy.head_chars + policy.tail_chars,
        "the filler has to be worth aging: {per_result}"
    );
    assert!(
        per_result <= policy.oversize_chars,
        "the filler must not trip the absolute oversize rule: {per_result}"
    );
    assert!(
        target < context.trigger,
        "aging must be what relieves this prompt, not compaction: {target} vs trigger {}",
        context.trigger
    );

    let mut transcript = agent_core::session::Transcript::new();
    for index in 0..turns {
        transcript.push(Message::user_text(format!("step {index}")));
        let mut call = Message::new(Role::Assistant);
        call.push_tool_call(agent_core::ToolCall {
            id: format!("call-{index}"),
            name: "Bash".into(),
            arguments: serde_json::json!({"command": "make"}),
            raw_arguments: None,
        });
        transcript.push(call);
        transcript.push(Message::tool_result(agent_core::ToolResult {
            call_id: format!("call-{index}"),
            name: "Bash".into(),
            content: "x".repeat(per_result),
            is_error: false,
            truncated: false,
        }));
    }
    let stored = transcript.messages().to_vec();

    let provider = Arc::new(ScriptedProvider::new(vec![answer_events("done")]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone()).with_model_limits(ModelLimits {
        context_window: Some(60_000),
        max_tokens: Some(8_000),
        ..ModelLimits::default()
    });

    engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("turn must succeed");

    let requests = provider.requests();
    let sent = &requests[0];
    let tool_rows: Vec<&str> = sent
        .messages
        .iter()
        .filter(|message| !message.tool_results().is_empty())
        .map(|message| message.tool_results()[0].content.as_str())
        .collect();
    // `keep_recent` is anchored to a literal, not read back from the policy: if
    // someone changes the default, this test must fail loudly instead of the
    // expectations silently following the implementation. 15 results are pushed,
    // so with `keep_recent == 1` exactly the newest result stays whole and the
    // other 14 must be aged.
    assert_eq!(
        agent_core::aging::ToolResultAging::default().keep_recent,
        1,
        "the default working-set size is expected to be 1"
    );
    let working_set = 1usize.min(turns);
    assert_eq!(tool_rows.len(), 15, "every call keeps its answer");
    let aged = tool_rows
        .iter()
        .filter(|content| content.contains("not in this context"))
        .count();
    assert_eq!(
        aged,
        turns - working_set,
        "expected {} aged (only the newest {working_set} stays whole), got {aged}",
        turns - working_set
    );
    for recent in &tool_rows[turns - working_set..] {
        assert_eq!(
            recent.chars().count(),
            per_result,
            "the working set is untouched"
        );
    }

    // The store is the record: nothing was dropped from it. The turn appends its
    // answer, so the stored prefix must be unchanged and nothing may be missing.
    assert!(
        transcript.messages().len() > stored.len(),
        "no compaction ran: {} stored, {} after",
        stored.len(),
        transcript.messages().len()
    );
    for (before, after) in stored.iter().zip(transcript.messages().iter()) {
        assert_eq!(before.tool_results().len(), after.tool_results().len());
        for (old, new) in before
            .tool_results()
            .iter()
            .zip(after.tool_results().iter())
        {
            assert_eq!(old.content, new.content, "the transcript keeps every byte");
        }
    }
}

// --- `agent.stop` against `agent.abort` --------------------------------------
//
// Both are addressed at a running turn and both share the same token, so the
// difference has to be observable rather than documented: the cases below hold
// one tool open on a gate only the test can open. A cancelled turn abandons that
// gate; a gracefully stopped turn waits for it, records the result, and ends
// without asking the model for another step.

/// Watches whether the tool's own future was abandoned before it answered.
///
/// `abort` drops the running future inside `ToolRegistry::dispatch`, which a
/// test reading only the transcript could not tell from a tool that answered
/// "cancelled" by itself.
struct CutOffWatch {
    completed: Arc<AtomicBool>,
    cut_off: Arc<AtomicBool>,
}

impl Drop for CutOffWatch {
    fn drop(&mut self) {
        if !self.completed.load(Ordering::SeqCst) {
            self.cut_off.store(true, Ordering::SeqCst);
        }
    }
}

/// A tool that reports when it has started and then waits for the test.
struct GatedTool {
    started: tokio::sync::mpsc::UnboundedSender<()>,
    release: Mutex<Option<tokio::sync::oneshot::Receiver<String>>>,
    cut_off: Arc<AtomicBool>,
    completed: Arc<AtomicBool>,
}

impl GatedTool {
    fn new(
        started: tokio::sync::mpsc::UnboundedSender<()>,
        release: tokio::sync::oneshot::Receiver<String>,
    ) -> Self {
        Self {
            started,
            release: Mutex::new(Some(release)),
            cut_off: Arc::new(AtomicBool::new(false)),
            completed: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl Tool for GatedTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec::new(
            "gated",
            "Wait until the test lets go",
            serde_json::json!({"type": "object", "properties": {}}),
        )
    }

    fn call<'a>(
        &'a self,
        _call: &'a ToolCall,
        _ctx: &'a ToolContext,
    ) -> agent_core::provider::BoxFuture<'a, Result<String>> {
        let watch = CutOffWatch {
            completed: self.completed.clone(),
            cut_off: self.cut_off.clone(),
        };
        let release = self
            .release
            .lock()
            .expect("release slot poisoned")
            .take()
            .expect("one gated call per tool");
        let started = self.started.clone();
        Box::pin(async move {
            let watch = watch;
            let _ = started.send(());
            let text = release.await.unwrap_or_default();
            watch.completed.store(true, Ordering::SeqCst);
            Ok(text)
        })
    }
}

/// One running fixture: the engine, the provider (for its request log), the sink,
/// and the two ends of the gate the test holds the tool on.
struct GatedHarness {
    engine: TurnEngine,
    provider: Arc<ScriptedProvider>,
    sink: Arc<RecordingSink>,
    cut_off: Arc<AtomicBool>,
    started: tokio::sync::mpsc::UnboundedReceiver<()>,
    release: tokio::sync::oneshot::Sender<String>,
}

/// One model step that asks for the gated tool, then an answer that must stay
/// unrequested when the turn stops at the boundary.
fn gated_engine() -> GatedHarness {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call_events("call_1", "gated", "{}"),
        answer_events("this answer must never be requested"),
    ]));
    let (started_tx, started_rx) = tokio::sync::mpsc::unbounded_channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let tool = GatedTool::new(started_tx, release_rx);
    let cut_off = tool.cut_off.clone();
    let mut registry = ToolRegistry::new(Arc::new(AllowAll));
    registry.register(Arc::new(tool));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider.clone(),
        Arc::new(registry),
        sink.clone() as Arc<dyn EventSink>,
    );
    GatedHarness {
        engine,
        provider,
        sink,
        cut_off,
        started: started_rx,
        release: release_tx,
    }
}

#[tokio::test]
async fn abort_cuts_the_running_tool_off_and_fails_the_turn() {
    let GatedHarness {
        engine,
        provider,
        sink,
        cut_off,
        mut started,
        release,
    } = gated_engine();
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("run the gated tool"));
    let cancel = CancelToken::new();
    let token = cancel.clone();

    let turn = tokio::spawn(async move {
        let outcome = engine
            .run_turn(
                "s1",
                "t1",
                &mut transcript,
                &TurnConfig::new("test-model"),
                cancel,
            )
            .await;
        (outcome, transcript)
    });

    // Only once the tool is actually running does the user's Stop land, so the
    // case cannot pass by cancelling before anything started.
    tokio::time::timeout(Duration::from_secs(5), started.recv())
        .await
        .expect("the tool must start")
        .expect("a start signal");
    token.cancel();

    let (outcome, transcript) = tokio::time::timeout(Duration::from_secs(5), turn)
        .await
        .expect("an aborted turn must not wait for the tool")
        .expect("the turn task must not panic");
    let error = outcome.expect_err("an aborted turn is an error, not a graceful stop");
    assert!(matches!(error, AgentError::Cancelled), "got: {error:?}");

    // The tool never answered: its future was dropped while it waited.
    assert!(
        cut_off.load(Ordering::SeqCst),
        "abort abandons the running tool"
    );
    // Its call still owes the model a result, and that result says so.
    let tool_result = &transcript.messages()[2].tool_results()[0];
    assert!(tool_result.is_error);
    assert_eq!(tool_result.content, "cancelled while running");
    // And no further request was issued.
    assert_eq!(provider.requests().len(), 1);
    assert!(sink.events().iter().any(|event| matches!(
        event,
        AgentEvent::Error { code, .. } if code == "TURN_CANCELLED"
    )));
    drop(release);
}

#[tokio::test]
async fn a_graceful_stop_lets_the_tool_finish_and_ends_at_the_boundary() {
    let GatedHarness {
        engine,
        provider,
        sink,
        cut_off,
        mut started,
        release,
    } = gated_engine();
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("run the gated tool"));
    let cancel = CancelToken::new();
    let token = cancel.clone();

    let turn = tokio::spawn(async move {
        let outcome = engine
            .run_turn(
                "s1",
                "t1",
                &mut transcript,
                &TurnConfig::new("test-model"),
                cancel,
            )
            .await;
        (outcome, transcript)
    });

    tokio::time::timeout(Duration::from_secs(5), started.recv())
        .await
        .expect("the tool must start")
        .expect("a start signal");
    // The user stops while the tool runs; main's `agent.stop` sets exactly this.
    token.request_stop();
    // The work the user asked for finishes anyway, and its output is what the
    // transcript records.
    release.send("finished the build".to_string()).ok();

    let (outcome, transcript) = tokio::time::timeout(Duration::from_secs(5), turn)
        .await
        .expect("a stopped turn ends at the boundary")
        .expect("the turn task must not panic");
    let outcome = outcome.expect("a graceful stop is a finished turn, not a failure");

    assert!(outcome.graceful_stop, "the turn reports why it ended");
    assert_eq!(outcome.steps, 1, "one step, then the boundary");
    // Distinguishable from a completed answer: the last message asked for tools.
    assert_eq!(outcome.stop_reason, StopReason::ToolUse);
    // The whole point: the tool ran to completion instead of being cut off.
    assert!(
        !cut_off.load(Ordering::SeqCst),
        "a graceful stop must not abandon the running tool"
    );
    let tool_result = &transcript.messages()[2].tool_results()[0];
    assert!(!tool_result.is_error);
    assert_eq!(tool_result.content, "finished the build");
    // No second model request: the answer is still in the script.
    assert_eq!(
        provider.requests().len(),
        1,
        "a stopped turn issues no further request"
    );
    assert_eq!(provider.remaining(), 1, "the answer was never asked for");
    let roles: Vec<Role> = transcript.messages().iter().map(|m| m.role).collect();
    assert_eq!(roles, vec![Role::User, Role::Assistant, Role::Tool]);
    // The turn ends as a turn, not as an error.
    let events = sink.events();
    assert!(events
        .iter()
        .any(|event| matches!(event, AgentEvent::TurnEnd)));
    assert!(events
        .iter()
        .any(|event| matches!(event, AgentEvent::AgentEnd { .. })));
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, AgentEvent::Error { .. })),
        "nothing failed, so nothing is reported as an error"
    );
}

/// A prompt that is itself over the trigger has to reach the provider as written.
///
/// The checkpoint is for history. The reference estimates the budget with the pending
/// message appended (`automaticCompactionNeeded([incomingUserMessage])`) but its
/// `runCompaction` never sees that message — it is a local, and only enters the
/// transcript once the request has been made. Porting the budget check without that
/// split made a pasted long document the thing being summarized: the model was asked
/// about a document it had never received.
#[tokio::test]
async fn a_prompt_over_the_trigger_reaches_the_provider_intact() {
    // ~318,000 characters is ~90,860 tokens at the kernel's own 3.5 chars/token: over
    // the 83,712 trigger of a 128K window with an 8K output budget (hard limit
    // 111,616), under that hard limit.
    let document = "record 0: the verification code for row 0 is 00000.\n".repeat(6_000);
    assert!(
        document.len() > 300_000,
        "fixture is {} characters, too short to cross the trigger",
        document.len()
    );

    // Two scripted turns: the first answers the request. The second exists so that a
    // regression which *does* compact has a response for its summary request too — the
    // assertion then fails on what the provider was asked, instead of the fixture
    // running out and reporting a misleading error.
    let provider = Arc::new(ScriptedProvider::new(vec![
        answer_events("READY"),
        answer_events("READY"),
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone())
        .with_model_limits(agent_core::context::ModelLimits::new(128_000, 8_192));
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text(document.clone()));

    engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await
        .expect("turn must succeed");

    let requests = provider.requests();
    assert_eq!(
        requests.len(),
        1,
        "the turn made {} provider requests",
        requests.len()
    );
    let sent: String = requests[0]
        .messages
        .iter()
        .map(|message| message.text())
        .collect();
    assert!(
        sent.contains("the verification code for row 0 is 00000"),
        "the prompt must reach the provider, not a summary of it"
    );
    assert!(
        !sent.contains("Objective:"),
        "a checkpoint replaced the prompt instead of the history"
    );

    // With no history to compact, the trigger is crossed but there is nothing the
    // checkpoint may rewrite — it says so instead of consuming the only message.
    let compaction = sink.events().into_iter().find_map(|event| match event {
        AgentEvent::CompactionEnd { ok, error, .. } => Some((ok, error)),
        _ => None,
    });
    let (ok, error) = compaction.expect("the trigger was crossed, so compaction was considered");
    assert!(!ok, "nothing could be compacted, so nothing was");
    assert_eq!(
        error.map(|failure| failure.code).as_deref(),
        Some("COMPACTION_NOTHING_TO_DO")
    );
    assert_eq!(
        transcript.messages().len(),
        2,
        "the user row and the answer: the prompt row was never dropped"
    );
}

/// A prompt larger than the model's whole hard boundary is refused, not sent.
///
/// The checkpoint cannot shrink the prompt itself, and the reference refuses here
/// too: after compaction it re-measures `[incomingUserMessage]` with
/// `automaticCompactionWouldExceedHardLimit` and fails with `CONTEXT_TOO_LARGE`.
/// Sending it instead trades a clear error for whatever the provider says about an
/// oversized request, which reads like a broken model rather than a long prompt.
#[tokio::test]
async fn a_prompt_over_the_hard_limit_is_refused_instead_of_sent() {
    // 700,000 characters ≈ 200,000 tokens: over this window's 111,616 hard limit and
    // over a checkpoint's ability to help, since the prompt is all there is.
    let document = "x".repeat(700_000);

    let provider = Arc::new(ScriptedProvider::new(vec![
        answer_events("READY"),
        answer_events("READY"),
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone())
        .with_model_limits(agent_core::context::ModelLimits::new(128_000, 8_192));
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text(document));

    let result = engine
        .run_turn(
            "s1",
            "t1",
            &mut transcript,
            &TurnConfig::new("test-model"),
            CancelToken::new(),
        )
        .await;

    assert!(
        matches!(result, Err(AgentError::ContextTooLarge)),
        "expected ContextTooLarge, got {:?}",
        result.map(|outcome| outcome.stop_reason)
    );
    assert_eq!(
        provider.requests().len(),
        0,
        "an oversized request must not reach the provider"
    );
    assert!(
        sink.events()
            .iter()
            .any(|event| matches!(event, AgentEvent::Error { .. })),
        "the refusal is reported to the client"
    );
}

#[tokio::test]
async fn an_answer_that_misses_the_schema_is_sent_back_once() {
    // ADR 0427: the first answer fails the schema, the second satisfies it. The
    // turn must not end on the first, and the correction must reach the model as
    // the paths that failed rather than as "try again".
    let provider = Arc::new(ScriptedProvider::new(vec![
        vec![
            StreamEvent::TextDelta("{\"title\": 7}".into()),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
        vec![
            StreamEvent::TextDelta("{\"title\":\"plan\",\"steps\":[]}".into()),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("plan the release"));

    let mut config = TurnConfig::new("test-model");
    config.output_schema = Some(serde_json::json!({
        "type": "object",
        "required": ["title", "steps"],
        "additionalProperties": false,
        "properties": {
            "title": { "type": "string" },
            "steps": { "type": "array" }
        }
    }));

    engine
        .run_turn("s1", "t1", &mut transcript, &config, CancelToken::new())
        .await
        .unwrap();

    assert_eq!(
        provider.requests().len(),
        2,
        "a failed answer costs exactly one more request"
    );
    let verdict = sink
        .events()
        .iter()
        .rev()
        .find_map(|event| match event {
            AgentEvent::AgentEnd {
                structured: Some(verdict),
                ..
            } => Some(verdict.clone()),
            _ => None,
        })
        .expect("the turn reports a verdict");
    assert!(verdict.ok, "{:?}", verdict.errors);
    assert_eq!(verdict.value.expect("value")["title"], serde_json::json!("plan"));

    // The correction is in the transcript, and it names the path that failed.
    let nudge = transcript
        .messages()
        .iter()
        .rev()
        .find(|message| message.role == Role::User && message.id != transcript.messages()[0].id)
        .expect("the corrective message is in the transcript");
    let text = agent_core::turn::assistant_text(&transcript).unwrap_or_default();
    assert!(text.contains("plan"), "the second answer is the one kept: {text}");
    let nudge_text = nudge
        .parts
        .iter()
        .filter_map(|part| match part {
            agent_core::message::ContentPart::Text { text } => Some(text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("");
    assert!(nudge_text.contains("did not match the JSON Schema"), "{nudge_text}");
    assert!(nudge_text.contains("$.title"), "{nudge_text}");
}

#[tokio::test]
async fn a_schema_that_keeps_failing_ends_the_turn_with_the_errors() {
    // One retry, not a loop: the verdict says it failed, and the caller decides
    // whether to spend another turn.
    let provider = Arc::new(ScriptedProvider::new(vec![
        vec![
            StreamEvent::TextDelta("not json at all".into()),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
        vec![
            StreamEvent::TextDelta("still not json".into()),
            StreamEvent::Finish(StopReason::EndTurn),
        ],
    ]));
    let sink = Arc::new(RecordingSink::new());
    let engine = engine(provider.clone(), sink.clone());
    let mut transcript = agent_core::session::Transcript::new();
    transcript.push(Message::user_text("give me JSON"));

    let mut config = TurnConfig::new("test-model");
    config.output_schema = Some(serde_json::json!({ "type": "object" }));

    engine
        .run_turn("s1", "t1", &mut transcript, &config, CancelToken::new())
        .await
        .unwrap();

    assert_eq!(provider.requests().len(), 2, "the retry is bounded at one");
    let verdict = sink
        .events()
        .iter()
        .rev()
        .find_map(|event| match event {
            AgentEvent::AgentEnd {
                structured: Some(verdict),
                ..
            } => Some(verdict.clone()),
            _ => None,
        })
        .expect("a verdict is reported when the schema was given");
    assert!(!verdict.ok);
    assert!(verdict.errors[0].starts_with("answer is not JSON"));
}
