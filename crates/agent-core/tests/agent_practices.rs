//! The tool-use and spend disciplines, exercised through the real turn entry point.
//!
//! Each test here is one practice a top-tier agent runtime has and a naive loop
//! does not: a spending ceiling that stops the turn, a warning that reaches the
//! model before the ceiling, a definition-of-done nudge, repeat suppression for an
//! identical read, and concurrent execution of a step's independent calls.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use agent_core::budget::RunBudget;
use agent_core::provider::scripted::ScriptedProvider;
use agent_core::tool_use::RepeatPolicy;
use agent_core::verify::{CompletionPolicy, NARRATION_NUDGE, VERIFICATION_NUDGE};
use agent_core::{
    AgentEvent, AllowAll, CancelToken, EventSink, Provider, RecordingSink, Result, Role,
    StopReason, StreamEvent, Tool, ToolCall, ToolContext, ToolRegistry, ToolSpec, TurnConfig,
    TurnEngine, Usage,
};
use serde_json::Value;

/// A tool that counts its calls and can be made slow.
struct CountingTool {
    name: &'static str,
    calls: Arc<AtomicUsize>,
    delay: Duration,
}

impl Tool for CountingTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec::new(
            self.name,
            "A test tool.",
            serde_json::json!({"type": "object", "properties": {"path": {"type": "string"}}}),
        )
    }

    fn call<'a>(
        &'a self,
        call: &'a ToolCall,
        _ctx: &'a ToolContext,
    ) -> agent_core::provider::BoxFuture<'a, Result<String>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            let path = call
                .arguments
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("file");
            Ok(format!("contents of {path}"))
        })
    }
}

fn registry(tools: Vec<Arc<dyn Tool>>) -> Arc<ToolRegistry> {
    let mut registry = ToolRegistry::new(Arc::new(AllowAll));
    for tool in tools {
        registry.register(tool);
    }
    Arc::new(registry)
}

fn counting(name: &'static str, calls: &Arc<AtomicUsize>) -> Arc<dyn Tool> {
    Arc::new(CountingTool {
        name,
        calls: calls.clone(),
        delay: Duration::ZERO,
    })
}

fn answer(text: &str) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta(text.into()),
        StreamEvent::Finish(StopReason::EndTurn),
    ]
}

fn answer_with_usage(text: &str, input: u64, output: u64) -> Vec<StreamEvent> {
    vec![
        StreamEvent::TextDelta(text.into()),
        StreamEvent::Usage(Usage {
            input_tokens: input,
            output_tokens: output,
            ..Usage::default()
        }),
        StreamEvent::Finish(StopReason::EndTurn),
    ]
}

fn tool_call(id: &str, name: &str, arguments: &str) -> Vec<StreamEvent> {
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

fn two_calls(first: (&str, &str, &str), second: (&str, &str, &str)) -> Vec<StreamEvent> {
    vec![
        StreamEvent::ToolCallStart {
            index: 0,
            id: first.0.into(),
            name: first.1.into(),
        },
        StreamEvent::ToolCallDelta {
            index: 0,
            arguments_delta: first.2.into(),
        },
        StreamEvent::ToolCallStart {
            index: 1,
            id: second.0.into(),
            name: second.1.into(),
        },
        StreamEvent::ToolCallDelta {
            index: 1,
            arguments_delta: second.2.into(),
        },
        StreamEvent::Finish(StopReason::ToolUse),
    ]
}

async fn run(
    engine: TurnEngine,
    transcript: &mut agent_core::session::Transcript,
) -> Result<agent_core::TurnOutcome> {
    engine
        .run_turn(
            "s1",
            "t1",
            transcript,
            &TurnConfig::new("m"),
            CancelToken::new(),
        )
        .await
}

#[tokio::test]
async fn a_token_ceiling_stops_the_turn_with_a_code() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        answer_with_usage("first", 900, 100),
        answer("second"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink.clone() as Arc<dyn EventSink>,
    )
    .with_budget(RunBudget::tokens(500));
    let mut transcript = agent_core::session::Transcript::new();
    let error = run(engine, &mut transcript).await.unwrap_err();
    assert_eq!(error.code(), "BUDGET_EXHAUSTED", "{error}");
    assert!(error.to_string().contains("1000 of 500"), "{error}");
    let errors: Vec<String> = sink
        .events()
        .into_iter()
        .filter_map(|event| match event {
            agent_core::AgentEvent::Error { code, .. } => Some(code),
            _ => None,
        })
        .collect();
    assert_eq!(errors, vec!["BUDGET_EXHAUSTED"]);
}

