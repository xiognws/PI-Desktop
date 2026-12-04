//! The workflow runner: order, substitution, concurrency, failure (ADR 0433).
//!
//! This module is deliberately ignorant of how a subagent is started. It takes a
//! [`Delegate`] and asks it for one answer at a time; the host binds a real
//! delegate later, and the tests bind a fake one. Everything that can be wrong in
//! a way that wastes money or hangs a run lives here, so it is testable without a
//! model, a network, or a workspace:
//!
//! * steps run in an order that respects `after`, and a step whose dependency
//!   failed is **skipped**, not attempted;
//! * `{{...}}` resolves from declared inputs, earlier step outputs and the value a
//!   fan-out binds — never from anything the model said;
//! * a fan-out respects `maxConcurrency`, and the run respects its agent budget;
//! * the first failure stops the run, and the record says which step it was.
//!
//! A run record is returned rather than an error: "which step failed" is the only
//! useful answer to a failed run of six, so it belongs in the result, not in a
//! panic or a log line nobody reads.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{topological_order, StepBody, Workflow};

/// One subagent request, as the runner understands it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DelegateRequest {
    /// Which workflow step asked, for attribution in logs and records.
    pub step: String,
    /// The rendered prompt.
    pub prompt: String,
    /// A model override from the document, when it has one.
    pub model: Option<String>,
    /// The fan-out value this request belongs to, when it came from one.
    pub fan_out_value: Option<String>,
}

/// How one subagent is started. The host binds the super-agent; tests bind a fake.
pub trait Delegate: Send + Sync {
    fn delegate<'a>(
        &'a self,
        request: DelegateRequest,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>>;
}

/// The notification payload for one step boundary.
///
/// Named and tested on its own because the listener in Electron parses exactly these
/// fields: a shape that only exists inside a closure is a contract nobody can check.
pub fn step_notification(
    workflow_id: &str,
    session_id: Option<&str>,
    step: &StepRun,
) -> serde_json::Value {
    serde_json::json!({
        "workflowId": workflow_id,
        "sessionId": session_id,
        "stepId": step.id,
        "state": step.state,
        "error": step.error,
        "durationMs": step.duration_ms,
    })
}

/// What happened to one step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepState {
    Pending,
    Running,
    Completed,
    Failed,
    /// Not attempted: a dependency failed, or the budget ran out first.
    Skipped,
}

/// One step's record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepRun {
    pub id: String,
    pub state: StepState,
    /// Subagents this step used.
    pub agents: usize,
    /// The step's output, joined for a fan-out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub duration_ms: u64,
}

/// The whole run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub workflow_id: String,
    pub steps: Vec<StepRun>,
    /// Whether every step completed.
    pub ok: bool,
    /// The first step that failed, when one did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<String>,
    pub agents_used: usize,
    pub duration_ms: u64,
}

impl RunRecord {
    pub fn step(&self, id: &str) -> Option<&StepRun> {
        self.steps.iter().find(|step| step.id == id)
    }
}

/// Run a validated workflow.
///
/// Callers are expected to have validated it: a document that did not validate has
/// no order, and executing one anyway would run steps a person never approved.
pub async fn execute<D: Delegate + 'static>(
    workflow: &Workflow,
    inputs: &BTreeMap<String, Value>,
    delegate: Arc<D>,
) -> Result<RunRecord> {
    execute_with_progress(workflow, inputs, delegate, &mut |_| {}).await
}

