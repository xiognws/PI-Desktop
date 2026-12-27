//! Which scripts cite which contract entries — the index the wiki view's
//! "citations" column needs and the engine did not have.
//!
//! `docs/dev/llm-wiki-autotest-knowledge.md` §2.1 rule 3 asks the wiki to show,
//! for one entry, the scripts that use it. That is a derived fact: the scripts are
//! already in `scripts`, the entries are already in `kb_contract_entries`, and the
//! only missing step is reading one into the other. So this module is a
//! projection, and it is rebuilt from the script's own bytes on every save — no
//! model, no network, and nothing a caller can assert that the text does not say.
//!
//! Two rules keep the index honest:
//!
//! * **One lexer.** [`super::script_validate_lex`] already knows which `name(` in
//!   a Python file is a call (not a `def`, not a name inside a docstring or a
//!   comment) and where a `0x..` literal sits. Using it here is not reuse for its
//!   own sake: a second scanner would drift, and then the validator would report a
//!   call the wiki does not list — the one disagreement that makes both useless.
//! * **Recorded, never inferred.** A row exists only where a name in the script
//!   equals a name in the contract (case-insensitively) or a `0x..` literal on a
//!   line that names a DID/service equals an entry's own identifier. Nothing is
//!   matched on a prefix, a fuzzy distance or a guess, so an empty column means
//!   "no script names this", which is a usable answer.
//!
//! Refreshing is delete-then-insert in one transaction (the shape unit 6 used for
//! contract entries): a script edited down to no citations must lose its rows, and
//! a failure halfway must not leave a script that cites nothing. `created_at` is
//! the refresh time, not the first time the row was seen — the row is a statement
//! about the current text.

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};

use super::recipe::{self, ContractEntry, ContractFilter};
use super::script_validate_lex as lex;

/// How a script named a contract entry. Not cosmetic: the two bases have
/// different strengths, and a reader who is told which one fired can check it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum MentionBasis {
    /// `ReadDataByIdentifier(0xF190)` — a call site.
    Call,
    /// `did = 0xF190` on a line that talks about a DID or a service.
    Identifier,
}

impl MentionBasis {
    /// Kept for the tests that pin which rule fired; the stored row does not
    /// record it, because `(entry, script, line)` already says everything the
    /// reader can check.
    #[cfg(test)]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Call => "call",
            Self::Identifier => "identifier",
        }
    }
}

/// One name a script's body mentions, and the line it mentions it on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    /// The text as it appears in the script; matched case-insensitively.
    pub text: String,
    /// 1-based line number, from the same byte counting the validator uses.
    pub line: i64,
    pub basis: MentionBasis,
}

/// How a Python file can name an entry at all, and how — the predicate that keeps
/// "the contract has 7 callables" from being reported as "7 usable callables".
///
/// The index only records a reference when a call site's name, a string argument of
/// a device call, or a `0x..` literal on an identifier line equals what the contract
/// documents (see [`mentions`]). Which of those a *name* can produce is decided
/// here, once, and the author step, the validator's denominator and the plan's
/// report all read it, so the three cannot disagree.
///
/// A name with interior whitespace — `示例 解锁驱动`, the shape a wrapped table
/// cell produces — is not citable by either form: it is not an identifier, and
/// quoting it as one string would claim the document wrote a name it never wrote.
/// [`uncitable_reason`] says so per entry instead of leaving a silent zero.
pub fn is_python_name(name: &str) -> bool {
    const KEYWORDS: [&str; 35] = [
        "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
        "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is",
        "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with",
        "yield", "True", "False", "None",
    ];
    // Python 3 identifiers, CJK included. `示例解锁驱动()` is a call, and reading
    // the class as ASCII is what made a Chinese contract uncitable in the first
    // place.
    let trimmed = name.trim();
    lex::is_identifier(trimmed) && !KEYWORDS.contains(&trimmed)
}

/// Whether a name can be written as *one* string literal: `SIG-A`, `对外供电`,
/// `其他通道/备用解锁驱动`. Excludes whitespace (a wrapped cell, not a name),
/// quotes, a backslash and control characters — each of which either cannot be
/// written as a plain literal or would not read back as the same name.
pub fn is_literal_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.chars().count() < 2 {
        return false;
    }
    trimmed.chars().all(|character| {
        !character.is_whitespace()
            && !character.is_control()
            && character != '"'
            && character != '\''
            && character != '\\'
    })
}

