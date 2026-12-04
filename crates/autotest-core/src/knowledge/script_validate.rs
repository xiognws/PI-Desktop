//! Unit 4 of the knowledge design: the validator (§4 of
//! `docs/dev/llm-wiki-autotest-knowledge.md`).
//!
//! Retrieval finds, the validator proves. After the author step emits a script,
//! code — not a model — checks whether it actually copied the contract:
//!
//! | check | rule |
//! | --- | --- |
//! | unknown-callable | a called name that is not a `kind=callable` entry |
//! | arity-mismatch | more arguments than the entry documents |
//! | missing-required-param | a documented, required parameter was not supplied |
//! | unknown-field | an assertion reads a field the entry does not return |
//! | identifier-mismatch | a `0x..` identifier that is not in the contract |
//!
//! Two properties matter more than coverage:
//!
//! * **No dependency and no parser.** Everything here is a regex plus the small
//!   scanner in [`super::script_validate_lex`]. A real Python parser would be a
//!   second compiler to maintain, and the text that matters is what the model
//!   wrote, not what Python accepted.
//! * **Silence over guesses.** A miss is one script that reaches the harness
//!   unchecked; a false report teaches the repair loop to ignore the validator.
//!   Every check therefore needs a documented basis — a resolved contract entry, a
//!   known identifier width, a field name visible in the source — and skips
//!   everything else. `checked` says how many decisions were actually made, so an
//!   empty report reads as "nothing to check", not "the script is perfect".
//!
//! The report is recorded with the step and, when it is not empty, rendered by
//! [`render_repair`] as a prompt that quotes the violated entry verbatim. It never
//! blocks: the script is already on disk and has to be runnable first.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;

use super::recipe::{self, ContractEntry, ContractFilter};
use super::script_validate_lex as lex;

/// The five contract checks of the design, plus two coverage checks that answer a
/// different question: "the script disagrees with the contract" versus "the script
/// never used it".
///
/// The split matters because the two need opposite handling. A disagreement is a
/// defect to repair; "calls the documented entry but asserts nothing yet" is the
/// normal state of a drafted script and must not fail anything. So the five
/// disagreement kinds go in `violations`, and the two coverage kinds go in
/// `advisories` — the author step warns about the second without pretending the
/// first happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ViolationKind {
    UnknownCallable,
    ArityMismatch,
    MissingRequiredParam,
    UnknownField,
    IdentifierMismatch,
    /// The script calls a documented entry and contains no assertion at all.
    MissingAssertion,
    /// The script is a pure `pytest.skip` skeleton while the project documents
    /// entries a script could cite.
    SkeletonWithoutCitation,
}

impl ViolationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::UnknownCallable => "unknown-callable",
            Self::ArityMismatch => "arity-mismatch",
            Self::MissingRequiredParam => "missing-required-param",
            Self::UnknownField => "unknown-field",
            Self::IdentifierMismatch => "identifier-mismatch",
            Self::MissingAssertion => "missing-assertion",
            Self::SkeletonWithoutCitation => "skeleton-no-citation",
        }
    }

    /// Whether this finding blocks "the script copied the contract".
    pub fn is_blocking(self) -> bool {
        !matches!(self, Self::MissingAssertion | Self::SkeletonWithoutCitation)
    }
}

/// One disagreement between a script and the contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Violation {
    pub kind: ViolationKind,
    /// Short reason, in the language of the repair prompt.
    pub detail: String,
    /// The contract entry the check was made against — the thing to quote.
    pub entry_name: String,
    /// `L12: resp = client.ReadDataByIdentifier(0xF190)` — where to look.
    pub span_hint: String,
}

impl Violation {
    fn to_json(&self) -> Value {
        json!({
            "kind": self.kind.as_str(),
            "detail": self.detail,
            "entry_name": self.entry_name,
            "span_hint": self.span_hint,
        })
    }
}

/// What the author step records and logs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ValidationReport {
    /// Contract disagreements — the five blocking kinds.
    pub violations: Vec<Violation>,
    /// Coverage findings that must not block: no assertion yet, or a skeleton that
    /// never cited a documented entry.
    pub advisories: Vec<Violation>,
    /// How many decisions were actually made. Zero means the contract gave the
    /// validator nothing to check, not that the script is clean.
    pub checked: usize,
    /// Calls that resolved to a documented entry.
    pub calls: usize,
    /// References the citation index would record for this text: resolved call
    /// sites plus documented identifiers. Counted with the index's own rules
    /// ([`super::recipe_citations`]) so the two can never disagree.
    pub citations: usize,
    /// Entries in the project that a Python file could reference at all.
    pub citable: usize,
}

