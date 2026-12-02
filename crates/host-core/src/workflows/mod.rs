//! Workflow documents: the plan a team commits, validated before anything runs
//! (ADR 0433).
//!
//! The orchestration itself lives in the runner; this module is the part that can
//! be wrong in a way that costs money or hangs a run, and it is therefore the part
//! that is validated eagerly and tested without executing anything:
//!
//! * names resolve — a step may only reference a declared input or an earlier step;
//! * the graph is acyclic — a workflow that waits on itself never starts, and the
//!   user should hear that when they save it;
//! * the budget is bounded — steps, agents and per-fan-out concurrency, because a
//!   document is a plan and not a way to spend an unbounded amount of someone
//!   else's tokens.
//!
//! Every problem is collected rather than thrown on first sight: a person fixing a
//! document wants the whole list.

pub mod runs;
pub mod runner;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Most steps one document may declare.
pub const MAX_STEPS: usize = 32;
/// Most subagents one run may use, across every step.
pub const MAX_AGENTS: usize = 8;
/// Where a workspace keeps its workflows.
pub const WORKFLOW_DIR: &str = ".pi/workflows";

/// One declared input of a workflow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowInput {
    pub name: String,
    #[serde(default)]
    pub required: bool,
}

/// The work of one subagent: a prompt, and an optional model override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegateBody {
    pub prompt: String,
    #[serde(default)]
    pub model: Option<String>,
}

/// A step's work: one subagent, or the same subagent repeated over a list.
///
/// `prompt` sits directly on the step in both cases, so a fan-out reads as "this
/// prompt, once per value" rather than as a wrapper around a body. A fan-out of
/// fan-outs is not expressible, which is deliberate: it multiplies without an
/// obvious bound.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StepBody {
    /// One subagent with this prompt.
    Delegate(DelegateBody),
    /// The same prompt once per value of `over`, with `as` bound to each value.
    #[serde(rename_all = "camelCase")]
    FanOut {
        over: Vec<String>,
        /// The placeholder name each value is bound to.
        r#as: String,
        #[serde(default)]
        max_concurrency: Option<usize>,
        #[serde(flatten)]
        body: DelegateBody,
    },
}

/// One step of a workflow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowStep {
    pub id: String,
    #[serde(flatten)]
    pub body: StepBody,
    /// Steps that must finish before this one starts.
    #[serde(default)]
    pub after: Vec<String>,
}

/// The declared budget of a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowLimits {
    #[serde(default)]
    pub max_steps: Option<usize>,
    #[serde(default)]
    pub max_agents: Option<usize>,
}

impl WorkflowLimits {
    pub fn max_steps(&self) -> usize {
        self.max_steps.unwrap_or(MAX_STEPS).clamp(1, MAX_STEPS)
    }

    pub fn max_agents(&self) -> usize {
        self.max_agents.unwrap_or(MAX_AGENTS).clamp(1, MAX_AGENTS)
    }
}

/// A workflow document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Workflow {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub inputs: Vec<WorkflowInput>,
    pub steps: Vec<WorkflowStep>,
    #[serde(default)]
    pub limits: WorkflowLimits,
}

/// One problem with a document, named by the step it belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowProblem {
    /// The step id, or `""` for a document-level problem.
    pub step: String,
    pub message: String,
}

impl WorkflowProblem {
    fn new(step: &str, message: impl Into<String>) -> Self {
        Self {
            step: step.to_string(),
            message: message.into(),
        }
    }
}

/// Read a document. Parse errors are problems, not exceptions, so a caller lists
/// them the same way as the semantic ones.
pub fn parse(text: &str) -> std::result::Result<Workflow, Vec<WorkflowProblem>> {
    serde_json::from_str::<Workflow>(text).map_err(|error| {
        vec![WorkflowProblem::new(
            "",
            format!("not a workflow document: {error}"),
        )]
    })
}