/// The two shapes a name can take in a script, in the order they are tried.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum CiteShape {
    /// `示例解锁驱动()` / `ReadDataByIdentifier(0xF190)` — the entry's name is
    /// the callee.
    Call,
    /// `dut.can_send("SIG-A")` / `client.call("其他通道/备用解锁驱动")` — the entry's
    /// name is the single string argument.
    Literal,
}

impl CiteShape {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Call => "call",
            Self::Literal => "literal",
        }
    }
}

/// Which shape a name can be referenced by, `None` when neither fits.
pub fn cite_shape(name: &str) -> Option<CiteShape> {
    if is_python_name(name) {
        Some(CiteShape::Call)
    } else if is_literal_name(name) {
        Some(CiteShape::Literal)
    } else {
        None
    }
}

/// Whether a `param` entry's name is a signal/parameter name a script can ask the
/// harness for — `signal_data`, `IA_HSD_IS`, `Cell1Vol`.
///
/// Stricter than [`cite_shape`], and deliberately so. `cite_shape` answers "can
/// this text appear in Python", which every Chinese name also satisfies: `充电电流`
/// is a legal Python identifier, so `cite_shape` says `Call` and a generator that
/// trusted it would draft `client.充电电流()` for a requirement clause that says
/// `充电电流≤（TBD)A` — an API the document never described, which is the one thing
/// this module exists to prevent (`Kind::Param` rows are the table's own prose, not
/// a driver interface).
///
/// The line drawn here is the document's own convention: an addressable parameter
/// is spelled as an ASCII identifier — `signal_buck_en`, `IA_HSD_IS`, and, for CAN
/// traffic, exactly the `SG_ Cell1Vol` spelling [`super::dbc`] already parses —
/// while a row the extractor filed as `param` because it was a table cell of
/// requirement text is written in Chinese and names no address. So a Chinese
/// `param` is *not* citable, and [`uncitable_reason`] says so per entry instead of
/// quietly counting it.
pub fn is_signal_identifier(name: &str) -> bool {
    let trimmed = name.trim();
    trimmed.chars().count() >= 2 && trimmed.is_ascii() && is_python_name(trimmed)
}

/// Which shape *this entry* can be referenced by, decided from its kind as well as
/// its spelling — the predicate the generator drafts from, the validator's
/// denominator counts with, and the audit measures against.
///
/// * `callable` — whatever [`cite_shape`] says (a callee, or one string argument).
/// * `param` — one string argument ([`CiteShape::Literal`]), and only when the name
///   is a signal identifier ([`is_signal_identifier`]). The literal is the honest
///   shape here: `client.read_signal("signal_data")` says "there is a signal by this
///   name", while `client.signal_data()` would claim a *method*, which the document
///   never describes. The index still accepts the callee spelling (the lexer reads
///   any name in call position), so a hand-written script that spells it as a call
///   is recorded too — the generator just does not invent that call.
/// * every other kind — nothing on its own. A DID or a service is referenced by its
///   `0x..` identifier, which [`is_citable`] reads separately.
pub fn entry_cite_shape(entry: &ContractEntry) -> Option<CiteShape> {
    match entry.kind {
        super::recipe::ContractKind::Callable => cite_shape(&entry.name),
        super::recipe::ContractKind::Param if is_signal_identifier(&entry.name) => {
            Some(CiteShape::Literal)
        }
        _ => None,
    }
}

/// Why an entry that exists cannot be referenced from a Python file — the words the
/// author step's report carries, one per entry, so a zero is attributable rather
/// than mysterious.
pub fn uncitable_reason(entry: &ContractEntry) -> &'static str {
    let name = entry.name.trim();
    if entry.kind == super::recipe::ContractKind::Param {
        // Ordered the same way as the callable branches below: the cheap, purely
        // textual disqualifiers first, then the one that is about kind and role.
        if name.chars().count() < 2 {
            return "名字不足 2 个字符，作为引用没有意义";
        }
        if name.chars().any(char::is_whitespace) {
            return "名字含空格（表格单元格换行拼出来的名字），不是可引用的名字";
        }
        if !name.is_ascii() {
            return "param 是需求描述行的标题，文档没有把它写成可寻址的信号名，引用它就是编造接口";
        }
        return "param 名不是 ASCII 标识符，写不成信号名";
    }
    if entry.kind != super::recipe::ContractKind::Callable {
        return "不是 callable 条目，文档里也没有 0x 标识";
    }
    if name.chars().count() < 2 {
        "名字不足 2 个字符，作为引用没有意义"
    } else if name.chars().any(char::is_whitespace) {
        "名字含空格（表格单元格换行拼出来的名字），不是可引用的名字"
    } else if name.chars().any(|character| {
        character.is_control() || character == '"' || character == '\'' || character == '\\'
    }) {
        "名字含引号/反斜杠/控制字符，写不成字符串字面量"
    } else {
        "名字不可作标识符，也不是不含空白的单个名字"
    }
}

