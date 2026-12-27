//! The author step's context: fixed order, fixed budget, no searching.
//!
//! `docs/dev/llm-wiki-autotest-knowledge.md` §2 fixes the read path — a task tag
//! selects 2–3 contract entries, their exemplar scripts and the rules page, and
//! **the order is part of the contract**: the instruction first, then the
//! signatures that must be copied, then the scripts to copy them from, then the
//! house rules. Exemplars sit before the rules because "copy this working script
//! and edit one line" is the behaviour the design is buying; a rules page read
//! first invites rewriting from memory, which is exactly the failure §1 names.
//!
//! Counts quoted in this file were measured on a private customer requirement
//! corpus that is not part of this repository. They are order-of-magnitude
//! evidence, not a reproducible benchmark.

//!
//! §3 also fixes what must *not* happen here: no free-form retrieval. The bundle
//! is a pure function of the tag and the stored rows, so the same project and the
//! same tag always produce the same prompt, and a test can assert it.
//!
//! # Budget behaviour
//!
//! A prompt has a size limit, and the degradation order is chosen so the most
//! load-bearing layer survives longest:
//!
//! 1. the rules page is dropped whole — short counsel, and the least specific;
//! 2. exemplars are dropped from the end, one at a time (the newest pass first,
//!    which is the order [`recipe::list_exemplars`] returns);
//! 3. contract entries are dropped from the end, one at a time, **whole**.
//!
//! A contract entry is never cut mid-way: half a parameter list is worse than no
//! entry at all, because the model cannot tell a truncated signature from a
//! complete one and will happily copy the fragment. The task section is never
//! dropped — without it the rest of the context has nothing to be about.

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;

use super::recipe::{self, ContractEntry, Exemplar, Rule};
use super::recipe_ingest::{self, TaskTag};
use super::recipe_pack::{self, RecipeBundle};

/// What one author-step prompt gets for the whole recipe book.
///
/// Measured 2026-12-01 on the 7-file customer requirement corpus: with 18
/// extracted entries the entire context is 315–332 chars for all five tags
/// (task 153–170, contract 162), so this budget is ~36× larger than the book and
/// never binds. It is kept at 12 000 because the layer it actually bounds —
/// 2–3 exemplar scripts of ~2 KB each plus a rules page — is still unmeasured:
/// that project has no passing run, so it has no exemplars. Lowering the number
/// now would be a guess in the other direction.
pub const DEFAULT_BUDGET_CHARS: usize = 12_000;

pub const TASK_SECTION: &str = "task";
pub const CONTRACT_SECTION: &str = "contract";
pub const EXEMPLAR_SECTION: &str = "exemplars";
pub const RULE_SECTION: &str = "rules";

/// One block of the prompt: a heading, the text under it, and what it cost.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    /// Stable machine name (`task` / `contract` / `exemplars` / `rules`).
    pub name: &'static str,
    /// Heading as the prompt writes it.
    pub title: &'static str,
    /// Text under the heading, verbatim — contract entries and scripts are
    /// copied, never paraphrased.
    pub body: String,
    /// Characters this section adds to the prompt, heading included. The budget
    /// is measured on rendered characters, because that is what the model reads.
    pub chars: usize,
    /// Contract entries / exemplars / rule pages in this section (1 for the
    /// instruction), so a log line or a panel can say "2 of 3 entries fit".
    pub items: usize,
}

impl Section {
    fn new(name: &'static str, title: &'static str, body: String, items: usize) -> Self {
        let chars = heading(title).chars().count() + body.chars().count();
        Self {
            name,
            title,
            body,
            chars,
            items,
        }
    }

    fn rendered(&self) -> String {
        format!("{}{}", heading(self.title), self.body)
    }
}

fn heading(title: &str) -> String {
    format!("## {title}\n\n")
}

/// The assembled context for one author step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorContext {
    pub project_id: String,
    pub task_tag: String,
    /// The budget this was assembled against; recorded so a log line is
    /// self-contained ("9 812 of 12 000").
    pub budget_chars: usize,
    /// Present sections, always in [`Self::SECTION_ORDER`]. An empty layer is
    /// omitted rather than rendered as an empty heading, which would invite the
    /// model to invent one.
    pub sections: Vec<Section>,
    /// Rendered characters of every section — the prompt's recipe portion.
    pub chars: usize,
    /// Anything was dropped, or the instruction alone still overflows.
    pub truncated: bool,
}