impl ValidationReport {
    pub fn is_clean(&self) -> bool {
        self.violations.is_empty()
    }

    /// Coverage findings, which the author step warns about but does not count as
    /// a contract violation.
    pub fn advisory_kinds(&self) -> BTreeMap<&'static str, usize> {
        let mut counts = BTreeMap::new();
        for advisory in &self.advisories {
            *counts.entry(advisory.kind.as_str()).or_insert(0) += 1;
        }
        counts
    }

    /// The one-line hints the step summary carries, in the order they were found.
    pub fn coverage_hints(&self) -> Vec<String> {
        self.advisories
            .iter()
            .map(admission)
            .collect()
    }

    /// Violations per kind, for the one warn line the route writes.
    pub fn kind_counts(&self) -> BTreeMap<&'static str, usize> {
        let mut counts = BTreeMap::new();
        for violation in &self.violations {
            *counts.entry(violation.kind.as_str()).or_insert(0) += 1;
        }
        counts
    }

    /// Fold another script's report in, tagging its spans with the file name so a
    /// batch report still says which file to open.
    pub fn absorb(&mut self, script_name: &str, other: ValidationReport) {
        self.checked += other.checked;
        self.calls += other.calls;
        self.citations += other.citations;
        self.citable = self.citable.max(other.citable);
        for mut violation in other.violations {
            violation.span_hint = format!("{script_name} {}", violation.span_hint);
            self.violations.push(violation);
        }
        for mut advisory in other.advisories {
            advisory.span_hint = format!("{script_name} {}", advisory.span_hint);
            self.advisories.push(advisory);
        }
    }

    /// The step payload's `validation` object.
    pub fn payload(&self) -> Value {
        json!({
            "checked": self.checked,
            "violated": !self.is_clean(),
            "total": self.violations.len(),
            "blocking": self
                .violations
                .iter()
                .filter(|violation| violation.kind.is_blocking())
                .count(),
            "kinds": self.kind_counts(),
            "violations": self
                .violations
                .iter()
                .map(Violation::to_json)
                .collect::<Vec<_>>(),
            "calls": self.calls,
            "citations": self.citations,
            "citable_entries": self.citable,
            "advisory_total": self.advisories.len(),
            "advisory_kinds": self.advisory_kinds(),
            "advisories": self
                .advisories
                .iter()
                .map(Violation::to_json)
                .collect::<Vec<_>>(),
        })
    }
}

/// The sentence a person reads for a coverage finding.
fn admission(advisory: &Violation) -> String {
    match advisory.kind {
        ViolationKind::MissingAssertion => format!(
            "{}：调用了契约条目 {}，但还没有断言（骨架阶段允许，补全时必须断言）",
            advisory.span_hint, advisory.entry_name
        ),
        ViolationKind::SkeletonWithoutCitation => format!(
            "{}：纯骨架，没有引用任何契约条目（契约里有 {} 条可引用条目）",
            advisory.span_hint, advisory.detail
        ),
        _ => format!("{}：{}", advisory.span_hint, advisory.detail),
    }
}

/// The contract as a script checker needs it: names to resolve, identifiers to
/// recognise, return shapes to compare against.
struct Index {
    entries: Vec<ContractEntry>,
    /// Lowercased callable name → entry positions. More than one when a project
    /// documented the same API twice.
    callables: BTreeMap<String, Vec<usize>>,
    /// Lowercased name → positions, **every kind**. This is the citation question
    /// ("does the script name a documented entry"), which is wider than the
    /// callable question ("is this call well-formed").
    names: BTreeMap<String, Vec<usize>>,
    /// Normalised hex identifier → entry positions, so a matched literal can be
    /// attributed to the entry it cites (the citation count is per entry and line).
    by_hex: BTreeMap<String, Vec<usize>>,
    /// Normalised hex identifiers of every entry.
    known_hex: BTreeSet<String>,
    /// Hex digit counts that exist in the contract. A literal of any other width
    /// is not a DID or a service and is left alone.
    hex_widths: BTreeSet<usize>,
    /// Entries a Python file could reference at all — the denominator of "the
    /// contract had something to cite".
    citable: usize,
}