/// `0xF190` from a documented `did` / `service` / name cell.
///
/// Not [`super::script_validate_lex`]: that scanner reads a Python source file and
/// has to skip strings and comments. Here the input is one identifier cell, and
/// the only question is "is the whole cell a hex literal", which a prefix test
/// answers without a second grammar.
pub fn identifier_literal(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let rest = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))?;
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("0x{}", rest.to_uppercase()))
}

/// The entry's `0x..` identifier, from any of the three cells that may carry one.
pub fn entry_identifier(entry: &ContractEntry) -> Option<String> {
    [&entry.did, &entry.service, &entry.name]
        .iter()
        .find_map(|cell| identifier_literal(cell))
}

/// Whether a script can reference this entry *itself*: a callable or param whose
/// name a Python file can write (as a callee or as one string argument), or any
/// entry that documents a `0x..` identifier.
///
/// The kind gate is not fussiness. The index records a name only where it is a call
/// site or a device call's string argument, so an entry can only be cited by writing
/// something the document describes. [`entry_cite_shape`] is the single answer to
/// "what may this entry be written as", and it is what keeps 46 requirement clauses
/// of a real requirement document from being drafted as 46 invented API calls — the
/// count would then be a fact about the generator's imagination rather than about the
/// book. Both sides use this one predicate: the generator decides what to cite with
/// it, and the validator's "the book had N citable entries" hint counts with it, so
/// the two cannot disagree.
///
/// An entry that fails this test is not necessarily unreachable: a `param` documented
/// under a callable or a message is cited *through* its parent
/// ([`param_parent`]), and that is counted separately, never here.
pub fn is_citable(entry: &ContractEntry) -> bool {
    entry_cite_shape(entry).is_some() || entry_identifier(entry).is_some()
}

/// How far after its owner a `param` may sit and still be that owner's row.
///
/// Sized from the documents this runs on: one table row plus its wrapped cells, or
/// one short paragraph — the distance between `signal_buck_en` and the pin table row
/// that introduces it. A whole section is several thousand characters, so this never
/// reaches across one.
pub const PARAM_PARENT_GAP: i64 = 240;

/// Whether a kind can *own* a param — i.e. whether a script can ask for it by name
/// and thereby reach the parameters documented under it.
fn is_addressable(kind: super::recipe::ContractKind) -> bool {
    matches!(
        kind,
        super::recipe::ContractKind::Callable
            | super::recipe::ContractKind::Message
            | super::recipe::ContractKind::Service
            | super::recipe::ContractKind::Did
    )
}

/// The entry a param is documented under, when the document says so positionally:
/// same source document, an addressable kind, ending before the param starts, and
/// close enough to be the same table (≤ [`PARAM_PARENT_GAP`]). Nearest wins.
///
/// This is a *weaker* claim than a name match and is stored as such
/// (`basis = 'borrowed'`): the document never wrote the param's name inside the
/// parent's own span, so a script that cites the parent has not necessarily touched
/// this param. That is exactly why the count is reported apart from direct citations
/// instead of being folded into them.
///
/// Only a `param` that is not citable on its own has a parent worth recording —
/// `signal_data` is cited by name, so borrowing it through a neighbouring callable
/// would be one fact counted twice. The caller applies that rule; this function
/// answers the positional question only.
pub fn param_parent<'a>(
    entries: &'a [ContractEntry],
    param: &ContractEntry,
) -> Option<&'a ContractEntry> {
    if param.kind != super::recipe::ContractKind::Param || param.source_doc_id.trim().is_empty() {
        return None;
    }
    entries
        .iter()
        .filter(|candidate| {
            candidate.id != param.id
                && is_addressable(candidate.kind)
                && candidate.source_doc_id == param.source_doc_id
                && candidate.char_end <= param.char_start
                && param.char_start - candidate.char_end <= PARAM_PARENT_GAP
        })
        .min_by_key(|candidate| param.char_start - candidate.char_end)
}

