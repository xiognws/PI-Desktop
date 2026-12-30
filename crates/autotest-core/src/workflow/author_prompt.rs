//! What the author step hands the model: the cases, then the fixed recipe.
//!
//! Before this unit the recipe half was whatever the agent happened to find by
//! searching the knowledge base itself — a different excerpt set on every run,
//! and nothing a test could pin down. The design (`llm-wiki-autotest-knowledge.md`
//! §3) replaces that with one lookup: the task tag decides the bundle, and
//! [`build`] hands it over in the order §2 fixes.
//!
//! Nothing else about the step changes. There is no model call here, the cases
//! the step already received are still the first thing in the prompt, and the
//! produced scripts, their table rows and the response envelope are untouched.
//!
//! The assembled prompt is recorded with the step (and logged as one structured
//! line) because the budget is a guess until a real project measures it.

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::knowledge::author_context::{
    self, AuthorContext, CONTRACT_SECTION, DEFAULT_BUDGET_CHARS, EXEMPLAR_SECTION, RULE_SECTION,
    TASK_SECTION,
};
use crate::knowledge::recipe_ingest;

/// The budget the author step uses. Same value the knowledge module documents;
/// re-exported so the caller does not have to reach into two modules.
pub const DEFAULT_BUDGET: usize = DEFAULT_BUDGET_CHARS;

/// One author step's model-facing context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorPrompt {
    pub task_tag: String,
    pub context: AuthorContext,
    /// Characters of the case block — the input the step already had.
    pub cases_chars: usize,
    /// Cases first, then the recipe sections in the design's order.
    pub prompt: String,
    /// Characters the project's own rules (a locally edited `script-author`
    /// prompt) added to the end. Zero when the shipped prompt is in effect.
    pub local_rules_chars: usize,
}

impl AuthorPrompt {
    /// The record stored with the step: the numbers the budget needs, and the
    /// text itself so "what the step received" and "what it recorded" cannot
    /// drift.
    pub fn step_payload(&self) -> Value {
        let mut payload = self.context.summary();
        if let Value::Object(map) = &mut payload {
            map.insert("cases_chars".to_string(), json!(self.cases_chars));
            map.insert(
                "prompt_chars".to_string(),
                json!(self.prompt.chars().count()),
            );
            map.insert("prompt".to_string(), json!(self.prompt));
            map.insert(
                "local_rules_chars".to_string(),
                json!(self.local_rules_chars),
            );
        }
        payload
    }

    /// Append a project's own rules after the recipe sections. The text is the
    /// project's locally edited `script-author` prompt: it travels in the same
    /// prompt the model receives, so an edit actually reaches the author step.
    pub fn with_local_rules(mut self, rules: &str) -> Self {
        let trimmed = rules.trim();
        if trimmed.is_empty() {
            return self;
        }
        self.prompt
            .push_str("\n\n## 本项目脚本规则（人为修改）\n\n");
        self.prompt.push_str(trimmed);
        self.prompt.push('\n');
        self.local_rules_chars = trimmed.chars().count();
        self
    }
}

/// The tag a batch of cases belongs to.
///
/// A case names its shape in its title, its function point and its steps — the
/// same words a person would use — so the catalogue is applied to that text
/// rather than to a field nobody fills in.
pub fn tag_for_cases(cases: &[Value]) -> &'static str {
    let mut text = String::new();
    for case in cases {
        for key in ["title", "function_point", "case_type", "precondition"] {
            if let Some(value) = case.get(key).and_then(Value::as_str) {
                text.push_str(value);
                text.push('\n');
            }
        }
        for key in ["steps", "expected"] {
            if let Some(items) = case.get(key).and_then(Value::as_array) {
                for item in items {
                    match item {
                        Value::String(line) => text.push_str(line),
                        other => text.push_str(&other.to_string()),
                    }
                    text.push('\n');
                }
            }
        }
    }
    recipe_ingest::classify(&text)
}

/// Build an AuthorPrompt from the host's `knowledge.recipe.context` payload.
/// The host renders the recipe prompt once; this only prepends the case block
/// the same way `compose` does locally, and rebuilds a metadata-only context so
/// the step payload's numbers stay exact. Pure so the parity with the local path
/// is testable without a live host.
fn from_rpc_data(data: &Value, project_id: &str, case_block: &str) -> ApiResult<AuthorPrompt> {
    let context = author_context::AuthorContext::from_rpc_payload(data, project_id)?;
    let recipe_prompt = data
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let prompt = format!("## Cases\n\n{}\n\n{}", case_block.trim_end(), recipe_prompt);
    Ok(AuthorPrompt {
        task_tag: context.task_tag.clone(),
        cases_chars: case_block.chars().count(),
        prompt,
        local_rules_chars: 0,
        context,
    })
}