impl Index {
    fn load(conn: &Connection, project_id: &str) -> ApiResult<Self> {
        let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
        let mut callables: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        let mut names: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        let mut by_hex: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        let mut known_hex: BTreeSet<String> = BTreeSet::new();
        let mut hex_widths: BTreeSet<usize> = BTreeSet::new();
        let mut citable = 0usize;
        for (position, entry) in entries.iter().enumerate() {
            if entry.kind == recipe::ContractKind::Callable {
                callables
                    .entry(entry.name.to_lowercase())
                    .or_default()
                    .push(position);
            }
            names
                .entry(entry.name.trim().to_lowercase())
                .or_default()
                .push(position);
            if super::recipe_citations::is_citable(entry) {
                citable += 1;
            }
            for text in [&entry.name, &entry.did, &entry.service] {
                if let Some(digits) = lex::hex_digits(text) {
                    hex_widths.insert(digits.len());
                    let normalised = lex::normalise_hex(digits);
                    by_hex
                        .entry(normalised.clone())
                        .or_default()
                        .push(position);
                    known_hex.insert(normalised);
                }
            }
        }
        Ok(Self {
            entries,
            callables,
            names,
            by_hex,
            known_hex,
            hex_widths,
            citable,
        })
    }

    /// The one entry a call may be judged against. `None` when the name is
    /// documented twice with different shapes: an ambiguous contract cannot
    /// refute a script.
    fn resolve(&self, positions: &[usize]) -> Option<&ContractEntry> {
        let first = self.entries.get(*positions.first()?)?;
        let wanted = signature(first);
        let differs = positions
            .iter()
            .skip(1)
            .filter_map(|position| self.entries.get(*position))
            .any(|entry| signature(entry) != wanted);
        if differs {
            return None;
        }
        Some(first)
    }

    fn return_fields(&self, entry: &ContractEntry) -> BTreeSet<String> {
        let mut fields = BTreeSet::new();
        for item in &entry.returns {
            match item {
                Value::String(text) => {
                    for token in lex::tokens(text) {
                        fields.insert(token.to_lowercase());
                    }
                }
                Value::Object(map) => {
                    for key in map.keys() {
                        fields.insert(key.to_lowercase());
                    }
                }
                _ => {}
            }
        }
        fields
    }

    fn validate(&self, source: &str) -> ValidationReport {
        let mut report = ValidationReport {
            citable: self.citable,
            ..ValidationReport::default()
        };
        let lines: Vec<&str> = source.lines().collect();
        let masked = lex::mask_code(source);
        let defined = lex::defined_names(&masked);
        // Variable → contract entry that produced it. Only bindings through a
        // *resolved* callable are tracked, so a helper's return value is never
        // compared against the contract's return shape.
        let mut bindings: BTreeMap<String, usize> = BTreeMap::new();
        // Without a single documented callable there is no vocabulary to refute a
        // script with: every CamelCase name would look invented.
        let judge_calls = !self.callables.is_empty();
        // The first entry the script actually names — what a coverage hint quotes.
        let mut first_cited: Option<(String, usize)> = None;
        // `(entry position, line)` — the same unit the citation index stores, so
        // `client.ReadDataByIdentifier(0xF190)` on one line is one reference and not
        // two. Counting per (entry, line) is what makes this number comparable with
        // `kb_entry_citations` instead of merely similar to it.
        let mut cited: BTreeSet<(usize, usize)> = BTreeSet::new();

        for call in lex::call_sites(&masked) {
            let name = call.name.clone();
            if defined.contains(&name) {
                continue;
            }
            // Citation counting uses the index's own rule: any documented name,
            // any kind, no "looks like an API" gate.
            if let Some(positions) = self.names.get(&name.trim().to_lowercase()) {
                let line = lex::line_of(&masked, call.offset);
                for position in positions {
                    cited.insert((*position, line));
                }
                if first_cited.is_none() {
                    first_cited = Some((name.clone(), line))
                }
            }
            if !judge_calls || !looks_like_contract_callable(&name) {
                continue;
            }
            report.checked += 1;
            let hint = lex::span_hint(&lines, lex::line_of(&masked, call.offset));
            let Some(positions) = self.callables.get(&name.to_lowercase()) else {
                report.violations.push(Violation {
                    kind: ViolationKind::UnknownCallable,
                    detail: format!("契约里没有名为 {name} 的可调用条目"),
                    entry_name: name,
                    span_hint: hint,
                });
                continue;
            };
            let Some(entry) = self.resolve(positions) else {
                continue;
            };
            report.calls += 1;
            if let Some(variable) = lex::assigned_variable(&masked, call.offset) {
                if let Some(position) = positions.first() {
                    bindings.insert(variable, *position);
                }
            }
            if let Some(arguments) = call.arguments.as_ref() {
                self.check_arguments(entry, arguments, &hint, &mut report);
            }
        }

        self.check_assertions(&masked, source, &lines, &bindings, &mut report);
        // The second name shape the index records: a documented name passed as one
        // string argument of a device call (`dut.can_send("CAN-H")`). Counted here
        // with the same `names` map and the same (entry, line) unit as a callee, so
        // `report.citations` stays comparable with `kb_entry_citations`.
        for literal in lex::named_string_arguments(&masked, source) {
            let Some(positions) = self.names.get(&literal.text.trim().to_lowercase()) else {
                continue;
            };
            let line = lex::line_of(&masked, literal.offset);
            for position in positions {
                cited.insert((*position, line));
            }
        }
        self.check_identifiers(&masked, &lines, &mut cited, &mut report);
        report.citations = cited.len();
        self.check_coverage(&masked, &mut report, first_cited);
        report
    }

