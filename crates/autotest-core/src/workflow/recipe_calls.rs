//! Which documented contract entries a case's script must cite, and the block
//! that puts them into the file.
//!
//! The author step produced a `pytest.skip` skeleton for every case, and the
//! citation index counted **0 references across all 20 generated scripts** of a
//! real project. The prompt carried the contract, the validator checked it, and
//! the bytes on disk never named it: the template generator only ever consulted
//! `dut_contracts` (a hand-written per-function-point driver contract), so a
//! project without one got skeletons for every case and
//! `kb_contract_entries` reached nobody. This module is that missing link.
//!
//! It is deterministic on purpose, and every rule is one a reader can re-check:
//!
//! * **The match is lexical, and it records which rule fired.** A case cites an
//!   entry when the case text names it, or quotes an identifier (`0xF190`) the
//!   entry documents, or shares two of the entry's own ASCII words. A case the
//!   contract does not cover is reported as uncovered rather than paired with the
//!   nearest entry — the same "silence over guesses" rule the validator keeps.
//! * **The block is code, not a comment.** [`super::scripts`] writes it at module
//!   level, so [`crate::knowledge::recipe_citations`] — which masks strings and
//!   comments — records the reference. A commented-out call is not a citation
//!   there, and is not one here.
//! * **The reference carries the entry's own name.** A name that is a Python
//!   identifier — ASCII or Chinese — is drafted as a call (`client.ReadVin(…)`,
//!   `client.主驾门解锁驱动()`); a name that is not (`CAN-H`,
//!   `其他三门/副驾解锁驱动`) is drafted as one string argument
//!   (`client.call("CAN-H")`). Both are shapes the citation lexer reads, and
//!   neither invents a name the document does not contain.
//! * **It cannot change how a run behaves on its own.** The drafted call sits in a
//!   `lambda` the test does not invoke through the block; a skeleton still skips,
//!   and `python <file>` still exits 0. What actually executes the documented call
//!   is the separate body [`super::dut_stub`] builds — and only when the entry
//!   documents something a test can judge.
//! * **A project with no contract still gets skeletons — and a reason.** Silence
//!   is the failure mode this module exists to remove, so the plan carries
//!   `skipped_reason` and the uncovered cases, and the route puts both in the
//!   step payload and the step summary.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::knowledge::recipe::{self, ContractEntry, ContractFilter};
use crate::knowledge::recipe_citations;

use super::assertion_gen;

/// How many entries one script may cite. Three is enough to show the call, its
/// identifier and its neighbour without turning a skeleton into a transcript.
pub const MAX_ENTRIES_PER_SCRIPT: usize = 3;

/// Why a case was paired with an entry. Recorded so a reviewer can check the
/// pairing instead of trusting it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatchBasis {
    /// The case text contains the entry's name.
    Name,
    /// The case text quotes one of the entry's `0x..` identifiers.
    Identifier,
    /// Two or more of the entry's own ASCII words appear in the case text.
    Token,
}

impl MatchBasis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Name => "name",
            Self::Identifier => "identifier",
            Self::Token => "token",
        }
    }
}

/// The module-level block for one script: the lines to write, and how many
/// documented entries they name. Two fields rather than one so the script's
/// `contract_refs` statistic counts *entries*, not lines — a block with a call and
/// an identifier for the same entry is one entry.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Block {
    pub lines: Vec<String>,
    pub entries: usize,
}

/// One entry a case must cite, with the shape the block needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Matched {
    pub entry_id: i64,
    pub name: String,
    pub kind: String,
    pub span: String,
    pub basis: MatchBasis,
    /// The `0x..` identifier the entry documents, if any. Emitted on its own line
    /// so the index records an identifier basis as well as the call.
    pub identifier: Option<String>,
    /// The drafted call (`client.ReadDataByIdentifier(0xF190, timeout_ms=1)` or
    /// `client.call("CAN-H")`), `None` when the name is neither an identifier nor
    /// one string literal.
    pub call: Option<String>,
    /// `call` or `literal` — which shape of reference the block writes, recorded
    /// so a reviewer can see why one entry is drafted as a call and its neighbour
    /// as an argument.
    pub shape: Option<recipe_citations::CiteShape>,
}

/// The whole batch's plan: what each case cites, and what could not be paired.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// Every contract entry of the project, all kinds.
    pub entries: usize,
    /// Of those, the ones a Python file can actually reference: a callable name that
    /// is a Python identifier or one string literal, or a `0x..` identifier. A name
    /// that is neither — `主驾门 解锁驱动`, the shape a wrapped table cell produces —
    /// cannot be cited from code at all, and pretending otherwise would be a fake
    /// row; [`Plan::uncitable`] carries it with the reason.
    pub citable: usize,
    /// Case title → the entries its script cites.
    pub matched: BTreeMap<String, Vec<Matched>>,
    /// Case title → the block its script carries.
    pub blocks: BTreeMap<String, Block>,
    /// Cases with no entry to cite, and why.
    pub uncovered: Vec<Value>,
    /// Citable entries nobody matched — the other half of "is the book used".
    pub unused: Vec<Value>,
    /// Entries that exist but cannot be referenced from a Python file.
    pub uncitable: Vec<Value>,
    /// Params that nothing can name directly but that are documented under an
    /// addressable entry ([`recipe_citations::param_parent`]). Reported apart from
    /// both other buckets: the script cites the owner, and the entry is reached
    /// through it — weaker evidence, never a draft of its own.
    pub borrowed: Vec<Value>,
    /// `Some("no_contract")` when the project has no entries at all.
    pub skipped_reason: Option<&'static str>,
}

impl Plan {
    pub fn matched_scripts(&self) -> usize {
        self.blocks.len()
    }