#[tokio::test]
async fn the_warning_reaches_the_model_before_the_ceiling_does() {
    // The warning is issued at the *next* step, because that is the first moment
    // there is still work to wrap up: a one-step turn that answers immediately has
    // nothing to stop.
    let mut first = tool_call("call_1", "Read", "{\"path\":\"a.rs\"}");
    first.insert(
        2,
        StreamEvent::Usage(Usage {
            input_tokens: 850,
            output_tokens: 0,
            ..Usage::default()
        }),
    );
    let provider = Arc::new(ScriptedProvider::new(vec![first, answer("wrapping up")]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider.clone() as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink.clone() as Arc<dyn EventSink>,
    )
    .with_budget(RunBudget::tokens(1_000));
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();
    assert_eq!(outcome.steps, 2);
    let warning = transcript
        .messages()
        .iter()
        .find(|message| message.role == Role::User && message.text().contains("[run budget]"))
        .expect("the warning reached the model as a user row");
    assert!(warning.text().contains("do not start new work"));
}

#[tokio::test]
async fn an_edit_without_a_check_is_sent_back_once() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call("call_1", "Edit", "{\"path\":\"src/main.rs\"}"),
        answer("done!"),
        answer("done — cargo test passed"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider.clone() as Arc<dyn Provider>,
        registry(vec![counting("Edit", &calls)]),
        sink.clone() as Arc<dyn EventSink>,
    )
    .with_completion(CompletionPolicy::default());
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();
    assert_eq!(outcome.steps, 3, "the turn was reopened once");
    let nudge = transcript
        .messages()
        .iter()
        .find(|message| message.text().starts_with("Before you report this as done"));
    assert!(nudge.is_some(), "the verification nudge was delivered");
    assert_eq!(nudge.unwrap().text(), VERIFICATION_NUDGE);
    // Delivered to the model, not to the renderer: every persisted user row is
    // drawn as a bubble the user is assumed to have typed, which is how this
    // sentence used to appear in the middle of real conversations.
    assert!(
        !sink.events().iter().any(|event| matches!(
            event,
            AgentEvent::MessageStart { message } | AgentEvent::MessageEnd { message }
                if message.text().starts_with("Before you report this as done")
        )),
        "the verification nudge is model-only and must not be published as a row"
    );
    assert!(transcript
        .messages()
        .iter()
        .any(|message| message.text().contains("cargo test passed")));
}

#[tokio::test]
async fn a_turn_that_announces_its_next_step_is_sent_back_to_take_it() {
    // The field failure: the model writes "Let me look at the failing test:" — a
    // real sentence, a real step, and no tool call after it. The turn ends there
    // and the session sits idle until the user asks again.
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call("call_1", "Read", "{\"path\":\"src/main.rs\"}"),
        answer("Let me read the failing test:"),
        tool_call("call_2", "Read", "{\"path\":\"src/lib.rs\"}"),
        answer("done — both files read, the panic is in lib.rs"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink.clone() as Arc<dyn EventSink>,
    )
    .with_completion(CompletionPolicy::default());
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();

    assert_eq!(outcome.steps, 4, "the announcement reopened the turn once");
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "the step the model announced actually ran"
    );
    let nudge = transcript
        .messages()
        .iter()
        .find(|message| message.text() == NARRATION_NUDGE)
        .expect("the narration nudge reached the model");
    assert!(nudge.text().contains("instead of doing it"));
    // Harness speech: never published as a row the user is assumed to have typed.
    assert!(
        !sink.events().iter().any(|event| matches!(
            event,
            AgentEvent::MessageStart { message } | AgentEvent::MessageEnd { message }
                if message.text() == NARRATION_NUDGE
        )),
        "the narration nudge is model-only"
    );
    assert!(transcript
        .messages()
        .iter()
        .any(|message| message.text().contains("the panic is in lib.rs")));
}

#[tokio::test]
async fn a_turn_that_asks_to_be_allowed_to_continue_is_sent_back_too() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        answer("\u{9700}\u{8981}\u{6211}\u{7ee7}\u{7eed}\u{8bfb}\u{4e0b}\u{53bb}\u{5417}\u{ff1f}"),
        tool_call("call_2", "Read", "{\"path\":\"docs/adr/0412-session-ledger.md\"}"),
        answer("\u{8bfb}\u{5b8c}\u{4e86}\u{ff1a}\u{53f0}\u{8d26}\u{6bcf}\u{4f1a}\u{8bdd}\u{4fdd}\u{7559} 500 \u{6761}"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink as Arc<dyn EventSink>,
    )
    .with_completion(CompletionPolicy::default());
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();

    assert_eq!(outcome.steps, 3);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_check_after_the_edit_needs_no_nudge() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call("call_1", "Edit", "{\"path\":\"src/main.rs\"}"),
        tool_call("call_2", "Bash", "{\"command\":\"cargo test\"}"),
        answer("verified"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Edit", &calls), counting("Bash", &calls)]),
        sink as Arc<dyn EventSink>,
    )
    .with_completion(CompletionPolicy::default());
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();
    assert_eq!(outcome.steps, 3);
    assert!(!transcript
        .messages()
        .iter()
        .any(|message| message.text().starts_with("Before you report this as done")));
}