    /// The two coverage questions the design did not ask, and the reason 20
    /// generated scripts could cite nothing while every other check passed.
    ///
    /// Both findings are advisories: a drafted script that calls the documented
    /// entry and has not asserted yet is the normal intermediate state, and it must
    /// stay "passing" so the step is not turned off. A skeleton that cites nothing
    /// while the project documents citable entries is the failure this whole unit
    /// exists to make visible, so it is reported by name and the author step puts
    /// it in the step summary.
    fn check_coverage(
        &self,
        masked: &str,
        report: &mut ValidationReport,
        first_cited: Option<(String, usize)>,
    ) {
        let asserts = has_assertion(masked);
        if report.calls > 0 && !asserts {
            let (name, line) = first_cited.clone().unwrap_or_default();
            report.advisories.push(Violation {
                kind: ViolationKind::MissingAssertion,
                detail: "调用了契约条目，但没有 assert / pytest.raises".to_string(),
                entry_name: name,
                span_hint: format!("L{line}"),
            });
        }
        if self.citable == 0 || report.citations > 0 {
            return;
        }
        if !masked.contains("pytest.skip(") {
            return;
        }
        report.advisories.push(Violation {
            kind: ViolationKind::SkeletonWithoutCitation,
            detail: self.citable.to_string(),
            entry_name: String::new(),
            span_hint: "L1".to_string(),
        });
    }

    /// Arity and required parameters.
    ///
    /// The documented call shape may carry the entry's DID as a leading positional
    /// argument (`ReadDataByIdentifier(0xF190, 1000)`), which is how the design's
    /// own example reads: the DID is the target, the documented parameters follow
    /// it.
    fn check_arguments(
        &self,
        entry: &ContractEntry,
        arguments: &[String],
        hint: &str,
        report: &mut ValidationReport,
    ) {
        if entry.params.is_empty() {
            // Nothing documented: any count is consistent with the contract.
            return;
        }
        let mut positional = 0usize;
        let mut keywords: Vec<String> = Vec::new();
        for argument in arguments.iter().filter(|item| !item.is_empty()) {
            match lex::keyword_name(argument) {
                Some(keyword) => keywords.push(keyword),
                None => positional += 1,
            }
        }
        let mut offset = 0usize;
        if !entry.did.trim().is_empty() {
            let leading_hex = arguments.iter().any(|item| {
                !item.is_empty()
                    && lex::keyword_name(item).is_none()
                    && lex::hex_digits(item).is_some()
            });
            if leading_hex {
                offset = 1;
            }
        }
        let provided = positional.saturating_sub(offset);
        report.checked += 1;
        if provided > entry.params.len() {
            report.violations.push(Violation {
                kind: ViolationKind::ArityMismatch,
                detail: format!(
                    "给了 {provided} 个位置参数，契约只声明 {} 个",
                    entry.params.len()
                ),
                entry_name: entry.name.clone(),
                span_hint: hint.to_string(),
            });
            return;
        }
        for (position, param) in entry.params.iter().enumerate() {
            if !param_required(param) {
                continue;
            }
            let name = param_name(param);
            let covered = if keywords.is_empty() {
                position < provided
            } else {
                keywords.contains(&name) || position < provided
            };
            if covered {
                continue;
            }
            report.violations.push(Violation {
                kind: ViolationKind::MissingRequiredParam,
                detail: format!("缺 {name}"),
                entry_name: entry.name.clone(),
                span_hint: hint.to_string(),
            });
        }
    }