/// Run a workflow and report every step boundary as it happens.
///
/// The boundary is what a supervisor can act on (ADR 0438): a step that failed is the
/// app's own reason to do something, and a step that completed needs no attention. The
/// callback is synchronous and called inside the step loop, so a caller that forwards
/// it somewhere must not block: it is a notification, not a check point.
pub async fn execute_with_progress<D: Delegate + 'static>(
    workflow: &Workflow,
    inputs: &BTreeMap<String, Value>,
    delegate: Arc<D>,
    on_step: &mut (dyn FnMut(&StepRun) + Send),
) -> Result<RunRecord> {
    let order = topological_order(workflow)
        .ok_or_else(|| anyhow!("INVALID_ARGUMENT: the workflow has a cycle"))?;
    let started = Instant::now();
    let budget = workflow.limits.max_agents();

    let mut outputs: BTreeMap<String, String> = BTreeMap::new();
    let mut records: Vec<StepRun> = Vec::new();
    let mut failed: BTreeSet<String> = BTreeSet::new();
    let mut agents_used = 0usize;
    let mut run_failure: Option<String> = None;

    for id in &order {
        let Some(step) = workflow.steps.iter().find(|step| &step.id == id) else {
            continue;
        };
        let blocked_by = step
            .after
            .iter()
            .find(|dependency| failed.contains(dependency.as_str()));
        if let Some(dependency) = blocked_by {
            failed.insert(step.id.clone());
            let skipped = StepRun {
                id: step.id.clone(),
                state: StepState::Skipped,
                agents: 0,
                output: None,
                error: Some(format!("`{dependency}` did not complete")),
                duration_ms: 0,
            };
            (on_step)(&skipped);
            records.push(skipped);
            continue;
        }

        let step_started = Instant::now();
        let outcome = run_step(
            workflow,
            step_id(step),
            &step.body,
            inputs,
            &outputs,
            delegate.clone(),
            budget.saturating_sub(agents_used),
        )
        .await;
        let duration_ms = step_started.elapsed().as_millis() as u64;

        match outcome {
            Ok(step_output) => {
                agents_used += step_output.agents;
                outputs.insert(step.id.clone(), step_output.text.clone());
                let completed = StepRun {
                    id: step.id.clone(),
                    state: StepState::Completed,
                    agents: step_output.agents,
                    output: Some(step_output.text),
                    error: None,
                    duration_ms,
                };
                (on_step)(&completed);
                records.push(completed);
            }
            Err(error) => {
                let message = error.to_string();
                agents_used += 0;
                failed.insert(step.id.clone());
                let step_failed = StepRun {
                    id: step.id.clone(),
                    state: StepState::Failed,
                    agents: 0,
                    output: None,
                    error: Some(message.clone()),
                    duration_ms,
                };
                (on_step)(&step_failed);
                records.push(step_failed);
                if run_failure.is_none() {
                    run_failure = Some(format!("`{}` failed: {message}", step.id));
                }
            }
        }
    }

    Ok(RunRecord {
        workflow_id: workflow.id.clone(),
        ok: failed.is_empty(),
        failed_step: records
            .iter()
            .find(|step| step.state == StepState::Failed)
            .map(|step| step.id.clone()),
        steps: records,
        agents_used,
        duration_ms: run_failure
            .as_ref()
            .map(|_| started.elapsed().as_millis() as u64)
            .unwrap_or_else(|| started.elapsed().as_millis() as u64),
    })
}

fn step_id(step: &super::WorkflowStep) -> &str {
    &step.id
}

struct StepOutput {
    text: String,
    agents: usize,
}