    pub fn matched_references(&self) -> usize {
        self.matched.values().map(Vec::len).sum()
    }

    /// The step payload's `recipe_contract` object: the numbers a reviewer needs,
    /// plus the reason the rest did not happen.
    pub fn summary(&self) -> Value {
        // Grouped by reason rather than one flat list: "70 params have no callable"
        // and "1 name has a space in it" are different findings, and only the second
        // is something a human can fix by fixing the document.
        let mut uncitable_by_reason: BTreeMap<String, usize> = BTreeMap::new();
        for entry in &self.uncitable {
            let reason = entry
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            *uncitable_by_reason.entry(reason).or_insert(0) += 1;
        }
        json!({
            "entries": self.entries,
            "citable": self.citable,
            "matched_scripts": self.matched_scripts(),
            "matched_references": self.matched_references(),
            "uncovered_cases": self.uncovered.len(),
            "unused_entries": self.unused.len(),
            "uncitable_entries": self.uncitable.len(),
            "borrowed_entries": self.borrowed.len(),
            "uncitable_by_reason": uncitable_by_reason,
            "skipped_reason": self.skipped_reason,
            "uncovered": self.uncovered,
            "uncitable": self.uncitable,
            "borrowed": self.borrowed,
            "matches": self
                .matched
                .iter()
                .map(|(title, entries)| {
                    json!({
                        "title": title,
                        "entries": entries
                            .iter()
                            .map(|entry| json!({
                                "entry_id": entry.entry_id,
                                "name": entry.name,
                                "kind": entry.kind,
                                "basis": entry.basis.as_str(),
                                "shape": entry.shape.map(|shape| shape.as_str()),
                            }))
                            .collect::<Vec<_>>(),
                    })
                })
                .collect::<Vec<_>>(),
        })
    }
}

/// The citation numbers of one author batch, read back from
/// `kb_entry_citations` — the same table the wiki's "cited by" column reads.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CitationAudit {
    /// Citable entries in the project at the time of the audit.
    pub citable: usize,
    /// Params reachable only through the entry they are documented under. Counted
    /// separately: a script citing the owner is not a script naming this entry.
    pub borrowed: usize,
    pub scripts: usize,
    pub cited_scripts: usize,
    pub citation_rows: usize,
    /// Citation rows whose basis is `direct` — the ones a reader can confirm by
    /// finding the name in the script.
    pub direct_rows: usize,
    /// Citation rows whose basis is `borrowed`.
    pub borrowed_rows: usize,
    /// Scripts with no citation at all, in batch order.
    pub uncited: Vec<String>,
}

impl CitationAudit {
    pub fn ok(&self) -> bool {
        self.uncited.is_empty()
    }

    /// References per script. Zero scripts is zero, not "undefined": the batch
    /// size is always known here.
    pub fn average(&self) -> f64 {
        if self.scripts == 0 {
            return 0.0;
        }
        self.citation_rows as f64 / self.scripts as f64
    }

    pub fn payload(&self) -> Value {
        json!({
            "citable_entries": self.citable,
            "borrowed_entries": self.borrowed,
            "scripts": self.scripts,
            "cited_scripts": self.cited_scripts,
            "citation_rows": self.citation_rows,
            "direct_rows": self.direct_rows,
            "borrowed_rows": self.borrowed_rows,
            "average_per_script": (self.average() * 100.0).round() / 100.0,
            "uncited_scripts": self.uncited,
        })
    }
}

/// `0xF190` from a documented `did` / `service` / name cell. Kept as a local alias
/// so the block renderer reads the way it writes; the rule itself lives with the
/// index that has to agree with it ([`recipe_citations::identifier_literal`]).
fn identifier_of(text: &str) -> Option<String> {
    recipe_citations::identifier_literal(text)
}

/// A name a Python file can call. The lexer reads Python 3's identifier rule, CJK
/// included, so `主驾门解锁驱动` is callable; a name that is not an identifier
/// (`CAN-H`, `其他三门/副驾解锁驱动`) is instead passed as one string argument by
/// [`literal_expression`], and [`crate::knowledge::recipe_citations::cite_shape`]
/// is the single place that decides which of the two applies.
fn is_callable_name(name: &str) -> bool {
    recipe_citations::is_python_name(name)
}

/// The entry's ASCII words: `ReadDataByIdentifier` → `read`, `data`, `by`,
/// `identifier`. Chinese characters carry no token here, which is why a pin name
/// only ever matches through [`MatchBasis::Name`].
fn entry_tokens(name: &str) -> BTreeSet<String> {
    let mut tokens = BTreeSet::new();
    let mut current = String::new();
    for character in name.chars() {
        if character.is_ascii_alphanumeric() {
            current.push(character.to_ascii_lowercase());
        } else {
            if current.chars().count() >= 3 {
                tokens.insert(current.clone());
            }
            current.clear();
        }
    }
    if current.chars().count() >= 3 {
        tokens.insert(current);
    }
    // Split the CamelCase the separator rule cannot see: `ReadDataByIdentifier`
    // is one word to the loop above and four words to a reader.
    let mut split: BTreeSet<String> = BTreeSet::new();
    for token in &tokens {
        let mut start = 0usize;
        let characters: Vec<char> = token.chars().collect();
        for index in 1..characters.len() {
            if characters[index].is_ascii_uppercase() || characters[index].is_ascii_digit() {
                let part: String = characters[start..index].iter().collect();
                if part.chars().count() >= 3 {
                    split.insert(part);
                }
                start = index;
            }
        }
        let tail: String = characters[start..].iter().collect();
        if tail.chars().count() >= 3 {
            split.insert(tail);
        }
    }
    tokens.extend(split);
    tokens
}