/// Every contract name a script's body mentions, in line order.
///
/// `def Name(` and names the script defines itself are skipped: a model's own
/// helper is not a citation, and `call_sites` already excludes the definition
/// site. Two name shapes are read — a callee, and a string argument of a device call
/// (`dut.can_send("SIG-A")`) — because a contract written in Chinese, or with a
/// hyphen in a name, names its entries the second way. A name that only appears in
/// a docstring, a comment or a `CASE_TITLE = "..."` constant stays out: the first two
/// are blanked before this scan, and the third is not a call argument. An identifier
/// is only taken from a line that names a DID or a service, which is the validator's
/// own rule and the reason `bytes([0x7F])` is silent.
pub fn mentions(source: &str) -> Vec<Mention> {
    if source.trim().is_empty() {
        return Vec::new();
    }
    let masked = lex::mask_code(source);
    let defined = lex::defined_names(&masked);
    let mut out: Vec<Mention> = Vec::new();

    for call in lex::call_sites(&masked) {
        if defined.contains(&call.name) {
            continue;
        }
        out.push(Mention {
            text: call.name,
            line: lex::line_of(&masked, call.offset) as i64,
            basis: MentionBasis::Call,
        });
    }

    for literal in lex::named_string_arguments(&masked, source) {
        out.push(Mention {
            text: literal.text,
            line: lex::line_of(&masked, literal.offset) as i64,
            basis: MentionBasis::Call,
        });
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
        let line = lex::line_of(&masked, start);
        if !lex::line_mentions_identifier(&masked, line) {
            continue;
        }
        out.push(Mention {
            text: format!("0x{digits}"),
            line: line as i64,
            basis: MentionBasis::Identifier,
        });
    }

    out.sort_by(|left, right| (left.line, &left.text).cmp(&(right.line, &right.text)));
    out.dedup_by(|left, right| left.line == right.line && left.text == right.text);
    out
}

/// How a citation row came to exist. Kept apart from [`MentionBasis`] because it
/// answers a different question: `MentionBasis` says how a *mention* was spelled,
/// this says whether the *entry* was named at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum CiteBasis {
    /// The script names the entry.
    Direct,
    /// The script names the entry's owner and the entry is documented under it
    /// ([`param_parent`]). Weaker evidence, stored as such, and never summed with
    /// [`CiteBasis::Direct`].
    Borrowed,
}

impl CiteBasis {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Direct => super::recipe::CITATION_BASIS_DIRECT,
            Self::Borrowed => super::recipe::CITATION_BASIS_BORROWED,
        }
    }

    fn parse(text: &str) -> Self {
        if text == super::recipe::CITATION_BASIS_BORROWED {
            Self::Borrowed
        } else {
            Self::Direct
        }
    }
}

/// One row the index will write: which entry, which line, and how it was reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cite {
    pub entry_id: i64,
    pub line: i64,
    pub basis: CiteBasis,
}

/// The contract as a matcher: name → entry ids, identifier → entry ids, and the
/// params a parent brings with it.
struct CitationIndex {
    /// Lowercased name → ids. More than one when a project documented the same
    /// name twice; both are cited, because both are what the reader can open.
    by_name: BTreeMap<String, Vec<i64>>,
    /// Normalised hex digits (`0x0F190` and `0xf190` are one identifier) → ids.
    by_hex: BTreeMap<String, Vec<i64>>,
    /// Parent entry id → the param ids documented under it and citable by nothing
    /// else. A param that *is* citable directly is left out on purpose: citing it by
    /// name and again through its parent would be one fact counted twice.
    borrowers: BTreeMap<i64, Vec<i64>>,
}

impl CitationIndex {
    fn load(conn: &Connection, project_id: &str) -> ApiResult<Self> {
        let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
        let mut by_name: BTreeMap<String, Vec<i64>> = BTreeMap::new();
        let mut by_hex: BTreeMap<String, Vec<i64>> = BTreeMap::new();
        for entry in &entries {
            by_name
                .entry(entry.name.trim().to_lowercase())
                .or_default()
                .push(entry.id);
            for text in [&entry.name, &entry.did, &entry.service] {
                if let Some(digits) = lex::hex_digits(text) {
                    by_hex
                        .entry(lex::normalise_hex(digits))
                        .or_default()
                        .push(entry.id);
                }
            }
        }
        let mut borrowers: BTreeMap<i64, Vec<i64>> = BTreeMap::new();
        for entry in &entries {
            if is_citable(entry) {
                continue;
            }
            if let Some(parent) = param_parent(&entries, entry) {
                borrowers.entry(parent.id).or_default().push(entry.id);
            }
        }
        Ok(Self {
            by_name,
            by_hex,
            borrowers,
        })
    }