/// Everything wrong with a parsed document.
pub fn validate(workflow: &Workflow) -> Vec<WorkflowProblem> {
    let mut problems = Vec::new();

    if workflow.id.trim().is_empty() {
        problems.push(WorkflowProblem::new("", "the workflow needs an id"));
    }
    if workflow.steps.is_empty() {
        problems.push(WorkflowProblem::new("", "the workflow has no steps"));
    }
    if workflow.steps.len() > MAX_STEPS {
        problems.push(WorkflowProblem::new(
            "",
            format!(
                "{} steps is more than the {MAX_STEPS} a document may declare",
                workflow.steps.len()
            ),
        ));
    }

    // Duplicate ids make every reference ambiguous, so they are checked before
    // anything resolves a name.
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for step in &workflow.steps {
        if step.id.trim().is_empty() {
            problems.push(WorkflowProblem::new("", "a step needs an id"));
            continue;
        }
        if !seen.insert(step.id.as_str()) {
            problems.push(WorkflowProblem::new(
                &step.id,
                format!("two steps share the id `{}`", step.id),
            ));
        }
    }
    if problems.iter().any(|problem| problem.step.is_empty()) {
        // Ids are the basis of every other check; running them on a document that
        // failed this one produces noise instead of information.
        return problems;
    }

    let declared_inputs: BTreeSet<&str> = workflow
        .inputs
        .iter()
        .map(|input| input.name.as_str())
        .collect();
    let step_ids: BTreeSet<&str> = workflow.steps.iter().map(|step| step.id.as_str()).collect();
    let order = topological_order(workflow);
    if order.is_none() {
        problems.push(WorkflowProblem::new(
            "",
            "the steps form a cycle, so nothing could ever start",
        ));
    }
    let order = order.unwrap_or_default();
    let position: BTreeMap<&str, usize> = order
        .iter()
        .enumerate()
        .map(|(index, id)| (id.as_str(), index))
        .collect();

    let mut agents = 0usize;
    for step in &workflow.steps {
        for dependency in &step.after {
            if !step_ids.contains(dependency.as_str()) {
                problems.push(WorkflowProblem::new(
                    &step.id,
                    format!("`after` names `{dependency}`, which is not a step"),
                ));
            } else if dependency == &step.id {
                problems.push(WorkflowProblem::new(
                    &step.id,
                    "a step cannot wait on itself",
                ));
            } else if let (Some(&own), Some(&other)) = (
                position.get(step.id.as_str()),
                position.get(dependency.as_str()),
            ) {
                if other >= own {
                    problems.push(WorkflowProblem::new(
                        &step.id,
                        format!("`{dependency}` runs at or after this step"),
                    ));
                }
            }
        }

        let binding = match &step.body {
            StepBody::FanOut { r#as, .. } => Some(r#as.as_str()),
            StepBody::Delegate(_) => None,
        };
        for name in placeholders(&step.body) {
            // The value a fan-out binds is as real as an input inside its own
            // prompt; it is the only name that exists without being declared.
            if binding == Some(name.as_str()) {
                continue;
            }
            // A placeholder may name an input or a step that runs earlier; anything
            // else is a typo that would render as an empty string at run time.
            let known_step = step_ids.contains(name.as_str());
            let known_input = declared_inputs.contains(name.as_str());
            if !known_step && !known_input {
                problems.push(WorkflowProblem::new(
                    &step.id,
                    format!("`{{{{{name}}}}}` names neither an input nor a step"),
                ));
                continue;
            }
            if known_step {
                if name == step.id.as_str() {
                    problems.push(WorkflowProblem::new(
                        &step.id,
                        "a step cannot use its own output",
                    ));
                } else if let (Some(&own), Some(&other)) =
                    (position.get(step.id.as_str()), position.get(name.as_str()))
                {
                    if other >= own {
                        problems.push(WorkflowProblem::new(
                            &step.id,
                            format!("`{name}` runs at or after this step"),
                        ));
                    }
                }
            }
        }

        agents += step_agent_cost(step, workflow.limits.max_agents(), &mut problems);
    }

    if agents > workflow.limits.max_agents() {
        problems.push(WorkflowProblem::new(
            "",
            format!(
                "the steps need {agents} agents, more than the {} this run allows",
                workflow.limits.max_agents()
            ),
        ));
    }

    problems
}

/// Agents a step would use, and its own structural problems.
fn step_agent_cost(
    step: &WorkflowStep,
    max_agents: usize,
    problems: &mut Vec<WorkflowProblem>,
) -> usize {
    match &step.body {
        StepBody::Delegate(body) => {
            if body.prompt.trim().is_empty() {
                problems.push(WorkflowProblem::new(&step.id, "the prompt is empty"));
            }
            1
        }
        StepBody::FanOut {
            over,
            r#as,
            body,
            max_concurrency,
        } => {
            if body.prompt.trim().is_empty() {
                problems.push(WorkflowProblem::new(&step.id, "the prompt is empty"));
            }
            if over.is_empty() {
                problems.push(WorkflowProblem::new(
                    &step.id,
                    "a fan-out over nothing reports success having done nothing",
                ));
                return 0;
            }
            if r#as.trim().is_empty() {
                problems.push(WorkflowProblem::new(
                    &step.id,
                    "a fan-out needs a name to bind each value to",
                ));
            }
            if let Some(concurrency) = max_concurrency {
                if *concurrency == 0 {
                    problems.push(WorkflowProblem::new(
                        &step.id,
                        "maxConcurrency must be at least 1",
                    ));
                } else if *concurrency > max_agents {
                    problems.push(WorkflowProblem::new(
                        &step.id,
                        format!("maxConcurrency {concurrency} is more than the {max_agents} agents a run allows"),
                    ));
                }
            }
            over.len()
        }
    }
}