/// Everything a case says, lowercased — the text a match is made against.
///
/// `evidence` is included: a grounded case quotes its clause there, and the clause
/// is often the only place the identifier appears.
pub fn case_text(case: &Value) -> String {
    let mut text = String::new();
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
    if let Some(evidence) = case.get("evidence") {
        text.push_str(&evidence.to_string());
        text.push('\n');
    }
    text.to_lowercase()
}

fn score(entry: &ContractEntry, haystack: &str, tokens: &BTreeSet<String>) -> Option<MatchBasis> {
    let name = entry.name.trim();
    if !name.is_empty() {
        let lowered = name.to_lowercase();
        // A one-character name carries no evidence; the extractor does not emit
        // them, and a `"a" in text` match would pair everything with everything.
        if lowered.chars().count() >= 2 && haystack.contains(&lowered) {
            return Some(MatchBasis::Name);
        }
    }
    for cell in [&entry.did, &entry.service, &entry.name] {
        if let Some(literal) = identifier_of(cell) {
            if haystack.contains(&literal.to_lowercase()) {
                return Some(MatchBasis::Identifier);
            }
        }
    }
    // Only a callable has a shape a script can call in *some* way; matching a
    // prose entry on two shared words would cite a paragraph.
    if entry.kind == recipe::ContractKind::Callable && !tokens.is_empty() {
        let shared = entry_tokens(name)
            .into_iter()
            .filter(|token| tokens.contains(token))
            .count();
        if shared >= 2 {
            return Some(MatchBasis::Token);
        }
    }
    None
}

/// A dropped/kept parameter value for the drafted call.
///
/// Never invented: the documented default first, then the lower bound of the
/// documented range, then the type's empty value. The block is not executed, but a
/// value a reader can trace back to the entry is what makes it reviewable.
fn param_literal(param: &Value) -> String {
    if let Some(default) = param.get("default").filter(|value| !value.is_null()) {
        return assertion_gen::json_literal(default);
    }
    if let Some(range) = param.get("range").and_then(Value::as_str) {
        let head: String = range
            .chars()
            .skip_while(|c| !(c.is_ascii_digit() || *c == '-'))
            .take_while(|c| c.is_ascii_digit() || *c == '.' || *c == '-')
            .collect();
        if !head.is_empty() && head != "-" {
            return head;
        }
    }
    match param
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase()
        .as_str()
    {
        "int" | "integer" => "0".to_string(),
        "float" | "number" => "0.0".to_string(),
        "bool" | "boolean" => "False".to_string(),
        "str" | "string" | "text" => "\"\"".to_string(),
        "bytes" => "b\"\"".to_string(),
        _ => "None".to_string(),
    }
}

fn param_name(param: &Value) -> String {
    param
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// The drafted call: `client.ReadDataByIdentifier(0xF190, timeout_ms=1)`.
///
/// The documented identifier leads positionally (that is the convention
/// [`crate::knowledge::script_validate`] already accepts), then every documented
/// parameter by keyword, so a missing required parameter can never be a
/// violation of the generator's own output.
fn call_expression(entry: &ContractEntry) -> String {
    let mut arguments: Vec<String> = Vec::new();
    let identifier = identifier_of(&entry.did);
    if let Some(literal) = identifier.as_ref() {
        arguments.push(literal.clone());
    }
    for param in &entry.params {
        let name = param_name(param);
        if name.is_empty() || !is_callable_name(&name) {
            continue;
        }
        if identifier.is_some() && name.eq_ignore_ascii_case("did") {
            // Already supplied as the leading positional argument.
            continue;
        }
        arguments.push(format!("{name}={}", param_literal(param)));
    }
    format!("client.{}({})", entry.name.trim(), arguments.join(", "))
}

/// The drafted call for a name that is not a Python identifier:
/// `client.call("CAN-H")`.
///
/// `client.call` is the one name here the document does not describe, and it is
/// deliberate: the entry's own name is what the citation index matches, so the
/// call has to *carry* it as data. Writing `client.CAN-H(...)` is not Python, and
/// writing `client.CAN_H(...)` would cite a name the document never wrote. The
/// block sits in a `lambda` the test never invokes, so this is a draft a human
/// copies, not a call anything executes.
fn literal_expression(entry: &ContractEntry) -> String {
    let name = entry.name.trim();
    // `repr_str` is the same renderer the rest of the template uses; a name it
    // would have to escape is refused by `is_literal_name`, so the literal and the
    // name are byte-for-byte the same text.
    format!("client.call({})", super::pyrepr::repr_str(name))
}

/// The drafted reference for a `param` entry: the signal's name handed to a harness
/// helper — `client.read_signal("uC_AFE_SDA1")`.
///
/// `read_signal` is the second name in this block the document does not describe (the
/// first is `client.call`), and it is here for the same reason: the document names a
/// *signal*, not a client method. `client.uC_AFE_SDA1()` would claim a method the
/// document never described, while the string argument claims only that the document
/// documents a signal by this name — which is exactly what the entry row says. As
/// everywhere in this block the expression sits in a `lambda` the test never invokes,
/// so `python <file>` still exits 0 and the skeletons still skip.
fn signal_expression(entry: &ContractEntry) -> String {
    format!(
        "client.read_signal({})",
        super::pyrepr::repr_str(entry.name.trim())
    )
}

/// The drafted reference for an entry, in the shape
/// [`recipe_citations::entry_cite_shape`] allows — the same predicate the index and
/// the validator read, so the bytes and the count cannot disagree.
fn scope_call(entry: &ContractEntry) -> Option<String> {
    match recipe_citations::entry_cite_shape(entry) {
        Some(recipe_citations::CiteShape::Call) => Some(call_expression(entry)),
        Some(recipe_citations::CiteShape::Literal) => {
            if entry.kind == recipe::ContractKind::Param {
                Some(signal_expression(entry))
            } else {
                Some(literal_expression(entry))
            }
        }
        None => None,
    }
}

/// The module-level block: comments say what was matched, code says it in a way
/// the citation index can read.
fn render_block(entries: &[Matched]) -> Block {
    let mut lines: Vec<String> = vec![
        "# ---- 契约条目：生成器已对上（补全断言时照抄这里的调用，不要凭记忆重写）----".to_string(),
    ];
    for entry in entries {
        lines.push(format!(
            "# [{}] {} ← {}（{} 规则{}）",
            entry.kind,
            entry.name,
            entry.span,
            entry.basis.as_str(),
            entry
                .shape
                .map(|shape| format!("；引用形式 {}", shape.as_str()))
                .unwrap_or_default()
        ));
    }
    let identifiers: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry.identifier.clone())
        .collect();
    if !identifiers.is_empty() {
        lines.push(format!("CONTRACT_DIDS = [{}]", identifiers.join(", ")));
    }
    let calls: Vec<String> = entries
        .iter()
        .filter_map(|entry| entry.call.clone())
        .collect();
    if !calls.is_empty() {
        lines.push("CONTRACT_CALLS = [".to_string());
        for call in calls {
            lines.push(format!("    lambda client: {call},"));
        }
        lines.push("]".to_string());
    }
    Block {
        lines,
        entries: entries.len(),
    }
}