async fn run_step<D: Delegate + 'static>(
    workflow: &Workflow,
    id: &str,
    body: &StepBody,
    inputs: &BTreeMap<String, Value>,
    outputs: &BTreeMap<String, String>,
    delegate: Arc<D>,
    agents_left: usize,
) -> Result<StepOutput> {
    match body {
        StepBody::Delegate(body) => {
            if agents_left == 0 {
                return Err(anyhow!("the run's agent budget is spent"));
            }
            let prompt = render(&body.prompt, inputs, outputs, None)?;
            let text = delegate
                .delegate(DelegateRequest {
                    step: id.to_string(),
                    prompt,
                    model: body.model.clone(),
                    fan_out_value: None,
                })
                .await?;
            Ok(StepOutput { text, agents: 1 })
        }
        StepBody::FanOut {
            over,
            r#as,
            max_concurrency,
            body,
        } => {
            if agents_left == 0 {
                return Err(anyhow!("the run's agent budget is spent"));
            }
            // A fan-out either fits in what is left or does not run at all: running
            // part of it would report success having reviewed two of five lenses.
            if over.len() > agents_left {
                return Err(anyhow!(
                    "the fan-out needs {} agents and the run has {agents_left} left",
                    over.len()
                ));
            }
            let concurrency = max_concurrency
                .unwrap_or(over.len())
                .clamp(1, workflow.limits.max_agents())
                .min(agents_left.max(1));
            let requests = over
                .iter()
                .map(|value| {
                    let prompt = render(&body.prompt, inputs, outputs, Some((r#as, value)))?;
                    Ok(DelegateRequest {
                        step: id.to_string(),
                        prompt,
                        model: body.model.clone(),
                        fan_out_value: Some(value.clone()),
                    })
                })
                .collect::<Result<Vec<_>>>()?;

            // Bounded fan-out in document order: a batch of at most `concurrency`
            // requests runs at once, and results are placed by index, so a fast
            // subagent cannot reorder the aggregate a person reads.
            let mut collected: Vec<Option<Result<String, String>>> = vec![None; requests.len()];
            let mut index = 0usize;
            let mut first_error: Option<String> = None;
            while index < requests.len() && first_error.is_none() {
                let end = (index + concurrency).min(requests.len());
                let mut set = tokio::task::JoinSet::new();
                for (offset, request) in requests[index..end].iter().cloned().enumerate() {
                    let delegate = delegate.clone();
                    set.spawn(async move {
                        let result = delegate.delegate(request).await.map_err(|e| e.to_string());
                        (index + offset, result)
                    });
                }
                while let Some(joined) = set.join_next().await {
                    match joined {
                        Ok((position, result)) => {
                            if let Some(error) = result.as_ref().err().cloned() {
                                if first_error.is_none() {
                                    first_error = Some(error);
                                }
                            }
                            collected[position] = Some(result);
                        }
                        Err(error) => {
                            if first_error.is_none() {
                                first_error = Some(format!("a subagent task failed: {error}"));
                            }
                        }
                    }
                }
                index = end;
            }
            let mut texts = Vec::new();
            let mut agents = 0usize;
            for (position, value) in over.iter().enumerate() {
                match collected.get(position).cloned().flatten() {
                    Some(Ok(text)) => {
                        agents += 1;
                        texts.push(format!("[{value}]\n{text}"));
                    }
                    Some(Err(error)) => {
                        agents += 1;
                        return Err(anyhow!("fan-out `{value}` failed: {error}"));
                    }
                    None => {
                        return Err(anyhow!(
                            "fan-out `{value}` did not run: an earlier value failed"
                        ))
                    }
                }
            }
            Ok(StepOutput {
                text: texts.join("\n\n"),
                agents,
            })
        }
    }
}

/// `{{name}}` and `{{name.output}}`.
///
/// A fan-out binds one extra name, and only inside its own prompt. An unresolved
/// name is an error rather than an empty string: a prompt that silently loses its
/// subject produces a confident answer about nothing.
pub fn render(
    template: &str,
    inputs: &BTreeMap<String, Value>,
    outputs: &BTreeMap<String, String>,
    binding: Option<(&str, &String)>,
) -> Result<String> {
    let mut rendered = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        rendered.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            return Err(anyhow!("unterminated placeholder"));
        };
        let name = after[..end].trim();
        let base = name.split('.').next().unwrap_or(name).trim();
        let value = if let Some((bound, value)) = binding {
            if base == bound {
                Some(value.clone())
            } else {
                None
            }
        } else {
            None
        }
        .or_else(|| {
            outputs.get(base).cloned().or_else(|| {
                inputs.get(base).map(|value| match value {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                })
            })
        });
        match value {
            Some(value) => rendered.push_str(&value),
            None => return Err(anyhow!("`{name}` does not resolve")),
        }
        rest = &after[end + 2..];
    }
    rendered.push_str(rest);
    Ok(rendered)
}

/// A delegate that never calls a model: it returns the prompt it was given.
///
/// This is what `workflows.dryRun` uses. It makes the plan inspectable — the order,
/// the substitution, the number of subagents — without spending anything, which is
/// the cheapest way to catch a fan-out that would have spawned the wrong work.
pub struct EchoDelegate {
    delay: Duration,
    calls: Mutex<Vec<DelegateRequest>>,
}

impl Default for EchoDelegate {
    fn default() -> Self {
        Self {
            delay: Duration::ZERO,
            calls: Mutex::new(Vec::new()),
        }
    }
}

impl EchoDelegate {
    pub fn with_delay(delay: Duration) -> Self {
        Self {
            delay,
            calls: Mutex::new(Vec::new()),
        }
    }

    pub fn calls(&self) -> Vec<DelegateRequest> {
        self.calls
            .lock()
            .map(|calls| calls.clone())
            .unwrap_or_default()
    }
}

impl Delegate for EchoDelegate {
    fn delegate<'a>(
        &'a self,
        request: DelegateRequest,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            if let Ok(mut calls) = self.calls.lock() {
                calls.push(request.clone());
            }
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            Ok(format!("(would run) {}", request.prompt))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflows::{parse, validate};
    use serde_json::json;

    fn workflow(body: &str) -> Workflow {
        let text = format!(
            r#"{{ "id": "wf", "inputs": [{{ "name": "target", "required": true }}], "steps": {body} }}"#
        );
        let workflow = parse(&text).expect("parses");
        let problems = validate(&workflow);
        assert!(problems.is_empty(), "{problems:?}");
        workflow
    }

    fn inputs() -> BTreeMap<String, Value> {
        BTreeMap::from([("target".to_string(), Value::String("src/app.ts".into()))])
    }

    #[tokio::test]
    async fn steps_run_in_order_and_see_earlier_outputs() {
        let workflow = workflow(
            r#"[
                { "id": "read", "kind": "delegate", "prompt": "Look at {{target}}" },
                { "id": "report", "kind": "delegate", "after": ["read"],
                  "prompt": "Summarise: {{read.output}}" }
            ]"#,
        );
        let delegate = Arc::new(EchoDelegate::default());
        let record = execute(&workflow, &inputs(), delegate.clone())
            .await
            .unwrap();

        assert!(record.ok);
        assert_eq!(record.agents_used, 2);
        let calls = delegate.calls();
        assert_eq!(calls[0].prompt, "Look at src/app.ts");
        assert!(calls[1]
            .prompt
            .starts_with("Summarise: (would run) Look at src/app.ts"));
        assert_eq!(record.steps[0].state, StepState::Completed);
        assert_eq!(record.steps[1].state, StepState::Completed);
    }

    #[test]
    fn the_step_notification_names_the_fields_the_listener_reads() {
        let step = StepRun {
            id: "tests".into(),
            state: StepState::Failed,
            agents: 0,
            output: None,
            error: Some("model refused".into()),
            duration_ms: 12,
        };
        let payload = step_notification("release", Some("s-1"), &step);
        assert_eq!(payload["workflowId"], json!("release"));
        assert_eq!(payload["sessionId"], json!("s-1"));
        assert_eq!(payload["stepId"], json!("tests"));
        assert_eq!(payload["state"], json!("failed"));
        assert_eq!(payload["error"], json!("model refused"));
        assert_eq!(payload["durationMs"], json!(12));
        // No session: the listener falls back to a workflow-scoped thread.
        assert!(step_notification("release", None, &step)["sessionId"].is_null());
    }

    #[tokio::test]
    async fn every_step_boundary_is_reported_as_it_happens() {
        let workflow = workflow(
            r#"[
                { "id": "read", "kind": "delegate", "prompt": "Look at {{target}}" },
                { "id": "report", "kind": "delegate", "after": ["read"],
                  "prompt": "Summarise: {{read.output}}" }
            ]"#,
        );
        let mut seen: Vec<(String, StepState)> = Vec::new();
        let record = execute_with_progress(
            &workflow,
            &inputs(),
            Arc::new(EchoDelegate::default()),
            &mut |step| seen.push((step.id.clone(), step.state)),
        )
        .await
        .unwrap();

        assert!(record.ok);
        // One boundary per step, in execution order: this is the event a supervisor
        // acts on, and it must arrive before the run's record does.
        assert_eq!(
            seen,
            vec![
                ("read".to_string(), StepState::Completed),
                ("report".to_string(), StepState::Completed),
            ]
        );
    }

    #[tokio::test]
    async fn a_skipped_step_is_reported_like_any_other_boundary() {
        // `uses` depends on a step that fails, so it never runs: the boundary is still
        // news, because "it did not even start" is a fact a person reads on the run.
        let workflow = workflow(
            r#"[
                { "id": "read", "kind": "delegate", "prompt": "Look at {{target}}" },
                { "id": "uses", "kind": "delegate", "after": ["read"], "prompt": "Use {{read.output}}" }
            ]"#,
        );
        struct Failing;
        impl Delegate for Failing {
            fn delegate<'a>(
                &'a self,
                request: DelegateRequest,
            ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
                Box::pin(async move {
                    if request.step == "read" {
                        Err(anyhow!("model refused"))
                    } else {
                        Ok("fine".to_string())
                    }
                })
            }
        }
        let mut seen: Vec<StepState> = Vec::new();
        let _ = execute_with_progress(&workflow, &inputs(), Arc::new(Failing), &mut |step| {
            seen.push(step.state)
        })
        .await
        .unwrap();
        assert_eq!(
            seen,
            vec![StepState::Failed, StepState::Skipped],
            "the failure and the step it blocked are both reported"
        );
    }

    #[tokio::test]
    async fn a_fan_out_binds_each_value_and_keeps_document_order() {
        let workflow = workflow(
            r#"[
                { "id": "lenses", "kind": "fanOut", "over": ["security", "tests"], "as": "lens",
                  "maxConcurrency": 2, "prompt": "Review {{target}} for {{lens}}" }
            ]"#,
        );
        let delegate = Arc::new(EchoDelegate::default());
        let record = execute(&workflow, &inputs(), delegate.clone())
            .await
            .unwrap();

        assert!(record.ok);
        assert_eq!(record.agents_used, 2);
        let calls = delegate.calls();
        assert_eq!(calls[0].prompt, "Review src/app.ts for security");
        assert_eq!(calls[1].prompt, "Review src/app.ts for tests");
        let output = record.steps[0].output.clone().unwrap();
        assert!(output.starts_with("[security]"), "{output}");
        assert!(output.contains("[tests]"), "{output}");
    }

    #[tokio::test]
    async fn a_failing_step_stops_the_run_and_skips_its_dependents() {
        struct Failing;
        impl Delegate for Failing {
            fn delegate<'a>(
                &'a self,
                request: DelegateRequest,
            ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
                Box::pin(async move {
                    if request.step == "read" {
                        Err(anyhow!("model refused"))
                    } else {
                        Ok("fine".to_string())
                    }
                })
            }
        }
        let workflow = workflow(
            r#"[
                { "id": "read", "kind": "delegate", "prompt": "read" },
                { "id": "uses", "kind": "delegate", "after": ["read"], "prompt": "use" },
                { "id": "independent", "kind": "delegate", "prompt": "alone" }
            ]"#,
        );
        let record = execute(&workflow, &inputs(), Arc::new(Failing))
            .await
            .unwrap();

        assert!(!record.ok);
        assert_eq!(record.failed_step.as_deref(), Some("read"));
        assert_eq!(record.step("read").unwrap().state, StepState::Failed);
        assert_eq!(record.step("uses").unwrap().state, StepState::Skipped);
        // A step that does not depend on the failure still runs.
        assert_eq!(
            record.step("independent").unwrap().state,
            StepState::Completed
        );
    }

    #[tokio::test]
    async fn the_agent_budget_is_enforced_across_steps() {
        let workflow = workflow(
            r#"[
                { "id": "one", "kind": "delegate", "prompt": "a" },
                { "id": "two", "kind": "fanOut", "over": ["x", "y"], "as": "v", "prompt": "b {{v}}" }
            ]"#,
        );
        let mut workflow = workflow;
        workflow.limits.max_agents = Some(2);
        let delegate = Arc::new(EchoDelegate::default());
        let record = execute(&workflow, &inputs(), delegate.clone())
            .await
            .unwrap();

        // Only the first step ran: the fan-out needs two agents, one is left, so it
        // refuses before spawning anything rather than reviewing half the list.
        assert_eq!(record.agents_used, 1);
        assert!(
            !record.ok,
            "a fan-out may not exceed the run's agent budget"
        );
        assert_eq!(record.step("two").unwrap().state, StepState::Failed);
        assert!(record
            .step("two")
            .unwrap()
            .error
            .as_deref()
            .unwrap()
            .contains("has 1 left"));
    }

    #[tokio::test]
    async fn a_fan_out_respects_its_concurrency_limit() {
        struct Slow {
            live: Arc<Mutex<usize>>,
            peak: Arc<Mutex<usize>>,
        }
        impl Delegate for Slow {
            fn delegate<'a>(
                &'a self,
                _request: DelegateRequest,
            ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
                Box::pin(async move {
                    {
                        let mut live = self.live.lock().unwrap();
                        *live += 1;
                        let mut peak = self.peak.lock().unwrap();
                        if *live > *peak {
                            *peak = *live;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    *self.live.lock().unwrap() -= 1;
                    Ok("done".to_string())
                })
            }
        }
        let peak = Arc::new(Mutex::new(0usize));
        let delegate = Arc::new(Slow {
            live: Arc::new(Mutex::new(0)),
            peak: peak.clone(),
        });
        let workflow = workflow(
            r#"[
                { "id": "fan", "kind": "fanOut", "over": ["a","b","c","d"], "as": "v",
                  "maxConcurrency": 2, "prompt": "work {{v}}" }
            ]"#,
        );
        let record = execute(&workflow, &inputs(), delegate).await.unwrap();

        assert!(record.ok);
        assert_eq!(record.agents_used, 4);
        assert!(
            *peak.lock().unwrap() <= 2,
            "concurrency peaked at {}",
            *peak.lock().unwrap()
        );
    }

    #[tokio::test]
    async fn an_unresolved_placeholder_fails_instead_of_rendering_blank() {
        let inputs = BTreeMap::new();
        let error = render("do {{thing}}", &inputs, &BTreeMap::new(), None).unwrap_err();
        assert!(error.to_string().contains("does not resolve"));
    }

    #[tokio::test]
    async fn rendering_covers_inputs_outputs_and_the_fan_out_binding() {
        let inputs = BTreeMap::from([("target".to_string(), Value::String("a.ts".into()))]);
        let outputs = BTreeMap::from([("read".to_string(), "the file".into())]);
        let rendered = render(
            "{{target}} | {{read.output}} | {{lens}}",
            &inputs,
            &outputs,
            Some(("lens", &"security".to_string())),
        )
        .unwrap();
        assert_eq!(rendered, "a.ts | the file | security");
    }
}