/// Every `{{name}}` referenced by a step's body.
fn placeholders(body: &StepBody) -> Vec<String> {
    fn scan(prompt: &str, found: &mut Vec<String>) {
        let mut rest = prompt;
        while let Some(start) = rest.find("{{") {
            let after = &rest[start + 2..];
            let Some(end) = after.find("}}") else { break };
            let name = after[..end].trim();
            // `.output` and similar suffixes select a part of a value; the name
            // before the dot is what must resolve.
            let base = name.split('.').next().unwrap_or(name).trim();
            if !base.is_empty() {
                found.push(base.to_string());
            }
            rest = &after[end + 2..];
        }
    }
    let mut found = Vec::new();
    match body {
        StepBody::Delegate(body) => scan(&body.prompt, &mut found),
        StepBody::FanOut { body, .. } => scan(&body.prompt, &mut found),
    }
    found
}

/// Step ids in an order that respects `after`, or `None` when the graph has a
/// cycle. Ties keep document order so a run is reproducible.
pub fn topological_order(workflow: &Workflow) -> Option<Vec<String>> {
    let mut remaining: Vec<&WorkflowStep> = workflow.steps.iter().collect();
    let mut done: Vec<String> = Vec::new();
    let mut placed: BTreeSet<&str> = BTreeSet::new();

    while !remaining.is_empty() {
        let before = remaining.len();
        let mut index = 0;
        while index < remaining.len() {
            let step = remaining[index];
            let ready = step.after.iter().all(|dependency| {
                placed.contains(dependency.as_str())
                    || !workflow.steps.iter().any(|s| &s.id == dependency)
            });
            if ready {
                let step = remaining.remove(index);
                placed.insert(step.id.as_str());
                done.push(step.id.clone());
            } else {
                index += 1;
            }
        }
        if remaining.len() == before {
            return None;
        }
    }
    Some(done)
}

/// Load every workflow a workspace declares.
///
/// A document that does not parse is reported with its path rather than skipped:
/// a workflow that silently does not exist is the failure mode this feature would
/// otherwise introduce.
pub fn list(workspace: &Path) -> Vec<Value> {
    let dir = workspace.join(WORKFLOW_DIR);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    for path in paths {
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        let text = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(error) => {
                rows.push(serde_json::json!({
                    "file": name,
                    "path": path.to_string_lossy(),
                    "problems": [ { "step": "", "message": format!("could not be read: {error}") } ],
                }));
                continue;
            }
        };
        match parse(&text) {
            Ok(workflow) => {
                let problems = validate(&workflow);
                rows.push(serde_json::json!({
                    "file": name,
                    "path": path.to_string_lossy(),
                    "id": workflow.id,
                    "title": workflow.title,
                    "steps": workflow.steps.len(),
                    "valid": problems.is_empty(),
                    "problems": problems,
                }));
            }
            Err(problems) => rows.push(serde_json::json!({
                "file": name,
                "path": path.to_string_lossy(),
                "problems": problems,
            })),
        }
    }
    rows
}