    /// Assertions on the return shape of a resolved call.
    fn check_assertions(
        &self,
        masked: &str,
        source: &str,
        lines: &[&str],
        bindings: &BTreeMap<String, usize>,
        report: &mut ValidationReport,
    ) {
        for (variable, position) in bindings {
            let Some(entry) = self.entries.get(*position) else {
                continue;
            };
            let fields = self.return_fields(entry);
            if fields.is_empty() {
                continue;
            }
            for (offset, field) in lex::field_accesses(masked, source, variable) {
                let line = lex::line_of(masked, offset);
                if !lex::line_contains(masked, line, "assert") {
                    continue;
                }
                report.checked += 1;
                if fields.contains(&field.to_lowercase()) {
                    continue;
                }
                report.violations.push(Violation {
                    kind: ViolationKind::UnknownField,
                    detail: format!("{} 的返回结构里没有字段 {field}", entry.name),
                    entry_name: entry.name.clone(),
                    span_hint: lex::span_hint(lines, line),
                });
            }
        }
    }

    /// `0x..` literals on a line that talks about a DID or a service.
    ///
    /// The context requirement is what keeps this quiet: a script is full of legal
    /// hex bytes (`bytes([0x7F])`, a mask, an expected payload), and only a literal
    /// named as an identifier can be held against the contract.
    fn check_identifiers(
        &self,
        masked: &str,
        lines: &[&str],
        cited: &mut BTreeSet<(usize, usize)>,
        report: &mut ValidationReport,
    ) {
        if self.known_hex.is_empty() {
            return;
        }
        let mut cursor = 0usize;
        while cursor < masked.len() {
            let Some(found) = masked[cursor..]
                .find("0x")
                .or_else(|| masked[cursor..].find("0X"))
            else {
                break;
            };
            let start = cursor + found;
            cursor = start + 2;
            let Some(digits) = lex::hex_digits(&masked[start..]) else {
                continue;
            };
            let line = lex::line_of(masked, start);
            if !lex::line_mentions_identifier(masked, line) {
                continue;
            }
            if !self.hex_widths.contains(&digits.len()) {
                continue;
            }
            report.checked += 1;
            let normalised = lex::normalise_hex(digits);
            if self.known_hex.contains(&normalised) {
                if let Some(positions) = self.by_hex.get(&normalised) {
                    for position in positions {
                        cited.insert((*position, line));
                    }
                }
                continue;
            }
            let literal = format!("0x{digits}");
            let known: Vec<String> = self
                .known_hex
                .iter()
                .take(6)
                .map(|item| format!("0x{item}"))
                .collect();
            report.violations.push(Violation {
                kind: ViolationKind::IdentifierMismatch,
                detail: format!("{literal} 不在契约里（已记录：{}）", known.join(", ")),
                entry_name: literal,
                span_hint: lex::span_hint(lines, line),
            });
        }
    }
}

fn signature(entry: &ContractEntry) -> (usize, Vec<String>) {
    let required = entry
        .params
        .iter()
        .filter(|param| param_required(param))
        .map(param_name)
        .collect();
    (entry.params.len(), required)
}

/// The design's single entry point: one script, one report.
///
/// The contract is read per call. A batch therefore costs one small query per
/// script — deliberate: the author step validates a handful of files, and one
/// entry point is worth more than an index cache nobody else needs.
pub fn validate_script(
    conn: &Connection,
    project_id: &str,
    script_text: &str,
) -> ApiResult<ValidationReport> {
    Ok(Index::load(conn, project_id)?.validate(script_text))
}