impl AuthorContext {
    /// The order the prompt carries (§2). A test asserts this sequence, because
    /// it is the part of the design that is easiest to break unnoticed.
    pub const SECTION_ORDER: [&'static str; 4] = [
        TASK_SECTION,
        CONTRACT_SECTION,
        EXEMPLAR_SECTION,
        RULE_SECTION,
    ];

    /// Rebuild an AuthorContext from the host's `knowledge.recipe.context`
    /// payload. The host returns the rendered prompt as a separate `prompt`
    /// field and only metadata per section — so `body` is empty here and
    /// `render()` is NOT the source of the prompt in the RPC path; the caller
    /// uses the payload's `prompt` directly. Every other accessor
    /// (`summary`, `items`, `names`, `section_chars`) reads only metadata and is
    /// exact, which is what the step payload and log line need.
    pub fn from_rpc_payload(payload: &Value, project_id: &str) -> ApiResult<Self> {
        let section_title = |name: &str| -> Option<&'static str> {
            match name {
                TASK_SECTION => Some("Task"),
                CONTRACT_SECTION => Some("Contract"),
                EXEMPLAR_SECTION => Some("Exemplars"),
                RULE_SECTION => Some("Rules"),
                _ => None,
            }
        };
        let mut sections: Vec<Section> = Vec::new();
        if let Some(values) = payload.get("sections").and_then(Value::as_array) {
            for value in values {
                let name = value.get("name").and_then(Value::as_str).unwrap_or("");
                let Some(title) = section_title(name) else {
                    continue;
                };
                let chars = value.get("chars").and_then(Value::as_u64).unwrap_or(0) as usize;
                let items = value.get("items").and_then(Value::as_u64).unwrap_or(0) as usize;
                sections.push(Section {
                    name: {
                        // Map back to the static name constant so `names()`
                        // returns &'static str exactly as the local path does.
                        match name {
                            TASK_SECTION => TASK_SECTION,
                            CONTRACT_SECTION => CONTRACT_SECTION,
                            EXEMPLAR_SECTION => EXEMPLAR_SECTION,
                            RULE_SECTION => RULE_SECTION,
                            _ => unreachable!(),
                        }
                    },
                    title,
                    body: String::new(),
                    chars,
                    items,
                });
            }
        }
        Ok(Self {
            project_id: project_id.to_string(),
            task_tag: payload
                .get("task_tag")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            budget_chars: payload
                .get("budget_chars")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize,
            chars: payload.get("chars").and_then(Value::as_u64).unwrap_or(0) as usize,
            truncated: payload
                .get("truncated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            sections,
        })
    }

    pub fn names(&self) -> Vec<&'static str> {
        self.sections.iter().map(|section| section.name).collect()
    }

    pub fn section(&self, name: &str) -> Option<&Section> {
        self.sections.iter().find(|section| section.name == name)
    }

    /// How many items of a layer survived the budget.
    pub fn items(&self, name: &str) -> usize {
        self.section(name).map(|section| section.items).unwrap_or(0)
    }

    /// The prompt text: each section's heading and body, in order.
    pub fn render(&self) -> String {
        self.sections
            .iter()
            .map(Section::rendered)
            .collect::<Vec<_>>()
            .join("")
    }

    /// The machine-readable half of the log line and of the step payload.
    pub fn summary(&self) -> Value {
        json!({
            "task_tag": self.task_tag,
            "budget_chars": self.budget_chars,
            "chars": self.chars,
            "truncated": self.truncated,
            // Flat counts beside the per-section ones: a log reader wants "3
            // entries, 2 exemplars, 1 rules page" without walking the array.
            "contract_entries": self.items(CONTRACT_SECTION),
            "exemplars": self.items(EXEMPLAR_SECTION),
            "rules": self.items(RULE_SECTION),
            "sections": self
                .sections
                .iter()
                .map(|section| json!({
                    "name": section.name,
                    "chars": section.chars,
                    "items": section.items,
                }))
                .collect::<Vec<_>>(),
        })
    }
}