/// The execution plan a runtime executes: order, templates, and where each
/// placeholder's value comes from.
///
/// Parsing stays here — the runtime is handed a list of names and their sources,
/// never a template it has to interpret. That keeps one implementation of the
/// `{{...}}` language, which is the only way "validated" and "executed" can mean
/// the same thing.
pub fn plan(workflow: &Workflow) -> Value {
    let order = topological_order(workflow).unwrap_or_default();
    let inputs: BTreeSet<&str> = workflow
        .inputs
        .iter()
        .map(|input| input.name.as_str())
        .collect();
    let steps: Vec<Value> = order
        .iter()
        .filter_map(|id| workflow.steps.iter().find(|step| &step.id == id))
        .map(|step| {
            let (over, binding, concurrency, body) = match &step.body {
                StepBody::Delegate(body) => (Vec::new(), None, 1usize, body),
                StepBody::FanOut {
                    over,
                    r#as,
                    max_concurrency,
                    body,
                } => (
                    over.clone(),
                    Some(r#as.clone()),
                    max_concurrency.unwrap_or(over.len()).max(1),
                    body,
                ),
            };
            let bindings: Vec<Value> = placeholders(&step.body)
                .into_iter()
                .map(|name| {
                    if inputs.contains(name.as_str()) {
                        json!({ "name": name, "source": "input" })
                    } else if let Some(bound) = binding.as_deref() {
                        if bound == name {
                            return json!({ "name": name, "source": "fanOut" });
                        }
                        json!({ "name": name, "source": "step", "step": name })
                    } else {
                        json!({ "name": name, "source": "step", "step": name })
                    }
                })
                .collect();
            json!({
                "id": step.id,
                "after": step.after,
                "kind": if over.is_empty() { "delegate" } else { "fanOut" },
                "template": body.prompt,
                "model": body.model,
                "over": over,
                "binding": binding,
                "maxConcurrency": concurrency,
                "bindings": bindings,
            })
        })
        .collect();
    json!({
        "id": workflow.id,
        "order": order,
        "steps": steps,
        "maxAgents": workflow.limits.max_agents(),
        "maxSteps": workflow.limits.max_steps(),
    })
}

/// Load the document named by `id` in `workspace`.
///
/// The id becomes a file name, so it is checked before it is joined: a separator
/// or `..` would otherwise read a file outside the folder.
pub fn load(workspace: &Path, id: &str) -> Result<Workflow> {
    if id.is_empty()
        || id.contains('/')
        || id.contains(std::path::MAIN_SEPARATOR)
        || id.contains("..")
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(anyhow!(
            "INVALID_ARGUMENT: workflow id escapes the workflow folder"
        ));
    }
    let path = workspace.join(WORKFLOW_DIR).join(format!("{id}.json"));
    let text =
        std::fs::read_to_string(&path).map_err(|error| anyhow!("WORKFLOW_NOT_FOUND: {error}"))?;
    parse(&text).map_err(|problems| {
        anyhow!(
            "INVALID_ARGUMENT: {}",
            problems
                .iter()
                .map(|problem| problem.message.clone())
                .collect::<Vec<_>>()
                .join("; ")
        )
    })
}