/// Build the batch's plan: one deterministic pass over the contract and the cases.
pub fn plan(conn: &Connection, project_id: &str, cases: &[Value]) -> ApiResult<Plan> {
    recipe::ensure(conn)?;
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    let mut report = Plan {
        entries: entries.len(),
        ..Plan::default()
    };
    if entries.is_empty() {
        report.skipped_reason = Some("no_contract");
    }

    let mut citable: Vec<(usize, Citable)> = Vec::new();
    for (position, entry) in entries.iter().enumerate() {
        let identifier = [&entry.did, &entry.service, &entry.name]
            .iter()
            .find_map(|cell| identifier_of(cell));
        let scope = Citable {
            call: scope_call(entry),
            identifier,
        };
        // One predicate decides "could a script reference this", and the drafted
        // reference is built from the same shape, so the count and the block cannot
        // disagree.
        if recipe_citations::is_citable(entry)
            && (scope.call.is_some() || scope.identifier.is_some())
        {
            citable.push((position, scope));
        } else if let Some(parent) = recipe_citations::param_parent(&entries, entry) {
            // Reachable only through the entry it is documented under. Not drafted —
            // the block writes the owner — and reported in its own bucket so the
            // "9 of 77 citable" claim is never inflated by a borrowed row.
            report.borrowed.push(json!({
                "name": entry.name,
                "kind": entry.kind.as_str(),
                "parent": parent.name,
                "parent_span": parent.span_label(),
            }));
        } else {
            report.uncitable.push(json!({
                "name": entry.name,
                "kind": entry.kind.as_str(),
                "reason": recipe_citations::uncitable_reason(entry),
            }));
        }
    }
    report.citable = citable.len();
    if report.citable == 0 && report.skipped_reason.is_none() {
        report.skipped_reason = Some("no_citable_entry");
    }

    let mut used: BTreeSet<i64> = BTreeSet::new();
    for case in cases {
        let title = case
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let haystack = case_text(case);
        let tokens: BTreeSet<String> = haystack
            .split(|c: char| !(c.is_ascii_alphanumeric()))
            .filter(|token| token.chars().count() >= 3)
            .map(|token| token.to_string())
            .collect();
        let mut scored: Vec<(u8, MatchBasis, usize, Option<String>)> = Vec::new();
        for (position, scope) in &citable {
            let entry = &entries[*position];
            let Some(basis) = score(entry, &haystack, &tokens) else {
                continue;
            };
            let weight = match basis {
                MatchBasis::Name => 3u8,
                MatchBasis::Identifier => 2,
                MatchBasis::Token => 1,
            };
            scored.push((weight, basis, *position, scope.identifier.clone()));
        }
        // Strongest rule first, then contract order: the same project and the same
        // cases always produce the same block.
        scored.sort_by(|left, right| right.0.cmp(&left.0).then(left.2.cmp(&right.2)));
        scored.truncate(MAX_ENTRIES_PER_SCRIPT);
        if scored.is_empty() {
            report.uncovered.push(json!({
                "title": title,
                "reason": if report.entries == 0 { "no_contract" } else { "no_match" },
            }));
            continue;
        }
        let mut matched: Vec<Matched> = Vec::new();
        // One name, one drafted line. A document set that ships three versions of the
        // same requirement lists `uC_AFE_SDA1` three times, and the index records all
        // three entries when the script names it once — so writing the same lambda
        // three times would only make the block repeat itself. The entry that survives
        // is the first in contract order, which is the tie-break the sort above already
        // uses.
        let mut drafted: BTreeSet<(String, String)> = BTreeSet::new();
        for (_, basis, position, identifier) in scored {
            let entry = &entries[position];
            let key = (
                entry.kind.as_str().to_string(),
                entry.name.trim().to_lowercase(),
            );
            if !drafted.insert(key) {
                // Still counted as used: a script that names this entry has used it,
                // whichever duplicate rows the index happens to attach to the name.
                used.insert(entry.id);
                continue;
            }
            used.insert(entry.id);
            matched.push(Matched {
                entry_id: entry.id,
                name: entry.name.clone(),
                kind: entry.kind.as_str().to_string(),
                span: entry.span_label(),
                basis,
                identifier,
                call: scope_call(&entries[position]),
                shape: recipe_citations::entry_cite_shape(entry),
            });
        }
        report.blocks.insert(title.clone(), render_block(&matched));
        report.matched.insert(title, matched);
    }

    for entry in &entries {
        if !used.contains(&entry.id)
            && citable
                .iter()
                .any(|(position, _)| entries[*position].id == entry.id)
        {
            report.unused.push(json!({
                "name": entry.name,
                "kind": entry.kind.as_str(),
                "span": entry.span_label(),
            }));
        }
    }
    Ok(report)
}