/// Build the context for one task shape.
///
/// `conn` is the project database; the recipe tables are created when missing, so
/// a project that never opened the knowledge page answers with an instruction-only
/// context instead of an error. Nothing here searches: the tag decides the bundle.
pub fn build_author_context(
    conn: &Connection,
    project_id: &str,
    task_tag: &str,
    budget_chars: usize,
) -> ApiResult<AuthorContext> {
    // Idempotent, additive: an old database gains three empty tables, and a
    // project with no documents is a legitimate state, not a failure.
    recipe::ensure(conn)?;
    let tag = recipe_ingest::canonical_tag(task_tag);
    let bundle = recipe_pack::assemble_recipe(conn, project_id, tag)?;
    Ok(assemble(project_id, tag, budget_chars, &bundle))
}

/// The pure half: bundle + budget → sections. Kept separate from the database so
/// the degradation order can be tested on rows a test wrote by hand.
fn assemble(
    project_id: &str,
    task_tag: &'static str,
    budget_chars: usize,
    bundle: &RecipeBundle,
) -> AuthorContext {
    let budget = budget_chars.max(1);
    let tag = task_tag_of(task_tag);
    let task = task_section(&tag);

    let mut contract_len = bundle.contract.len();
    let mut exemplar_len = bundle.exemplars.len();
    let mut with_rules = !bundle.rules.is_empty();
    let mut truncated = false;
    let mut sections = sections_for(&task, bundle, contract_len, exemplar_len, with_rules);

    // One unit per pass, in the §2 priority order. The chain is the policy: rules
    // first, then the oldest exemplar, then the lowest-ranked contract entry.
    while total_chars(&sections) > budget {
        if with_rules {
            with_rules = false;
        } else if exemplar_len > 0 {
            exemplar_len -= 1;
        } else if contract_len > 0 {
            contract_len -= 1;
        } else {
            // Only the instruction is left and it still does not fit: it is
            // never cut, so the prompt overflows rather than loses its purpose.
            break;
        }
        truncated = true;
        sections = sections_for(&task, bundle, contract_len, exemplar_len, with_rules);
    }

    let chars = total_chars(&sections);
    AuthorContext {
        project_id: project_id.to_string(),
        task_tag: tag.tag.to_string(),
        budget_chars,
        sections,
        chars,
        truncated: truncated || chars > budget,
    }
}

fn task_tag_of(task_tag: &'static str) -> TaskTag {
    recipe_ingest::task_tags()
        .into_iter()
        .find(|tag| tag.tag == task_tag)
        // Unreachable: `canonical_tag` only returns tags the catalogue lists. It
        // still cannot panic, because this runs on a request path.
        .unwrap_or(TaskTag {
            tag: recipe_ingest::DEFAULT_TASK_TAG,
            label: "其他",
            applies_when: "",
            keywords: &[],
        })
}

fn total_chars(sections: &[Section]) -> usize {
    sections.iter().map(|section| section.chars).sum()
}

fn task_section(tag: &TaskTag) -> Section {
    let body = format!(
        "任务类型：{label}（task tag: {tag}）\n\
         适用条件：{applies}\n\
         先找本段之后的范例，改最小的一处；签名、DID、单位、时序按契约条目逐字照抄，\
         不要凭记忆重写。\n\
         冲突时的优先级：契约条目 > 范例 > 规则页。\n\n",
        label = tag.label,
        tag = tag.tag,
        applies = tag.applies_when,
    );
    Section::new(TASK_SECTION, "Task", body, 1)
}