/// Assemble the author step's context and log what it cost.
pub fn build(
    conn: &Connection,
    project_id: &str,
    cases: &[Value],
    budget_chars: usize,
) -> ApiResult<AuthorPrompt> {
    let tag = tag_for_cases(cases);
    // Prefer the host's single implementation of the recipe assembly. The host
    // returns the rendered recipe prompt plus all section metadata; rebuild a
    // metadata-only AuthorContext so the log line and step payload stay exact,
    // and concatenate the prompt here (the rebuilt context has no body).
    // A failure falls through to the original local assembly (fail-soft).
    if crate::workflow::host_bridge::available() {
        match crate::workflow::host_bridge::project_data(
            "knowledge.recipe.context",
            project_id,
            json!({ "tag": tag, "budget": budget_chars }),
        ) {
            Ok(data) => {
                let case_block = render_cases(cases).trim_end().to_string();
                let assembled = from_rpc_data(&data, project_id, &case_block)?;
                tracing::info!(
                    project_id = %project_id,
                    task_tag = %assembled.task_tag,
                    prompt_chars = assembled.prompt.chars().count(),
                    source = "host",
                    "author context assembled"
                );
                return Ok(assembled);
            }
            Err(error) => tracing::warn!(
                project_id = %project_id,
                detail = %error.detail,
                "host author context unavailable; assembling locally"
            ),
        }
    }
    let context = author_context::build_author_context(conn, project_id, tag, budget_chars)?;
    // Trimmed here, not inside `compose`, so the recorded `cases_chars` is the
    // exact number of characters the prompt gained.
    let case_block = render_cases(cases).trim_end().to_string();
    let prompt = compose(&case_block, &context);

    // One line, structured, so "is the budget big enough" is answerable from logs
    // of a real project rather than from this comment.
    tracing::info!(
        project_id = %project_id,
        task_tag = %context.task_tag,
        budget_chars = context.budget_chars,
        context_chars = context.chars,
        cases_chars = case_block.chars().count(),
        prompt_chars = prompt.chars().count(),
        task_chars = section_chars(&context, TASK_SECTION),
        contract_chars = section_chars(&context, CONTRACT_SECTION),
        exemplar_chars = section_chars(&context, EXEMPLAR_SECTION),
        rules_chars = section_chars(&context, RULE_SECTION),
        contract_entries = context.items(CONTRACT_SECTION),
        exemplars = context.items(EXEMPLAR_SECTION),
        rules = context.items(RULE_SECTION),
        sections = ?context.names(),
        truncated = context.truncated,
        "author context assembled"
    );

    Ok(AuthorPrompt {
        task_tag: context.task_tag.clone(),
        cases_chars: case_block.chars().count(),
        prompt,
        local_rules_chars: 0,
        context,
    })
}

fn section_chars(context: &AuthorContext, name: &str) -> usize {
    context
        .section(name)
        .map(|section| section.chars)
        .unwrap_or(0)
}

/// The cases the step must author, rendered so the prompt is self-contained.
fn render_cases(cases: &[Value]) -> String {
    let mut out = String::new();
    for (index, case) in cases.iter().enumerate() {
        out.push_str(&format!("### {}. ", index + 1));
        out.push_str(text_of(case, "title").as_deref().unwrap_or("未命名用例"));
        out.push('\n');
        for (label, key) in [
            ("function_point", "function_point"),
            ("type", "case_type"),
            ("priority", "priority"),
        ] {
            if let Some(value) = text_of(case, key).filter(|value| !value.is_empty()) {
                out.push_str(&format!("{label}: {value}\n"));
            }
        }
        if let Some(value) = text_of(case, "precondition").filter(|value| !value.is_empty()) {
            out.push_str(&format!("precondition: {value}\n"));
        }
        for (label, key) in [("steps", "steps"), ("expected", "expected")] {
            let items = case.get(key).and_then(Value::as_array);
            if let Some(items) = items.filter(|items| !items.is_empty()) {
                out.push_str(&format!("{label}:\n"));
                for item in items {
                    out.push_str(&format!("  - {}\n", item.as_str().unwrap_or("")));
                }
            }
        }
        out.push('\n');
    }
    out
}

fn text_of(case: &Value, key: &str) -> Option<String> {
    case.get(key)
        .and_then(Value::as_str)
        .map(|text| text.to_string())
}