#[tokio::test]
async fn an_identical_read_is_answered_from_the_turn_cache() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        tool_call("call_1", "Read", "{\"path\":\"a.rs\"}"),
        tool_call("call_2", "Read", "{\"path\":\"a.rs\"}"),
        answer("read it"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink as Arc<dyn EventSink>,
    )
    .with_repeat_suppression(RepeatPolicy::default());
    let mut transcript = agent_core::session::Transcript::new();
    let outcome = run(engine, &mut transcript).await.unwrap();
    assert_eq!(calls.load(Ordering::SeqCst), 1, "the tool ran once");
    assert_eq!(outcome.tool_calls, 2, "both calls are recorded");
    let tool_results: Vec<String> = transcript
        .messages()
        .iter()
        .flat_map(|message| message.tool_results())
        .map(|result| result.content.clone())
        .collect();
    assert_eq!(tool_results.len(), 2);
    assert!(tool_results[1].contains("already ran earlier in this turn"));
    assert!(
        tool_results[1].ends_with("contents of a.rs"),
        "the tool's own text is unchanged after the notice: {}",
        tool_results[1]
    );
}

#[tokio::test]
async fn a_steps_independent_calls_run_concurrently_in_call_order() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        two_calls(
            ("call_1", "Read", "{\"path\":\"a.rs\"}"),
            ("call_2", "Read", "{\"path\":\"b.rs\"}"),
        ),
        answer("both read"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let slow = Arc::new(CountingTool {
        name: "Read",
        calls: calls.clone(),
        delay: Duration::from_millis(120),
    });
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![slow]),
        sink as Arc<dyn EventSink>,
    )
    .with_parallel_tool_calls(true);
    let mut transcript = agent_core::session::Transcript::new();
    let started = Instant::now();
    run(engine, &mut transcript).await.unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_millis(220),
        "two 120ms calls took {elapsed:?}: they did not run together"
    );
    let contents: Vec<String> = transcript
        .messages()
        .iter()
        .flat_map(|message| message.tool_results())
        .map(|result| result.content.clone())
        .collect();
    assert_eq!(
        contents,
        vec![
            "contents of a.rs".to_string(),
            "contents of b.rs".to_string()
        ],
        "the transcript keeps call order, not completion order"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_sequential_engine_is_the_default() {
    let provider = Arc::new(ScriptedProvider::new(vec![
        two_calls(
            ("call_1", "Read", "{\"path\":\"a.rs\"}"),
            ("call_2", "Read", "{\"path\":\"b.rs\"}"),
        ),
        answer("both read"),
    ]));
    let calls = Arc::new(AtomicUsize::new(0));
    let slow = Arc::new(CountingTool {
        name: "Read",
        calls: calls.clone(),
        delay: Duration::from_millis(80),
    });
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![slow]),
        sink as Arc<dyn EventSink>,
    );
    let mut transcript = agent_core::session::Transcript::new();
    let started = Instant::now();
    run(engine, &mut transcript).await.unwrap();
    assert!(
        started.elapsed() >= Duration::from_millis(150),
        "without the opt-in the calls stay sequential"
    );
}

#[tokio::test]
async fn the_budget_is_reported_through_a_status_event() {
    let provider = Arc::new(ScriptedProvider::new(vec![answer_with_usage("hi", 10, 5)]));
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(RecordingSink::new());
    let engine = TurnEngine::new(
        provider as Arc<dyn Provider>,
        registry(vec![counting("Read", &calls)]),
        sink.clone() as Arc<dyn EventSink>,
    )
    .with_budget(RunBudget::tokens(1_000));
    let mut transcript = agent_core::session::Transcript::new();
    run(engine, &mut transcript).await.unwrap();
    let statuses: Vec<Value> = sink
        .snapshot()
        .into_iter()
        .filter_map(|envelope| match envelope.event {
            agent_core::AgentEvent::Status { status } => Some(status),
            _ => None,
        })
        .collect();
    assert!(!statuses.is_empty());
    assert_eq!(statuses.last().unwrap()["budget"]["usedTokens"], 15);
    assert_eq!(statuses.last().unwrap()["budget"]["maxTokens"], 1_000);
}