/// The sections for a given degradation state, in the fixed order. Rebuilt from
/// item slices rather than sliced out of a rendered string: that is what makes
/// "whole entry or no entry" structural instead of a convention.
fn sections_for(
    task: &Section,
    bundle: &RecipeBundle,
    contract_len: usize,
    exemplar_len: usize,
    with_rules: bool,
) -> Vec<Section> {
    let mut sections = vec![task.clone()];
    let contract: &[ContractEntry] = &bundle.contract[..contract_len.min(bundle.contract.len())];
    if !contract.is_empty() {
        sections.push(Section::new(
            CONTRACT_SECTION,
            "Contract",
            recipe_pack::render_contract(contract),
            contract.len(),
        ));
    }
    let exemplars: &[Exemplar] = &bundle.exemplars[..exemplar_len.min(bundle.exemplars.len())];
    if !exemplars.is_empty() {
        sections.push(Section::new(
            EXEMPLAR_SECTION,
            "Exemplars",
            recipe_pack::render_exemplars(exemplars),
            exemplars.len(),
        ));
    }
    let rules: &[Rule] = if with_rules { &bundle.rules } else { &[] };
    if !rules.is_empty() {
        sections.push(Section::new(
            RULE_SECTION,
            "Rules",
            recipe_pack::render_rules(rules),
            rules.len(),
        ));
    }
    // The order is read off the constant rather than left to the push sequence:
    // §2's read order is a requirement, and one line of sorting is what keeps a
    // later edit from reordering the prompt by accident.
    sections.sort_by_key(|section| {
        AuthorContext::SECTION_ORDER
            .iter()
            .position(|name| *name == section.name)
            .unwrap_or(usize::MAX)
    });
    sections
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::recipe::ContractKind;
    use crate::knowledge::recipe_extract::ParamDraft;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        super::super::store::ensure_knowledge_tables(&conn).expect("knowledge tables");
        conn
    }

    /// Two entries, whose params are what a truncation would break.
    fn seed(conn: &Connection) -> RecipeBundle {
        for (doc, name, did) in [
            ("doc-a", "ReadDataByIdentifier", "0xF190"),
            ("doc-b", "ReadDtcCount", "0x22"),
        ] {
            let draft = super::super::recipe_extract::ContractDraft {
                kind: ContractKind::Callable,
                name: name.to_string(),
                service: "0x22".to_string(),
                did: did.to_string(),
                params: vec![ParamDraft {
                    name: "timeout_ms".to_string(),
                    data_type: "int".to_string(),
                    range: "1~5000".to_string(),
                    description: "应答超时".to_string(),
                }],
                returns: vec!["dict{code, value}".to_string()],
                errors: vec!["0x78 pending".to_string()],
                char_start: 10,
                char_end: 60,
            };
            recipe::insert_entry(conn, "p1", doc, &draft).expect("entry");
        }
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
        recipe_pack::assemble_recipe(conn, "p1", "diag-read").expect("bundle")
    }

    #[test]
    fn sections_keep_the_design_order_and_quote_entries_verbatim() {
        let conn = memory_db();
        seed(&conn);
        let context =
            build_author_context(&conn, "p1", "diag-read", DEFAULT_BUDGET_CHARS).expect("context");

        assert_eq!(
            context.names(),
            vec!["task", "contract", "exemplars", "rules"],
            "design §2 order"
        );
        assert!(!context.truncated);
        assert_eq!(context.chars, context.render().chars().count());

        // Every entry arrives whole — its params, returns and span included.
        let contract = context.section("contract").expect("contract section");
        for entry in recipe_pack::assemble_recipe(&conn, "p1", "diag-read")
            .expect("bundle")
            .contract
        {
            assert!(
                contract.body.contains(&entry.render()),
                "entry {} must be quoted verbatim",
                entry.name
            );
        }
        assert!(contract
            .body
            .contains("param timeout_ms (int; 1~5000) — 应答超时"));
        assert!(contract.body.contains("returns: dict{code, value}"));

        // The instruction names the tag a person reads, and the exemplar's script
        // travels with it.
        let task = context.section("task").expect("task section");
        assert!(task.body.contains("诊断读取"));
        assert!(task.body.contains("task tag: diag-read"));
        assert_eq!(context.items("exemplars"), 1);
        assert!(context
            .section("exemplars")
            .expect("exemplars")
            .body
            .contains("0xF190"));

        let rendered = context.render();
        let order: Vec<usize> = ["## Task", "## Contract", "## Exemplars", "## Rules"]
            .iter()
            .map(|heading| rendered.find(heading).expect("heading present"))
            .collect();
        assert!(
            order.windows(2).all(|pair| pair[0] < pair[1]),
            "headings out of order:\n{rendered}"
        );
    }

    #[test]
    fn budget_drops_rules_then_exemplars_then_whole_contract_entries() {
        let conn = memory_db();
        seed(&conn);
        let full = build_author_context(&conn, "p1", "diag-read", DEFAULT_BUDGET_CHARS)
            .expect("full context");
        assert_eq!(full.names(), vec!["task", "contract", "exemplars", "rules"]);

        // One character short of the full bundle: the rules page goes, everything
        // else stays — the first and cheapest degradation.
        let rules_chars = full.section("rules").expect("rules").chars;
        let without_rules =
            build_author_context(&conn, "p1", "diag-read", full.chars - 1).expect("context");
        assert!(without_rules.truncated);
        assert_eq!(without_rules.names(), vec!["task", "contract", "exemplars"]);
        assert_eq!(without_rules.items("contract"), full.items("contract"));
        assert_eq!(without_rules.items("exemplars"), full.items("exemplars"));
        assert_eq!(full.chars - without_rules.chars, rules_chars);

        // Below task + contract + exemplars: the exemplar goes next, the contract
        // is still untouched.
        let contract = full.section("contract").expect("contract").chars;
        let task = full.section("task").expect("task").chars;
        let exemplars = full.section("exemplars").expect("exemplars").chars;
        let without_exemplar =
            build_author_context(&conn, "p1", "diag-read", task + contract + exemplars - 1)
                .expect("context");
        assert_eq!(without_exemplar.names(), vec!["task", "contract"]);
        assert_eq!(without_exemplar.items("contract"), 2);

        // Space for the first entry only: the second is dropped whole, and what
        // survives is byte-identical to that entry's rendering — no half a
        // parameter list, no cut-off return shape.
        let bundle = recipe_pack::assemble_recipe(&conn, "p1", "diag-read").expect("bundle");
        let first_only = task
            + recipe_pack::render_contract(&bundle.contract[..1])
                .chars()
                .count()
            + heading("Contract").chars().count();
        let one_entry =
            build_author_context(&conn, "p1", "diag-read", first_only).expect("context");
        assert_eq!(one_entry.names(), vec!["task", "contract"]);
        assert_eq!(one_entry.items("contract"), 1);
        let kept = one_entry.section("contract").expect("contract");
        assert_eq!(
            kept.body,
            recipe_pack::render_contract(&bundle.contract[..1])
        );
        assert!(kept.body.contains("returns: dict{code, value}"));
        assert!(kept.body.contains("errors: 0x78 pending"));

        // Nothing but the instruction fits: the task section is never cut, and
        // the contract disappears completely rather than shrinking.
        let task_only = build_author_context(&conn, "p1", "diag-read", task).expect("context");
        assert_eq!(task_only.names(), vec!["task"]);
        assert_eq!(task_only.items("contract"), 0);
        assert!(!task_only.section("task").expect("task").body.is_empty());
    }

    #[test]
    fn an_empty_project_yields_the_instruction_alone() {
        let conn = memory_db();
        // No contract, no exemplars, no rules — and no panic, no error.
        let context =
            build_author_context(&conn, "p1", "diag-read", DEFAULT_BUDGET_CHARS).expect("context");
        assert_eq!(context.names(), vec!["task"]);
        assert!(!context.truncated);
        assert!(context.chars > 0 && context.chars < DEFAULT_BUDGET_CHARS);
        assert!(context.render().starts_with("## Task\n\n"));

        // An unknown tag is folded into the fallback rather than querying a layer
        // nothing can ever be filed under.
        let fallback = build_author_context(&conn, "p1", "no-such-tag", 10).expect("context");
        assert_eq!(fallback.task_tag, recipe_ingest::DEFAULT_TASK_TAG);
        assert_eq!(fallback.names(), vec!["task"]);
        assert!(
            fallback.truncated,
            "the instruction alone overflows 10 chars"
        );
    }
}