/// The repair prompt: every violation, with the entry it violates quoted back.
///
/// `entries` is the same contract the validator read ([`recipe::list_contract`]).
/// An entry that cannot be found is reported as the problem itself rather than
/// silently dropped.
pub fn render_repair(report: &ValidationReport, entries: &[ContractEntry]) -> String {
    if report.is_clean() {
        return String::new();
    }
    let mut out = String::from("生成的脚本与契约不一致，按下面引用的条目修正：\n\n");
    for violation in &report.violations {
        match entries
            .iter()
            .find(|entry| entry.name.eq_ignore_ascii_case(&violation.entry_name))
        {
            Some(entry) => {
                out.push_str(&format!(
                    "条目 [{}] {}（{}）：\n",
                    entry.kind.as_str(),
                    entry.name,
                    entry.span_label()
                ));
                for param in &entry.params {
                    out.push_str(&format!("  params: param {}\n", render_param(param)));
                }
                if !entry.returns.is_empty() {
                    out.push_str(&format!("  returns: {}\n", render_list(&entry.returns)));
                }
            }
            None => out.push_str(&format!(
                "条目：契约里没有 {}（这正是问题所在）\n",
                violation.entry_name
            )),
        }
        out.push_str(&format!(
            "你的脚本：{}    ← {}\n\n",
            violation.span_hint, violation.detail
        ));
    }
    out
}

/// `timeout_ms (int; 1~5000; required) — 应答超时`, the design's own rendering.
fn render_param(param: &Value) -> String {
    let text = |key: &str| {
        param
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let mut detail: Vec<String> = Vec::new();
    for key in ["type", "range"] {
        let value = text(key);
        if !value.is_empty() {
            detail.push(value);
        }
    }
    if param_required(param) {
        detail.push("required".to_string());
    }
    let mut out = param_name(param);
    if !detail.is_empty() {
        out.push_str(&format!(" ({})", detail.join("; ")));
    }
    let description = text("description");
    if !description.is_empty() {
        out.push_str(&format!(" — {description}"));
    }
    out
}

fn render_list(items: &[Value]) -> String {
    items
        .iter()
        .map(|item| item.as_str().unwrap_or_default().to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn param_name(param: &Value) -> String {
    param
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// Required means `required: true`, or no `default` plus a description that says
/// so. A parameter recorded without either is optional: the caller may rely on the
/// documented default.
fn param_required(param: &Value) -> bool {
    if param.get("required").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if param
        .get("default")
        .map(|value| !value.is_null())
        .unwrap_or(false)
    {
        return false;
    }
    let description = param
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_lowercase();
    description.contains("必填") || description.contains("required")
}

/// Whether the file asserts anything at all: a statement-level `assert`, a
/// `pytest.raises` block or an explicit `pytest.fail`. Read from the masked text,
/// so an `assert` inside a docstring or a comment does not count.
fn has_assertion(masked: &str) -> bool {
    if masked.contains("pytest.raises(") || masked.contains("pytest.fail(") {
        return true;
    }
    masked
        .lines()
        .any(|line| line.trim_start().starts_with("assert "))
}

/// Names a script may call without appearing in the contract: the language's own
/// exceptions and the test framework's helpers. Everything else CamelCase is
/// treated as a claim about an API.
const IGNORED_CALLABLES: [&str; 24] = [
    "AssertionError",
    "AttributeError",
    "BaseException",
    "Exception",
    "False",
    "FileNotFoundError",
    "ImportError",
    "IndexError",
    "KeyError",
    "KeyboardInterrupt",
    "MagicMock",
    "Mock",
    "None",
    "NotImplementedError",
    "OSError",
    "Path",
    "RuntimeError",
    "StopIteration",
    "SystemExit",
    "TimeoutError",
    "True",
    "TypeError",
    "ValueError",
    "ZeroDivisionError",
];

/// A call is only held against the contract when it is shaped like one.
///
/// Contract callables are API names from an interface document —
/// `ReadDataByIdentifier`, `GetVinPwd` — while the helpers a model writes for
/// itself, and the methods it calls on a client object it invented, are snake_case.
/// Requiring the leading capital is the cheapest way to leave those alone, and it
/// is why a lowercase contract callable is not checked at all.
fn looks_like_contract_callable(name: &str) -> bool {
    let mut characters = name.chars();
    let Some(first) = characters.next() else {
        return false;
    };
    if !first.is_ascii_uppercase() {
        return false;
    }
    if IGNORED_CALLABLES.contains(&name) {
        return false;
    }
    characters.any(|c| c.is_ascii_lowercase())
}