    /// The rows this text produces. A set, because one line can name an entry twice
    /// (`ReadDataByIdentifier(0xF190)`) and that is one citation.
    ///
    /// Borrowed rows are expanded from the direct ones: when the text names a parent
    /// on line N, every param documented under that parent is recorded on line N as
    /// `borrowed`. Nothing else can produce a borrowed row, so an entry with no
    /// directly cited owner keeps an empty column and says so.
    fn cite(&self, mentions: &[Mention]) -> Vec<Cite> {
        let mut hits: BTreeSet<Cite> = BTreeSet::new();
        for mention in mentions {
            let ids: Vec<i64> = match mention.basis {
                MentionBasis::Call => self
                    .by_name
                    .get(&mention.text.trim().to_lowercase())
                    .cloned()
                    .unwrap_or_default(),
                MentionBasis::Identifier => lex::hex_digits(&mention.text)
                    .and_then(|digits| self.by_hex.get(&lex::normalise_hex(digits)).cloned())
                    .unwrap_or_default(),
            };
            for id in ids {
                hits.insert(Cite {
                    entry_id: id,
                    line: mention.line,
                    basis: CiteBasis::Direct,
                });
            }
        }
        let direct: Vec<Cite> = hits.iter().copied().collect();
        for cite in direct {
            for borrower in self.borrowers.get(&cite.entry_id).into_iter().flatten() {
                hits.insert(Cite {
                    entry_id: *borrower,
                    line: cite.line,
                    basis: CiteBasis::Borrowed,
                });
            }
        }
        hits.into_iter().collect()
    }
}

/// One script that cites an entry, in the words the wiki view prints.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitedScript {
    pub script_id: String,
    pub title: String,
    pub line: i64,
    /// `direct` or `borrowed` — whether this script names the entry or reaches it
    /// through its owner. The page prints the difference because a reader cannot
    /// check the second by searching the script for the name.
    pub basis: CiteBasis,
    /// When a run of this script last passed; empty when none has.
    pub verified_at: String,
}

/// One entry's citation count, for the whole-book answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryCitations {
    pub entry_id: i64,
    pub name: String,
    pub kind: String,
    pub span: String,
    /// Distinct scripts that name it.
    pub scripts: usize,
    /// Citation rows — a script that names it on three lines counts three times.
    pub citations: usize,
    /// Distinct scripts that reach it only through its owner.
    pub borrowed_scripts: usize,
    /// Borrowed rows, kept apart from [`Self::citations`].
    pub borrowed_citations: usize,
}

/// The whole book's citation state, with the numbers an audit asks for.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CitationPanorama {
    pub entries: Vec<EntryCitations>,
    /// Entries with at least one row of either basis — the "does the column show
    /// anything" count, and the one that keeps `cited + uncited == entries`.
    pub cited: usize,
    /// Of those, the entries a script names itself. The honest denominator for
    /// "the book is used": a borrowed row is evidence about the parent, not about
    /// this entry.
    pub direct_cited: usize,
    /// Entries with no direct row but at least one borrowed one.
    pub borrowed_only: usize,
    pub uncited: usize,
    pub citation_rows: usize,
    pub direct_rows: usize,
    pub borrowed_rows: usize,
    pub citing_scripts: usize,
    /// Mean distinct scripts per *cited* entry. `None` when nothing is cited:
    /// an average over an empty set is not zero, it is unanswerable.
    pub average_scripts_per_cited_entry: Option<f64>,
}

impl CitationPanorama {
    /// Mean scripts per entry, cited or not — the other honest reading of the
    /// same numbers, and the one that answers "is the column mostly empty".
    pub fn average_scripts_per_entry(&self) -> f64 {
        let total = self.cited + self.uncited;
        if total == 0 {
            return 0.0;
        }
        self.citation_rows as f64 / total as f64
    }
}

/// What one project-wide refresh did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefreshReport {
    pub scripts: usize,
    pub citations: usize,
}