/// Validate the document named by `id` in `workspace`, for the RPC surface.
pub fn validate_in_workspace(workspace: &Path, id: &str) -> Result<Value> {
    let workflow = load(workspace, id)?;
    let problems = validate(&workflow);
    Ok(serde_json::json!({
        "id": workflow.id,
        "valid": problems.is_empty(),
        "problems": problems,
        "order": topological_order(&workflow).unwrap_or_default(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(steps: &str) -> String {
        format!(
            r#"{{ "id": "review", "title": "Review", "inputs": [{{ "name": "target", "required": true }}], "steps": {steps} }}"#
        )
    }

    fn problems_of(text: &str) -> Vec<String> {
        let workflow = parse(text).expect("parses");
        validate(&workflow)
            .into_iter()
            .map(|problem| problem.message)
            .collect()
    }

    #[test]
    fn a_fan_out_then_aggregate_document_is_valid() {
        let workflow = parse(&document(
            r#"[
                { "id": "lenses", "kind": "fanOut", "over": ["security", "tests"], "as": "lens",
                  "maxConcurrency": 2,
                  "prompt": "Review {{target}} for {{lens}}" },
                { "id": "summary", "kind": "delegate", "after": ["lenses"],
                  "prompt": "Summarise {{lenses.output}}" }
            ]"#,
        ))
        .expect("parses");
        assert!(validate(&workflow).is_empty(), "{:?}", validate(&workflow));
        assert_eq!(
            topological_order(&workflow).unwrap(),
            vec!["lenses".to_string(), "summary".to_string()]
        );
    }

    #[test]
    fn duplicate_ids_are_refused_before_anything_resolves() {
        let problems = problems_of(&document(
            r#"[
                { "id": "a", "kind": "delegate", "prompt": "one" },
                { "id": "a", "kind": "delegate", "prompt": "two" }
            ]"#,
        ));
        assert!(problems
            .iter()
            .any(|problem| problem.contains("share the id")));
    }

    #[test]
    fn a_cycle_is_reported_as_a_cycle() {
        let problems = problems_of(&document(
            r#"[
                { "id": "a", "kind": "delegate", "after": ["b"], "prompt": "one" },
                { "id": "b", "kind": "delegate", "after": ["a"], "prompt": "two" }
            ]"#,
        ));
        assert!(
            problems.iter().any(|problem| problem.contains("cycle")),
            "{problems:?}"
        );
    }

    #[test]
    fn a_placeholder_must_name_an_input_or_an_earlier_step() {
        let problems = problems_of(&document(
            r#"[
                { "id": "a", "kind": "delegate", "prompt": "use {{nope}}" },
                { "id": "b", "kind": "delegate", "prompt": "use {{target}} and {{a.output}}" },
                { "id": "c", "kind": "delegate", "prompt": "use {{d.output}}" },
                { "id": "d", "kind": "delegate", "prompt": "last" }
            ]"#,
        ));
        assert!(
            problems.iter().any(|problem| problem.contains("{{nope}}")),
            "{problems:?}"
        );
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("`d` runs at or after")),
            "{problems:?}"
        );
        assert!(!problems
            .iter()
            .any(|problem| problem.contains("{{target}}")));
        assert!(!problems.iter().any(|problem| problem.contains("{{a}}")));
    }

    #[test]
    fn a_fan_out_over_nothing_is_refused() {
        let problems = problems_of(&document(
            r#"[
                { "id": "empty", "kind": "fanOut", "over": [], "as": "x", "prompt": "hi" }
            ]"#,
        ));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("fan-out over nothing")),
            "{problems:?}"
        );
    }

    #[test]
    fn the_budget_bounds_steps_agents_and_concurrency() {
        let mut steps = Vec::new();
        for index in 0..(MAX_STEPS + 1) {
            steps.push(format!(
                r#"{{ "id": "s{index}", "kind": "delegate", "prompt": "work" }}"#
            ));
        }
        let problems = problems_of(&document(&format!("[{}]", steps.join(","))));
        assert!(
            problems.iter().any(|problem| problem.contains("more than")),
            "{problems:?}"
        );

        let problems = problems_of(&format!(
            r#"{{ "id": "many", "steps": [{{ "id": "f", "kind": "fanOut", "over": ["1","2","3","4","5","6","7","8","9"], "as": "v", "prompt": "hi" }}] }}"#
        ));
        assert!(
            problems.iter().any(|problem| problem.contains("9 agents")),
            "{problems:?}"
        );

        let problems = problems_of(&document(
            r#"[ { "id": "f", "kind": "fanOut", "over": ["a"], "as": "v",
                  "maxConcurrency": 99, "prompt": "hi" } ]"#,
        ));
        assert!(
            problems
                .iter()
                .any(|problem| problem.contains("maxConcurrency")),
            "{problems:?}"
        );
    }

    #[test]
    fn a_document_that_is_not_json_says_so_without_panicking() {
        let problems = parse("{ not json").expect_err("refused");
        assert!(problems[0].message.contains("not a workflow document"));
    }

    #[test]
    fn listing_reports_broken_files_instead_of_hiding_them() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join(WORKFLOW_DIR);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(
            folder.join("good.json"),
            document(r#"[ { "id": "a", "kind": "delegate", "prompt": "work {{target}}" } ]"#),
        )
        .unwrap();
        std::fs::write(folder.join("broken.json"), "{ not json").unwrap();
        // A file that is not a document at all is not a workflow.
        std::fs::write(folder.join("notes.txt"), "hello").unwrap();

        let rows = list(dir.path());
        assert_eq!(rows.len(), 2, "{rows:?}");
        let row = |name: &str| {
            rows.iter()
                .find(|row| row["file"] == serde_json::json!(name))
                .unwrap_or_else(|| panic!("no row for {name}: {rows:?}"))
                .clone()
        };
        assert_eq!(row("good.json")["valid"], serde_json::json!(true));
        assert!(row("broken.json")["problems"][0]["message"]
            .as_str()
            .unwrap()
            .contains("not a workflow document"));
    }

    #[test]
    fn validating_by_id_refuses_a_name_that_escapes_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let error = validate_in_workspace(dir.path(), "../secret").expect_err("refused");
        assert!(error.to_string().contains("escapes"), "{error}");
    }
}