/// What an entry can be cited by: a call, an identifier, or both.
struct Citable {
    call: Option<String>,
    identifier: Option<String>,
}

/// Read the citation table back for one batch of scripts.
///
/// This is the acceptance measurement, not a re-implementation of it: the rows
/// come from `kb_entry_citations`, which was refreshed from the bytes that were
/// just written.
pub fn audit(
    conn: &Connection,
    project_id: &str,
    script_ids: &[String],
) -> ApiResult<CitationAudit> {
    recipe::ensure(conn)?;
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    // One predicate with the plan and the validator: the denominator of "the book
    // had something to cite" must not move between the three of them. `borrowed` is
    // the other denominator — entries reachable but not nameable — and is counted on
    // its own so the two are never added.
    let citable = entries
        .iter()
        .filter(|entry| recipe_citations::is_citable(entry))
        .count();
    let borrowed = entries
        .iter()
        .filter(|entry| {
            !recipe_citations::is_citable(entry)
                && recipe_citations::param_parent(&entries, entry).is_some()
        })
        .count();
    let mut counts: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    {
        let mut statement = conn.prepare(
            "SELECT script_id, basis, COUNT(*) FROM kb_entry_citations WHERE project_id = ?1 \
             GROUP BY script_id, basis",
        )?;
        let rows = statement.query_map([project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? as usize,
            ))
        })?;
        for row in rows {
            let (script_id, basis, count) = row?;
            let slot = counts.entry(script_id).or_insert((0, 0));
            if basis == recipe_citations::CiteBasis::Borrowed.as_str() {
                slot.1 += count;
            } else {
                slot.0 += count;
            }
        }
    }
    let mut report = CitationAudit {
        citable,
        borrowed,
        scripts: script_ids.len(),
        ..CitationAudit::default()
    };
    for script_id in script_ids {
        match counts.get(script_id).copied().unwrap_or((0, 0)) {
            (0, 0) => report.uncited.push(script_id.clone()),
            (direct, borrowed) => {
                report.cited_scripts += 1;
                report.citation_rows += direct + borrowed;
                report.direct_rows += direct;
                report.borrowed_rows += borrowed;
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::knowledge::recipe_citations;
    use crate::knowledge::recipe_extract::ParamDraft;
    use crate::workflow::store;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        store::ensure_workflow_tables(&conn).expect("workflow tables");
        crate::knowledge::store::ensure_knowledge_tables(&conn).expect("knowledge tables");
        conn
    }

    fn callable(conn: &Connection, name: &str, service: &str, did: &str, start: usize) {
        let draft = crate::knowledge::recipe_extract::ContractDraft {
            kind: recipe::ContractKind::Callable,
            name: name.to_string(),
            service: service.to_string(),
            did: did.to_string(),
            params: vec![ParamDraft {
                name: "timeout_ms".to_string(),
                data_type: "int".to_string(),
                range: "1~5000".to_string(),
                description: "应答超时".to_string(),
            }],
            returns: vec!["dict{code, value}".to_string()],
            errors: Vec::new(),
            char_start: start,
            char_end: start + 40,
        };
        recipe::insert_entry(conn, "p1", "doc-a", &draft).expect("entry");
    }

    /// A `param` entry: a signal name or a requirement row, with its own span.
    fn param(conn: &Connection, name: &str, doc: &str, start: usize, end: usize) {
        let draft = crate::knowledge::recipe_extract::ContractDraft {
            kind: recipe::ContractKind::Param,
            name: name.to_string(),
            service: String::new(),
            did: String::new(),
            params: Vec::new(),
            returns: Vec::new(),
            errors: Vec::new(),
            char_start: start,
            char_end: end,
        };
        recipe::insert_entry(conn, "p1", doc, &draft).expect("entry");
    }

    fn signal_case(name: &str) -> Value {
        json!({
            "title": format!("{name}-边界检查"),
            "function_point": name,
            "case_type": "功能",
            "priority": "中",
            "precondition": "台架就绪",
            "steps": [format!("给 {name} 输入边界值，读取返回")],
            "expected": [format!("{name} 有稳定读数")],
        })
    }

    fn vin_case() -> Value {
        json!({
            "title": "读取 VIN 主流程",
            "function_point": "读取VIN",
            "case_type": "功能",
            "priority": "高",
            "precondition": "台架就绪",
            "steps": ["发送 0x22 请求读取 VIN，ReadDataByIdentifier(0xF190)", "检查返回 17 字节 ASCII"],
            "expected": ["VIN 与整车铭牌一致"],
        })
    }

    fn unrelated_case() -> Value {
        json!({
            "title": "过压保护-主流程",
            "function_point": "过压保护",
            "case_type": "功能",
            "priority": "高",
            "precondition": "台架就绪",
            "steps": ["把输入置为 4200mV", "观察保护动作"],
            "expected": ["200ms 内上报过压故障"],
        })
    }

    /// ① The generated file names the entry — the fact the citation index reads.
    #[test]
    fn a_matched_case_carries_the_contract_call_into_the_script() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);

        let batch = plan(&conn, "p1", &[vin_case()]).expect("plan");
        assert_eq!(batch.entries, 1);
        assert_eq!(batch.citable, 1);
        assert_eq!(batch.matched_scripts(), 1);
        assert!(batch.skipped_reason.is_none());

        let authored = crate::workflow::scripts::author_scripts_with(
            &[vin_case()],
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let content = authored["scripts"][0]["content"]
            .as_str()
            .expect("content")
            .to_string();
        assert!(
            content.contains("client.ReadDataByIdentifier(0xF190, timeout_ms=1)"),
            "the call must be in the file:\n{content}"
        );
        assert!(content.contains("CONTRACT_DIDS = [0xF190]"), "{content}");
        // Still a runnable skeleton: the call is drafted, the test still skips.
        assert!(content.contains("pytest.skip("), "{content}");
        assert_eq!(authored["scripts"][0]["stats"]["contract_refs"], json!(1));
    }

    /// ② The index itself agrees, and it is the table the wiki reads.
    #[test]
    fn the_citation_index_counts_the_generated_script() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
        let cases = vec![vin_case(), unrelated_case()];
        let batch = plan(&conn, "p1", &cases).expect("plan");
        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");

        let mut indexed: Vec<(String, String)> = Vec::new();
        for (index, item) in authored["scripts"]
            .as_array()
            .expect("scripts")
            .iter()
            .enumerate()
        {
            indexed.push((
                format!("script_{index}"),
                item["content"].as_str().unwrap_or("").to_string(),
            ));
        }
        let rows = recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
        assert!(rows >= 1, "the index recorded nothing: {rows}");

        let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
        let report = audit(&conn, "p1", &ids).expect("audit");
        assert_eq!(report.scripts, 2);
        assert_eq!(report.cited_scripts, 1);
        assert_eq!(report.uncited, vec!["script_1".to_string()]);
        assert!(report.citation_rows >= 1);
        assert!(report.average() > 0.0);
    }

    /// ③ No contract: skeletons, and the reason is in the plan rather than
    /// implied by an empty column.
    #[test]
    fn a_project_without_a_contract_says_so_instead_of_failing_silently() {
        let conn = memory_db();
        let cases = vec![vin_case()];
        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(batch.skipped_reason, Some("no_contract"));
        assert!(batch.blocks.is_empty());
        assert_eq!(batch.uncovered.len(), 1);
        assert_eq!(batch.uncovered[0]["reason"], json!("no_contract"));

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let content = authored["scripts"][0]["content"].as_str().unwrap_or("");
        assert!(content.contains("pytest.skip("));
        assert!(!content.contains("CONTRACT_CALLS"));
    }

    /// The other degradation: entries exist, but nothing in Python can name them.
    ///
    /// A name with a space is the case that stays uncitable — a wrapped table cell
    /// produced it, no script can write it as an identifier, and quoting it as one
    /// string would claim the document wrote a name it never wrote. It is reported
    /// with that reason rather than folded into a silent zero.
    #[test]
    fn a_name_with_a_space_is_reported_with_the_reason_it_cannot_be_cited() {
        let conn = memory_db();
        callable(&conn, "主驾门 解锁驱动", "", "", 10);

        let batch = plan(&conn, "p1", &[vin_case()]).expect("plan");
        assert_eq!(batch.entries, 1);
        assert_eq!(batch.citable, 0);
        assert_eq!(batch.skipped_reason, Some("no_citable_entry"));
        assert_eq!(batch.uncitable.len(), 1);
        let reason = batch.uncitable[0]["reason"].as_str().unwrap_or("");
        assert!(reason.contains("空格"), "{reason}");
        let summary = batch.summary();
        assert_eq!(summary["uncitable_by_reason"][reason], json!(1), "{summary}");
        assert!(batch.blocks.is_empty());
    }

    /// The names a real Chinese requirement document yields — a Chinese identifier,
    /// a name with a slash, and a hyphenated CAN pair — are all cited, end to end:
    /// plan → file bytes → the index the wiki's column reads.
    ///
    /// This is the shape the earlier unit could not produce: the generator wrote a
    /// call for every entry, the lexer only knew `[A-Za-z_]`, and a contract of seven
    /// Chinese callables reached **zero** citations.
    #[test]
    fn chinese_and_hyphenated_contract_names_are_cited_end_to_end() {
        let conn = memory_db();
        let names = [
            "CAN-H",
            "CAN-L",
            "主驾门公共端",
            "主驾门解锁驱动",
            "其他三门/副驾解锁驱动",
            "对外供电",
            "碰撞硬线信号接收",
        ];
        for (index, name) in names.iter().enumerate() {
            callable(&conn, name, "", "", index * 60);
        }

        let mut cases: Vec<Value> = Vec::new();
        for index in 0..20 {
            let name = names[index % names.len()];
            cases.push(json!({
                "title": format!("{name}-功能验证-{index:02}"),
                "function_point": name,
                "case_type": "功能",
                "priority": "中",
                "precondition": "台架就绪",
                "steps": [format!("调用 {name}，检查返回")],
                "expected": [format!("{name} 返回成功")],
            }));
        }

        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(batch.entries, 7);
        assert_eq!(batch.citable, 7, "every name has a shape now: {:#?}", batch.uncitable);
        assert_eq!(batch.matched_scripts(), 20);
        assert_eq!(batch.matched_references(), 20);
        assert!(batch.skipped_reason.is_none());

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let scripts = authored["scripts"].as_array().cloned().unwrap_or_default();
        // The two shapes, visible in the bytes: an identifier is a callee, anything
        // else is one string argument that carries the name verbatim.
        let bodies: Vec<&str> = scripts
            .iter()
            .map(|script| script["content"].as_str().unwrap_or(""))
            .collect();
        assert!(
            bodies
                .iter()
                .any(|body| body.contains("client.主驾门解锁驱动(")),
            "a Chinese identifier must be drafted as a call"
        );
        assert!(
            bodies
                .iter()
                .any(|body| body.contains("client.call('CAN-H')")),
            "a hyphenated name must be drafted as an argument"
        );

        let indexed: Vec<(String, String)> = scripts
            .iter()
            .enumerate()
            .map(|(index, script)| {
                (
                    format!("script_{index}"),
                    script["content"].as_str().unwrap_or("").to_string(),
                )
            })
            .collect();
        recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");

        let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
        let report = audit(&conn, "p1", &ids).expect("audit");
        assert_eq!(report.scripts, 20);
        assert_eq!(report.cited_scripts, 20, "{:?}", report.uncited);
        assert_eq!(report.citation_rows, 20);
        assert!(report.ok());

        // And the wiki's own column agrees: every documented entry is cited.
        let panorama = recipe_citations::panorama(&conn, "p1").expect("panorama");
        assert_eq!(panorama.cited, 7, "{:#?}", panorama.entries);
        assert_eq!(panorama.uncited, 0);
        assert_eq!(panorama.citing_scripts, 20);
    }

    /// Regression: a name in a docstring, a comment or the metadata every skeleton
    /// carries is not a citation, however the name is spelled.
    #[test]
    fn a_chinese_name_in_prose_is_not_a_citation() {
        let conn = memory_db();
        callable(&conn, "主驾门解锁驱动", "", "", 10);
        let source = concat!(
            "CASE_TITLE = '主驾门解锁驱动'\n",
            "STEPS = ['主驾门解锁驱动']\n",
            "\n",
            "def test_unlock():\n",
            "    \"\"\"验证 主驾门解锁驱动 的动作\"\"\"\n",
            "    # 主驾门解锁驱动 只在注释里\n",
            "    import pytest\n",
            "    pytest.skip('主驾门解锁驱动 未实现')\n",
        );
        let indexed = vec![("script_prose".to_string(), source.to_string())];
        let written = recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
        assert_eq!(written, 0, "prose and metadata cite nothing");
        let report = audit(&conn, "p1", &["script_prose".to_string()]).expect("audit");
        assert_eq!(report.cited_scripts, 0);
        assert!(!report.ok());
    }

    /// An uncovered case is paired with nothing, and says which rule failed.
    #[test]
    fn a_case_the_contract_does_not_cover_is_reported_with_a_reason() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
        let batch = plan(&conn, "p1", &[unrelated_case()]).expect("plan");
        assert!(batch.blocks.is_empty());
        assert_eq!(batch.uncovered[0]["reason"], json!("no_match"));
        assert_eq!(batch.unused.len(), 1, "an unused entry is a finding too");
    }

    /// The identifier rule: a case that only quotes the DID still cites the entry.
    #[test]
    fn quoting_the_documented_identifier_is_enough_to_match() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
        let case = json!({
            "title": "读取零件号",
            "function_point": "读取零件号",
            "case_type": "功能",
            "steps": ["用服务 0x22、数据标识 0xF190 读取零件号"],
            "expected": ["返回 12 字节 ASCII"],
        });
        let batch = plan(&conn, "p1", &[case]).expect("plan");
        let matched = &batch.matched["读取零件号"];
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].basis, MatchBasis::Identifier);
    }

    /// The acceptance shape: a contract that covers the cases. Twenty cases, each
    /// quoting a documented callable, and every generated script cites at least one
    /// entry — measured end to end (plan → file bytes → citation index → audit),
    /// not by counting what the plan intended.
    #[test]
    fn every_script_cites_an_entry_when_the_contract_covers_the_cases() {
        let conn = memory_db();
        callable(&conn, "ReadVin", "0x22", "0xF190", 10);
        callable(&conn, "ReadPartNumber", "0x22", "0xF187", 60);
        callable(&conn, "ReadBatteryId", "0x22", "0xF191", 110);

        let mut cases: Vec<Value> = Vec::new();
        for index in 0..20 {
            let (name, did) = match index % 3 {
                0 => ("ReadVin", "0xF190"),
                1 => ("ReadPartNumber", "0xF187"),
                _ => ("ReadBatteryId", "0xF191"),
            };
            cases.push(json!({
                "title": format!("诊断读取-{index}"),
                "function_point": "诊断读取",
                "case_type": "功能",
                "priority": "中",
                "steps": [format!("调用 {name}({did}) 读取数据")],
                "expected": ["返回值与整车记录一致"],
            }));
        }

        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(
            batch.matched_scripts(),
            20,
            "{}",
            batch.skipped_reason.unwrap_or("-")
        );

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let mut indexed: Vec<(String, String)> = Vec::new();
        for (index, item) in authored["scripts"]
            .as_array()
            .expect("scripts")
            .iter()
            .enumerate()
        {
            indexed.push((
                format!("script_{index}"),
                item["content"].as_str().unwrap_or("").to_string(),
            ));
        }
        recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
        let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
        let report = audit(&conn, "p1", &ids).expect("audit");
        assert_eq!(report.scripts, 20);
        assert_eq!(report.cited_scripts, 20, "{:?}", report.uncited);
        assert!(
            report.average() >= 1.0,
            "average {} rows per script",
            report.average()
        );
        assert!(report.ok());
    }

    #[test]
    fn the_audit_names_an_empty_batch_as_cited_by_nothing() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
        let report = audit(&conn, "p1", &["script_a".to_string()]).expect("audit");
        assert_eq!(report.cited_scripts, 0);
        assert!(!report.ok());
        assert_eq!(report.uncited, vec!["script_a".to_string()]);
        assert_eq!(report.average(), 0.0);
        assert_eq!(report.payload()["citable_entries"], json!(1));
    }

    /// A signal row is a citable entry: the case naming it is paired with it, the
    /// block drafts the name as one string argument, and the index reads it back.
    ///
    /// This is the half that was missing — the 7-callable contract of a real project
    /// left every `param` row with an empty column, so a signal the document spells
    /// out (`uC_AFE_SDA1`) could not be cited by any generated script.
    #[test]
    fn a_signal_row_is_drafted_as_an_argument_and_indexed() {
        let conn = memory_db();
        param(&conn, "uC_AFE_SDA1", "doc-pin", 10, 50);
        let cases = vec![signal_case("uC_AFE_SDA1")];

        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(batch.entries, 1);
        assert_eq!(batch.citable, 1, "{:#?}", batch.uncitable);
        assert_eq!(batch.uncitable.len(), 0);
        assert_eq!(batch.uncovered.len(), 0);
        let matched = &batch.matched["uC_AFE_SDA1-边界检查"];
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].kind, "param");
        assert_eq!(
            matched[0].shape,
            Some(recipe_citations::CiteShape::Literal),
            "a param is referenced by name, not as a method"
        );
        assert_eq!(
            matched[0].call.as_deref(),
            Some("client.read_signal('uC_AFE_SDA1')")
        );

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let content = authored["scripts"][0]["content"]
            .as_str()
            .expect("content")
            .to_string();
        assert!(
            content.contains("client.read_signal('uC_AFE_SDA1')"),
            "{content}"
        );
        // The skeleton still skips: naming the signal is a draft, not a run.
        assert!(content.contains("pytest.skip("), "{content}");

        let indexed = vec![("script_0".to_string(), content)];
        recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
        let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
        assert_eq!(report.citable, 1);
        assert_eq!(report.cited_scripts, 1);
        assert_eq!(report.citation_rows, 1);
        assert_eq!(report.direct_rows, 1);
        assert_eq!(report.borrowed_rows, 0);
    }

    /// The same signal documented in three document versions is one drafted line: the
    /// index records every entry the name resolves to, so repeating the lambda would
    /// only make the block repeat itself.
    #[test]
    fn a_name_documented_twice_is_drafted_once_and_cites_both_rows() {
        let conn = memory_db();
        param(&conn, "uC_AFE_SDA1", "doc-v1", 10, 50);
        param(&conn, "uC_AFE_SDA1", "doc-v2", 60, 100);
        let cases = vec![signal_case("uC_AFE_SDA1")];

        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(batch.entries, 2);
        assert_eq!(batch.citable, 2);
        let matched = &batch.matched["uC_AFE_SDA1-边界检查"];
        assert_eq!(matched.len(), 1, "one name, one line: {matched:#?}");
        assert_eq!(batch.matched_references(), 1);
        // Neither duplicate is reported as unused: the script names it.
        assert_eq!(batch.unused.len(), 0);

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let content = authored["scripts"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        assert_eq!(
            content.matches("read_signal('uC_AFE_SDA1')").count(),
            1,
            "{content}"
        );
        let indexed = vec![("script_0".to_string(), content)];
        recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
        // One line in the script still cites both documented rows.
        let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
        assert_eq!(report.direct_rows, 2);
        assert_eq!(report.cited_scripts, 1);
    }

    /// A requirement row that Python cannot name is *borrowed* when it is documented
    /// right under an addressable entry — reported in its own bucket, never as
    /// citable and never as uncitable.
    #[test]
    fn a_requirement_row_under_a_callable_is_reported_as_borrowed() {
        let conn = memory_db();
        callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
        // `callable` writes 10..50 in doc-a; this row follows it at 120..160.
        param(&conn, "充电超时", "doc-a", 120, 160);
        let cases = vec![vin_case()];

        let batch = plan(&conn, "p1", &cases).expect("plan");
        assert_eq!(batch.entries, 2);
        assert_eq!(batch.citable, 1, "only the callable is nameable");
        assert_eq!(batch.uncitable.len(), 0, "{:#?}", batch.uncitable);
        assert_eq!(batch.borrowed.len(), 1);
        assert_eq!(batch.borrowed[0]["name"], json!("充电超时"));
        assert_eq!(batch.borrowed[0]["parent"], json!("ReadDataByIdentifier"));
        assert_eq!(batch.summary()["borrowed_entries"], json!(1));

        let authored = crate::workflow::scripts::author_scripts_with(
            &cases,
            "pytest",
            &BTreeMap::new(),
            &batch.blocks,
            &BTreeMap::new(),
        )
        .expect("scripts");
        let content = authored["scripts"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let indexed = vec![("script_0".to_string(), content.clone())];
        recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");

        // The script names the owner and nothing else; the borrowed row is the index's
        // own statement that the param is reachable through it.
        let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
        assert_eq!(report.citable, 1, "the callable; the param is not citable");
        assert_eq!(report.borrowed, 1);
        // The block names the owner on two lines (the `CONTRACT_DIDS` list and the
        // drafted call), so one borrowed row accompanies each direct one — equal
        // counts, in separate columns. Adding them would claim twice the evidence.
        assert_eq!(report.direct_rows, 2, "{content}");
        assert_eq!(report.borrowed_rows, report.direct_rows);
        assert_eq!(report.citation_rows, report.direct_rows + report.borrowed_rows);
        assert_eq!(report.payload()["borrowed_entries"], json!(1));
    }
}