/// Replace one script's citations with what its current text says.
///
/// Delete-then-insert inside one transaction, so a script edited down to nothing
/// loses its stale rows and a failure halfway leaves the previous answer intact.
/// `source` is the script's text — the caller already has it (it just wrote the
/// file), and re-reading the file here would index a different byte sequence than
/// the one that was saved.
pub fn refresh_script(
    conn: &Connection,
    project_id: &str,
    script_id: &str,
    source: &str,
) -> ApiResult<usize> {
    // Same host-first policy as the batch path: the wiki's citation column is a
    // derived index owned by the host now. `source` is the exact saved bytes.
    if crate::workflow::host_bridge::available() {
        match crate::workflow::host_bridge::project_data(
            "knowledge.recipe.refreshCitations",
            project_id,
            json!({ "scripts": [{ "scriptId": script_id, "source": source }] }),
        ) {
            Ok(data) => {
                if let Some(written) = data.get("written").and_then(Value::as_u64) {
                    return Ok(written as usize);
                }
                tracing::warn!(
                    project_id = %project_id,
                    "host citation refresh returned no count; refreshing locally"
                );
            }
            Err(error) => tracing::warn!(
                project_id = %project_id,
                detail = %error.detail,
                "host citation refresh unavailable; refreshing the project database locally"
            ),
        }
    }
    recipe::ensure(conn)?;
    if script_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "citation index requires a script id".to_string(),
        ));
    }
    let index = CitationIndex::load(conn, project_id)?;
    let cites = index.cite(&mentions(source));
    let transaction = conn.unchecked_transaction()?;
    let written = rewrite(&transaction, project_id, script_id, &cites)?;
    transaction.commit()?;
    Ok(written)
}

/// Delete this script's rows and insert `cites`. Assumes the caller holds the
/// transaction; `refresh_script` and [`refresh_project`] are the two callers and
/// both own one, so a batch costs one commit instead of one per script.
fn rewrite(
    conn: &Connection,
    project_id: &str,
    script_id: &str,
    cites: &[Cite],
) -> ApiResult<usize> {
    conn.execute(
        "DELETE FROM kb_entry_citations WHERE project_id = ?1 AND script_id = ?2",
        rusqlite::params![project_id, script_id.trim()],
    )?;
    let created_at = super::store::now();
    let mut written = 0usize;
    for cite in cites {
        // A duplicate `(entry, script, line)` is the same fact recorded twice; the
        // unique index would reject it, and OR IGNORE makes a repeated refresh a
        // no-op instead of an error.
        written += conn.execute(
            "INSERT OR IGNORE INTO kb_entry_citations \
             (project_id, entry_id, script_id, line_no, basis, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                project_id,
                cite.entry_id,
                script_id.trim(),
                cite.line,
                cite.basis.as_str(),
                created_at
            ],
        )?;
    }
    Ok(written)
}

/// Re-index a batch of scripts in one transaction — the save paths that write
/// several files at once (the author step writes one per case).
///
/// One transaction and one contract read for the whole batch, because a commit on
/// this host costs ~200 ms (see `recipe_ingest::rebuild_documents`): twenty scripts
/// refreshed one at a time would add four seconds of fsync to a step that exists to
/// be quick. The rows written are identical either way.
pub fn refresh_scripts(
    conn: &Connection,
    project_id: &str,
    scripts: &[(String, String)],
) -> ApiResult<usize> {
    // Prefer the host's single writer for the citation index. `source` is the
    // script text just written, passed through unchanged — the host must not
    // re-read it from disk. Fall back to the local transaction on any failure.
    if crate::workflow::host_bridge::available() {
        let payload: Vec<Value> = scripts
            .iter()
            .map(|(id, source)| json!({ "scriptId": id, "source": source }))
            .collect();
        match crate::workflow::host_bridge::project_data(
            "knowledge.recipe.refreshCitations",
            project_id,
            json!({ "scripts": payload }),
        ) {
            Ok(data) => {
                if let Some(written) = data.get("written").and_then(Value::as_u64) {
                    return Ok(written as usize);
                }
                tracing::warn!(
                    project_id = %project_id,
                    "host citation refresh returned no count; refreshing locally"
                );
            }
            Err(error) => tracing::warn!(
                project_id = %project_id,
                detail = %error.detail,
                "host citation refresh unavailable; refreshing the project database locally"
            ),
        }
    }
    recipe::ensure(conn)?;
    if scripts.is_empty() {
        return Ok(0);
    }
    let index = CitationIndex::load(conn, project_id)?;
    let transaction = conn.unchecked_transaction()?;
    let mut written = 0usize;
    for (script_id, source) in scripts {
        if script_id.trim().is_empty() {
            continue;
        }
        written += rewrite(
            &transaction,
            project_id,
            script_id,
            &index.cite(&mentions(source)),
        )?;
    }
    transaction.commit()?;
    Ok(written)
}