/// Cases first (the step's existing input), then the recipe in its fixed order.
fn compose(case_block: &str, context: &AuthorContext) -> String {
    let mut out = String::from("## Cases\n\n");
    out.push_str(case_block.trim_end());
    out.push_str("\n\n");
    out.push_str(&context.render());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::recipe::{self, ContractKind};
    use crate::knowledge::recipe_extract::ParamDraft;
    use crate::workflow::store;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        store::ensure_workflow_tables(&conn).expect("workflow tables");
        conn
    }

    fn seed_recipe(conn: &Connection) {
        crate::knowledge::store::ensure_knowledge_tables(conn).expect("knowledge tables");
        let draft = crate::knowledge::recipe_extract::ContractDraft {
            kind: ContractKind::Callable,
            name: "ReadDataByIdentifier".to_string(),
            service: "0x22".to_string(),
            did: "0xF190".to_string(),
            params: vec![ParamDraft {
                name: "timeout_ms".to_string(),
                data_type: "int".to_string(),
                range: "1~5000".to_string(),
                description: "应答超时".to_string(),
            }],
            returns: vec!["dict{code, value}".to_string()],
            errors: Vec::new(),
            char_start: 10,
            char_end: 60,
        };
        recipe::insert_entry(conn, "p1", "doc-a", &draft).expect("entry");
        recipe::insert_exemplar(
            conn,
            "p1",
            "diag-read",
            "test_vin.py",
            "assert client.read_did(0xF190).value == 'LSVAA4180E2000001'\n",
            "curated",
            Some("2026-12-01T09:00:00"),
        )
        .expect("exemplar");
        recipe::upsert_rule(
            conn,
            "p1",
            "assertions",
            "断言必须比较 `code == 0`，不要写 `if result:`。",
        )
        .expect("rule");
    }

    fn vin_cases() -> Vec<Value> {
        vec![json!({
            "title": "读取 VIN 主流程",
            "function_point": "读取VIN",
            "case_type": "功能",
            "priority": "高",
            "precondition": "台架就绪",
            "steps": ["发送 0x22 请求读取 0xF190", "检查返回 17 字节 ASCII"],
            "expected": ["VIN 与整车铭牌一致"],
        })]
    }

    /// A stand-in for the authoring model: it can only write lines it was shown,
    /// so anything it produces proves the prompt carried it.
    fn stub_author_model(prompt: &str) -> String {
        let mut script = String::from("def test_case_generated():\n");
        for line in prompt.lines() {
            if line.starts_with("### [callable]") || line.starts_with("param ") {
                script.push_str(&format!("    # {line}\n"));
            }
        }
        script
    }

    #[test]
    fn the_author_step_prompt_quotes_the_contract_verbatim() {
        let conn = memory_db();
        seed_recipe(&conn);
        let run_id = store::create_run(&conn, "p1", "BMS", "", "").expect("run");
        let cases = vin_cases();

        let assembled = build(&conn, "p1", &cases, DEFAULT_BUDGET).expect("prompt");
        assert_eq!(assembled.task_tag, "diag-read");

        // The step records it the way the route does, and what is read back is
        // exactly the text the model is handed.
        store::append_step(
            &conn,
            &run_id,
            "autotest_script_author",
            "authored",
            "ok",
            "生成 1 个脚本",
            Some(&assembled.step_payload()),
        )
        .expect("step");
        let payload = store::last_payload(&conn, &run_id, "autotest_script_author")
            .expect("read step")
            .expect("payload present");
        let prompt = payload["prompt"].as_str().expect("prompt text").to_string();
        assert_eq!(prompt, assembled.prompt);
        assert_eq!(payload["task_tag"], json!("diag-read"));
        assert_eq!(payload["truncated"], json!(false));
        assert_eq!(payload["contract_entries"], json!(1));

        // The stub receives the recorded prompt, and copies the signature and its
        // parameter out of it — neither line exists anywhere else in the input.
        let authored = stub_author_model(&prompt);
        assert!(
            authored.contains("### [callable] ReadDataByIdentifier"),
            "the signature must reach the model:\n{authored}"
        );
        assert!(
            authored.contains("param timeout_ms (int; 1~5000) — 应答超时"),
            "the parameter list must arrive whole:\n{authored}"
        );

        // The cases the step already received are still there, unchanged.
        assert!(prompt.starts_with("## Cases\n\n"));
        assert!(prompt.contains("### 1. 读取 VIN 主流程"));
        assert!(prompt.contains("  - 发送 0x22 请求读取 0xF190"));
        assert!(prompt.contains("  - VIN 与整车铭牌一致"));
    }

    /// ⑤ The contract section really reaches the prompt, with the three fields the
    /// generator copies: the name to call, the DID to pass, the parameters.
    #[test]
    fn the_contract_section_carries_name_did_and_params_into_the_prompt() {
        let conn = memory_db();
        seed_recipe(&conn);
        let assembled = build(&conn, "p1", &vin_cases(), DEFAULT_BUDGET).expect("prompt");

        let section = assembled
            .context
            .section(CONTRACT_SECTION)
            .expect("contract section");
        assert_eq!(section.items, 1);
        assert!(section.chars > 0, "the section costs nothing?");
        assert!(
            section.body.contains("### [callable] ReadDataByIdentifier"),
            "{}",
            section.body
        );
        assert!(section.body.contains("service: 0x22"), "{}", section.body);
        assert!(section.body.contains("did: 0xF190"), "{}", section.body);
        assert!(
            section
                .body
                .contains("param timeout_ms (int; 1~5000) — 应答超时"),
            "{}",
            section.body
        );
        // Counted in the payload, and really inside the rendered prompt — a section
        // struct that never reaches the text would pass every assertion above.
        assert_eq!(assembled.context.items(CONTRACT_SECTION), 1);
        assert_eq!(
            assembled.step_payload()["contract_entries"],
            json!(1),
            "the step payload must report how many entries the prompt carried"
        );
        assert!(assembled.prompt.contains("## Contract"));
        assert!(assembled
            .prompt
            .contains("### [callable] ReadDataByIdentifier"));
        let contract_chars = assembled.prompt.chars().count() - assembled.cases_chars;
        assert!(
            contract_chars > section.chars,
            "the contract section must be part of the prompt, not beside it"
        );
    }

    #[test]
    fn the_prompt_orders_cases_then_task_contract_exemplars_rules() {
        let conn = memory_db();
        seed_recipe(&conn);
        let assembled = build(&conn, "p1", &vin_cases(), DEFAULT_BUDGET).expect("prompt");
        let prompt = &assembled.prompt;

        let marks = [
            "## Cases",
            "## Task",
            "## Contract",
            "## Exemplars",
            "## Rules",
        ];
        let positions: Vec<usize> = marks
            .iter()
            .map(|mark| {
                prompt
                    .find(mark)
                    .unwrap_or_else(|| panic!("missing {mark}"))
            })
            .collect();
        assert!(
            positions.windows(2).all(|pair| pair[0] < pair[1]),
            "fixed order broken:\n{prompt}"
        );
        assert_eq!(
            assembled.context.names(),
            vec!["task", "contract", "exemplars", "rules"]
        );
        assert_eq!(
            assembled.prompt.chars().count(),
            "## Cases\n\n".chars().count()
                + assembled.cases_chars
                + "\n\n".chars().count()
                + assembled.context.chars
        );
    }

    #[test]
    fn a_project_with_no_recipe_still_authors_from_its_cases() {
        let conn = memory_db();
        // No documents imported, no exemplars harvested, no rules written: the
        // step must still produce cases + instruction, and say it did not truncate.
        let assembled = build(&conn, "p1", &vin_cases(), DEFAULT_BUDGET).expect("prompt");
        assert_eq!(assembled.context.names(), vec!["task"]);
        assert!(!assembled.context.truncated);
        assert!(assembled.prompt.contains("### 1. 读取 VIN 主流程"));
        assert!(assembled.prompt.contains("## Task"));
        assert!(!assembled.prompt.contains("## Contract"));

        // An empty batch is a tag of `other`, not a panic.
        assert_eq!(tag_for_cases(&[]), recipe_ingest::DEFAULT_TASK_TAG);
        let empty = build(&conn, "p1", &[], DEFAULT_BUDGET).expect("prompt");
        assert!(empty.prompt.starts_with("## Cases"));
        assert_eq!(empty.cases_chars, 0);
    }

    #[test]
    fn rpc_rebuild_matches_the_local_prompt_and_step_payload() {
        let conn = memory_db();
        seed_recipe(&conn);
        let cases = vin_cases();
        let case_block = render_cases(&cases).trim_end().to_string();

        // Baseline: the local path.
        let local = build(&conn, "p1", &cases, DEFAULT_BUDGET).expect("local build");

        // What the host's knowledge.recipe.context answers: section metadata
        // (no body) plus the rendered recipe prompt. summary() carries exactly
        // the metadata fields the host's context_payload emits.
        let mut data = local.context.summary();
        if let Value::Object(map) = &mut data {
            map.insert("prompt".to_string(), json!(local.context.render()));
        }

        // Rebuild through the RPC path's pure helper.
        let rebuilt = from_rpc_data(&data, "p1", &case_block).expect("rpc rebuild");

        assert_eq!(
            rebuilt.prompt, local.prompt,
            "prompt must be byte-identical"
        );
        assert_eq!(rebuilt.task_tag, local.task_tag);
        assert_eq!(rebuilt.cases_chars, local.cases_chars);
        // The step payload is what actually gets recorded and shown to the user.
        assert_eq!(rebuilt.step_payload(), local.step_payload());
    }
}
