//! Assembling the recipe the author step receives.
//!
//! Ported from the PiPiAgent autotest service. The order is fixed — **contract
//! entries, then exemplars, then the rules page** — and §2.1 fixes why: the
//! model is told to copy a working script and minimally edit it, so the exact
//! signature has to arrive before the script that uses it, and the house rules
//! after both. Nothing here searches; the tag a task arrives with decides the
//! whole bundle.
//!
//! The selection is a pure function of the stored rows, which is what makes the
//! bundle testable without a model in the loop.
//!
//! Unit 3 of the design (§5) is the first caller; until it lands the tests are
//! the only ones, so `dead_code` is off for the module.
#![allow(dead_code)]

use rusqlite::Connection;

use crate::knowledge::error::ApiResult;

use super::recipe::{
    list_contract, list_exemplars, list_rules, ContractEntry, ContractFilter, Exemplar, Rule,
};

/// The design asks for "2–3 contract entries" and "2–3 scripts" per bundle.
pub const MAX_RECIPE_CONTRACT: usize = 3;
pub const MAX_RECIPE_EXEMPLARS: usize = 3;

/// One assembled recipe: the three layers, in the design's read order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecipeBundle {
    pub project_id: String,
    pub task_tag: String,
    pub contract: Vec<ContractEntry>,
    pub exemplars: Vec<Exemplar>,
    pub rules: Vec<Rule>,
}

impl RecipeBundle {
    /// The order the prompt carries, and the order a test asserts on.
    pub const SECTION_ORDER: [&'static str; 3] = ["contract", "exemplars", "rules"];

    pub fn sections(&self) -> [&'static str; 3] {
        Self::SECTION_ORDER
    }

    /// Render the bundle as prompt text. Empty layers are omitted — an empty
    /// "## Exemplars" heading would invite the model to invent one.
    pub fn render(&self) -> String {
        let mut out = String::new();
        if !self.contract.is_empty() {
            out.push_str("## Contract\n\n");
            out.push_str(&render_contract(&self.contract));
        }
        if !self.exemplars.is_empty() {
            out.push_str("## Exemplars\n\n");
            out.push_str(&render_exemplars(&self.exemplars));
        }
        if !self.rules.is_empty() {
            out.push_str("## Rules\n\n");
            out.push_str(&render_rules(&self.rules));
        }
        out
    }
}

/// One layer rendered on its own, so a caller that has to drop items for a budget
/// can rebuild that layer from the items it kept — never by slicing text.
pub fn render_contract(entries: &[ContractEntry]) -> String {
    entries.iter().map(ContractEntry::render).collect()
}

pub fn render_exemplars(exemplars: &[Exemplar]) -> String {
    exemplars
        .iter()
        .map(|exemplar| {
            format!(
                "### {} ({}, passed {})\n\n```python\n{}\n```\n\n",
                exemplar.title,
                exemplar.task_tag,
                exemplar.verified_at,
                exemplar.script.trim_end()
            )
        })
        .collect()
}

pub fn render_rules(rules: &[Rule]) -> String {
    rules
        .iter()
        .map(|rule| format!("### {}\n\n{}\n\n", rule.section, rule.body_md.trim()))
        .collect()
}

/// How many of the tag's exemplars mention an entry. A script that calls
/// `ReadDataByIdentifier` is evidence that this entry is the one the author step
/// needs, and it is evidence the database already holds — no model required.
fn mention_count(entry: &ContractEntry, exemplars: &[Exemplar]) -> usize {
    let needle = entry.name.to_lowercase();
    if needle.is_empty() {
        return 0;
    }
    exemplars
        .iter()
        .filter(|exemplar| {
            exemplar.script.to_lowercase().contains(&needle)
                || exemplar.title.to_lowercase().contains(&needle)
        })
        .count()
}

/// Rank entries for one bundle: most-referenced first, then by kind (a signature
/// before an identifier before a bare parameter), then by name so the output is
/// stable.
///
/// When no exemplar mentions anything yet — a project on its first day — the
/// ranking still yields a deterministic prefix of the contract, so the author
/// step is never handed an empty contract while the table is not empty.
pub fn select_contract(
    entries: &[ContractEntry],
    exemplars: &[Exemplar],
    limit: usize,
) -> Vec<ContractEntry> {
    let mut ranked: Vec<(usize, &ContractEntry)> = entries
        .iter()
        .map(|entry| (mention_count(entry, exemplars), entry))
        .collect();
    ranked.sort_by(|left, right| {
        right
            .0
            .cmp(&left.0)
            .then(left.1.kind.rank().cmp(&right.1.kind.rank()))
            .then(left.1.name.cmp(&right.1.name))
    });
    ranked
        .into_iter()
        .take(limit)
        .map(|(_, entry)| entry.clone())
        .collect()
}

/// The bundle for one task shape.
///
/// Exemplars come from the tag (verified only); contract entries are ranked
/// against those exemplars; rules are the project's whole rules page, because
/// they are short and every script has to obey all of them.
pub fn assemble_recipe(
    conn: &Connection,
    project_id: &str,
    task_tag: &str,
) -> ApiResult<RecipeBundle> {
    let mut exemplars = list_exemplars(conn, project_id, task_tag)?;
    exemplars.truncate(MAX_RECIPE_EXEMPLARS);
    let entries = list_contract(conn, project_id, &ContractFilter::default())?;
    let contract = select_contract(&entries, &exemplars, MAX_RECIPE_CONTRACT);
    let rules = list_rules(conn, project_id)?;
    Ok(RecipeBundle {
        project_id: project_id.to_string(),
        task_tag: task_tag.to_string(),
        contract,
        exemplars,
        rules,
    })
}