/// Re-index every script of a project — the rebuild path, and what the citation
/// route's own summary is measured against.
///
/// The text is the file on disk, falling back to the `content` column: the file is
/// what the executor runs (`scripts.filepath` is the authority for a real run), and
/// a row written before `filepath` was filled in still has its bytes in `content`.
pub fn refresh_project(conn: &Connection, project_id: &str) -> ApiResult<RefreshReport> {
    recipe::ensure(conn)?;
    let scripts = script_texts(conn)?;
    let citations = refresh_scripts(conn, project_id, &scripts)?;
    Ok(RefreshReport {
        scripts: scripts.len(),
        citations,
    })
}

/// `(script_id, text)` for every script of the project database.
fn script_texts(conn: &Connection) -> ApiResult<Vec<(String, String)>> {
    let mut statement =
        conn.prepare("SELECT id, COALESCE(content, ''), COALESCE(filepath, '') FROM scripts")?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut out = Vec::new();
    for row in rows {
        let (script_id, content, filepath) = row?;
        let text = if filepath.trim().is_empty() {
            content
        } else {
            let on_disk = crate::script_state::read_script_text(&filepath);
            if on_disk.trim().is_empty() {
                content
            } else {
                on_disk
            }
        };
        out.push((script_id, text));
    }
    Ok(out)
}

/// Drop one script's citations. Called by the delete path, in the same
/// transaction as the row delete: a citation to a script that no longer exists is
/// a claim nothing can be checked against.
///
/// Keyed on `script_id` alone because the cascade runs from
/// `db::dedupe_script_names`, which holds a project database and no project id —
/// and a script id is unique across projects by construction (`script_<uuid8>`).
pub fn delete_script_citations(conn: &Connection, script_id: &str) -> ApiResult<usize> {
    if script_id.trim().is_empty() {
        return Ok(0);
    }
    if !recipe::table_exists(conn, "kb_entry_citations")? {
        return Ok(0);
    }
    let removed = conn.execute(
        "DELETE FROM kb_entry_citations WHERE script_id = ?1",
        rusqlite::params![script_id.trim()],
    )?;
    Ok(removed)
}

/// Drop citations whose script or entry is gone.
///
/// Both halves matter and neither is theoretical: a script row is deleted by the
/// duplicate sweep and by a project restore that kept the citations, and an entry
/// disappears when its document is deleted or when a rebuild re-derives ids. The
/// count returned is what was removed — a rebuild can then report "rewritten" and
/// "dropped because its subject no longer exists" separately, as it already does
/// for orphan contract entries.
pub fn prune_orphan_citations(conn: &Connection, project_id: &str) -> ApiResult<usize> {
    recipe::ensure(conn)?;
    let removed = conn.execute(
        "DELETE FROM kb_entry_citations \
         WHERE project_id = ?1 AND ( \
             NOT EXISTS (SELECT 1 FROM scripts WHERE scripts.id = kb_entry_citations.script_id) \
             OR NOT EXISTS (SELECT 1 FROM kb_contract_entries \
                            WHERE kb_contract_entries.id = kb_entry_citations.entry_id))",
        rusqlite::params![project_id],
    )?;
    Ok(removed)
}

/// `verified_at` for a script: the newest time one of its runs passed, or empty.
///
/// The same evidence the exemplar harvester uses (`execution_cases.result =
/// '通过'`), read as a correlated subquery so the citation list stays one
/// statement. A script no run has passed reports nothing rather than a date the
/// page would present as verification.
const VERIFIED_AT: &str = "COALESCE((\
    SELECT MAX(COALESCE(run.finished_at, run.started_at, '')) \
    FROM execution_cases AS passed \
    JOIN executions AS run ON run.id = passed.execution_id \
    WHERE passed.result = '通过' \
      AND (passed.case_id = script.case_id OR passed.case_id = script.id)\
 ), '')";

/// Which scripts reach one entry, in `(script, line)` order.
///
/// A left join, not an inner one: a citation whose script row is missing still
/// reports a line (with an empty title), because silently dropping it would make
/// the count disagree with the table. `basis` travels with the row so the page can
/// print "named here" apart from "reached through its owner" — the second cannot be
/// confirmed by searching the script for the entry's name.
pub fn scripts_for_entry(
    conn: &Connection,
    project_id: &str,
    entry_id: i64,
) -> ApiResult<Vec<CitedScript>> {
    recipe::ensure(conn)?;
    let sql = format!(
        "SELECT citation.script_id, COALESCE(script.name, ''), citation.line_no, \
         citation.basis, {VERIFIED_AT} \
         FROM kb_entry_citations AS citation \
         LEFT JOIN scripts AS script ON script.id = citation.script_id \
         WHERE citation.project_id = ?1 AND citation.entry_id = ?2 \
         ORDER BY citation.script_id ASC, citation.line_no ASC"
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(rusqlite::params![project_id, entry_id], |row| {
        Ok(CitedScript {
            script_id: row.get(0)?,
            title: row.get(1)?,
            line: row.get(2)?,
            basis: CiteBasis::parse(&row.get::<_, String>(3)?),
            verified_at: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Every entry of the project with how many scripts cite it, plus the totals.
///
/// Uncited entries are listed with `scripts = 0` rather than omitted: "this entry
/// is documented and no script uses it" is the finding an audit is looking for, and
/// a list that only held the cited ones could not show it.
///
/// Direct and borrowed rows are counted in separate buckets all the way through. The
/// one place they are added together is `cited`, which answers "does this entry's
/// column show anything" and must keep `cited + uncited == entries` true; every
/// claim about the book being *used* reads `direct_cited`.
pub fn panorama(conn: &Connection, project_id: &str) -> ApiResult<CitationPanorama> {
    recipe::ensure(conn)?;
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    // entry id → per-script rows, split by basis.
    let mut counts: BTreeMap<i64, BTreeMap<String, (usize, usize)>> = BTreeMap::new();
    let mut scripts: BTreeSet<String> = BTreeSet::new();
    {
        let mut statement = conn.prepare(
            "SELECT entry_id, script_id, basis, COUNT(*) FROM kb_entry_citations \
             WHERE project_id = ?1 GROUP BY entry_id, script_id, basis",
        )?;
        let rows = statement.query_map(rusqlite::params![project_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)? as usize,
            ))
        })?;
        for row in rows {
            let (entry_id, script_id, basis, lines) = row?;
            let slot = counts
                .entry(entry_id)
                .or_default()
                .entry(script_id.clone())
                .or_insert((0, 0));
            if CiteBasis::parse(&basis) == CiteBasis::Borrowed {
                slot.1 += lines;
            } else {
                slot.0 += lines;
            }
            scripts.insert(script_id);
        }
    }

    let mut report = CitationPanorama {
        citing_scripts: scripts.len(),
        ..CitationPanorama::default()
    };
    for entry in entries {
        let (direct, borrowed, direct_scripts, borrowed_scripts) = counts
            .get(&entry.id)
            .map(|per_script| {
                per_script.values().fold(
                    (0usize, 0usize, 0usize, 0usize),
                    |(direct, borrowed, source, carried), (direct_lines, borrowed_lines)| {
                        (
                            direct + direct_lines,
                            borrowed + borrowed_lines,
                            source + usize::from(*direct_lines > 0),
                            carried + usize::from(*borrowed_lines > 0),
                        )
                    },
                )
            })
            .unwrap_or((0, 0, 0, 0));
        if direct_scripts > 0 {
            report.cited += 1;
            report.direct_cited += 1;
        } else if borrowed_scripts > 0 {
            report.cited += 1;
            report.borrowed_only += 1;
        } else {
            report.uncited += 1;
        }
        report.citation_rows += direct + borrowed;
        report.direct_rows += direct;
        report.borrowed_rows += borrowed;
        report.entries.push(EntryCitations {
            entry_id: entry.id,
            name: entry.name.clone(),
            kind: entry.kind.as_str().to_string(),
            span: entry.span_label(),
            scripts: direct_scripts,
            citations: direct,
            borrowed_scripts,
            borrowed_citations: borrowed,
        });
    }
    report.average_scripts_per_cited_entry = if report.direct_cited == 0 {
        None
    } else {
        let citing = report.direct_cited;
        let total: usize = report.entries.iter().map(|entry| entry.scripts).sum();
        Some(total as f64 / citing as f64)
    };
    Ok(report)
}

/// What the rebuild route reports about citations. Kept here so the route stays a
/// renderer and the numbers are produced next to the code that made them.
pub fn rebuild(conn: &Connection, project_id: &str) -> ApiResult<(RefreshReport, usize)> {
    let report = refresh_project(conn, project_id)?;
    let pruned = prune_orphan_citations(conn, project_id)?;
    Ok((report, pruned))
}
