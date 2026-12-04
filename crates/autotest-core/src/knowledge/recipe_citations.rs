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
/// A name with interior whitespace — `主驾门 解锁驱动`, the shape a wrapped table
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
    // Python 3 identifiers, CJK included. `主驾门解锁驱动()` is a call, and reading
    // the class as ASCII is what made a Chinese contract uncitable in the first
    // place.
    let trimmed = name.trim();
    lex::is_identifier(trimmed) && !KEYWORDS.contains(&trimmed)
}

/// Whether a name can be written as *one* string literal: `CAN-H`, `对外供电`,
/// `其他三门/副驾解锁驱动`. Excludes whitespace (a wrapped cell, not a name),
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
    /// `主驾门解锁驱动()` / `ReadDataByIdentifier(0xF190)` — the entry's name is
    /// the callee.
    Call,
    /// `dut.can_send("CAN-H")` / `client.call("其他三门/副驾解锁驱动")` — the entry's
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

/// Why an entry that exists cannot be referenced from a Python file — the words the
/// author step's report carries, one per entry, so a zero is attributable rather
/// than mysterious.
pub fn uncitable_reason(entry: &ContractEntry) -> &'static str {
    if entry.kind != super::recipe::ContractKind::Callable {
        return "不是 callable 条目，文档里也没有 0x 标识";
    }
    let name = entry.name.trim();
    if name.chars().count() < 2 {
        "名字不足 2 个字符，作为引用没有意义"
    } else if name.chars().any(char::is_whitespace) {
        "名字含空格（表格单元格换行拼出来的名字），不是可引用的名字"
    } else if name
        .chars()
        .any(|character| character.is_control() || character == '"' || character == '\'' || character == '\\')
    {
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

/// Whether a script can reference this entry: a **callable** whose name a Python
/// file can write (as a callee or as one string argument), or any entry that
/// documents a `0x..` identifier.
///
/// The `callable` half is not fussiness. The index records a name only where it is
/// a call site or a device call's string argument, so a signal (`ChargeCurrentLimit`)
/// or a paragraph can only be cited by writing a call the document never described
/// — which would make the count a fact about the generator's imagination. Both sides
/// use this one predicate: the generator decides what to cite with it, and the
/// validator's "the book had N citable entries" hint counts with it, so the two
/// cannot disagree.
pub fn is_citable(entry: &ContractEntry) -> bool {
    (entry.kind == super::recipe::ContractKind::Callable && cite_shape(&entry.name).is_some())
        || entry_identifier(entry).is_some()
}

/// Every contract name a script's body mentions, in line order.
///
/// `def Name(` and names the script defines itself are skipped: a model's own
/// helper is not a citation, and `call_sites` already excludes the definition
/// site. Two name shapes are read — a callee, and a string argument of a device call
/// (`dut.can_send("CAN-H")`) — because a contract written in Chinese, or with a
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

/// The contract as a matcher: name → entry ids, identifier → entry ids.
struct CitationIndex {
    /// Lowercased name → ids. More than one when a project documented the same
    /// name twice; both are cited, because both are what the reader can open.
    by_name: BTreeMap<String, Vec<i64>>,
    /// Normalised hex digits (`0x0F190` and `0xf190` are one identifier) → ids.
    by_hex: BTreeMap<String, Vec<i64>>,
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
        Ok(Self { by_name, by_hex })
    }

    /// `(entry_id, line)` pairs. A set, because one line can name an entry twice
    /// (`ReadDataByIdentifier(0xF190)`) and that is one citation.
    fn cite(&self, mentions: &[Mention]) -> Vec<(i64, i64)> {
        let mut hits: BTreeSet<(i64, i64)> = BTreeSet::new();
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
                hits.insert((id, mention.line));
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
}

/// The whole book's citation state, with the numbers an audit asks for.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CitationPanorama {
    pub entries: Vec<EntryCitations>,
    pub cited: usize,
    pub uncited: usize,
    pub citation_rows: usize,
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
    cites: &[(i64, i64)],
) -> ApiResult<usize> {
    conn.execute(
        "DELETE FROM kb_entry_citations WHERE project_id = ?1 AND script_id = ?2",
        rusqlite::params![project_id, script_id.trim()],
    )?;
    let created_at = super::store::now();
    let mut written = 0usize;
    for (entry_id, line) in cites {
        // A duplicate `(entry, script, line)` is the same fact recorded twice; the
        // unique index would reject it, and OR IGNORE makes a repeated refresh a
        // no-op instead of an error.
        written += conn.execute(
            "INSERT OR IGNORE INTO kb_entry_citations \
             (project_id, entry_id, script_id, line_no, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![project_id, entry_id, script_id.trim(), line, created_at],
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

/// Which scripts cite one entry, in `(script, line)` order.
///
/// A left join, not an inner one: a citation whose script row is missing still
/// reports a line (with an empty title), because silently dropping it would make
/// the count disagree with the table.
pub fn scripts_for_entry(
    conn: &Connection,
    project_id: &str,
    entry_id: i64,
) -> ApiResult<Vec<CitedScript>> {
    recipe::ensure(conn)?;
    let sql = format!(
        "SELECT citation.script_id, COALESCE(script.name, ''), citation.line_no, {VERIFIED_AT} \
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
            verified_at: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Every entry of the project with how many scripts cite it, plus the totals.
///
/// Uncited entries are listed with `scripts = 0` rather than omitted: "this entry
/// is documented and no script uses it" is the finding an audit is looking for, and
/// a list that only held the cited ones could not show it.
pub fn panorama(conn: &Connection, project_id: &str) -> ApiResult<CitationPanorama> {
    recipe::ensure(conn)?;
    let entries = recipe::list_contract(conn, project_id, &ContractFilter::default())?;
    let mut counts: BTreeMap<i64, (usize, usize)> = BTreeMap::new();
    let mut scripts: BTreeSet<String> = BTreeSet::new();
    {
        let mut statement = conn.prepare(
            "SELECT entry_id, script_id, COUNT(*) FROM kb_entry_citations \
             WHERE project_id = ?1 GROUP BY entry_id, script_id",
        )?;
        let rows = statement.query_map(rusqlite::params![project_id], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? as usize,
            ))
        })?;
        for row in rows {
            let (entry_id, script_id, lines) = row?;
            let slot = counts.entry(entry_id).or_insert((0, 0));
            slot.0 += 1;
            slot.1 += lines;
            scripts.insert(script_id);
        }
    }

    let mut report = CitationPanorama {
        citing_scripts: scripts.len(),
        ..CitationPanorama::default()
    };
    for entry in entries {
        let (citing, rows) = counts.get(&entry.id).copied().unwrap_or((0, 0));
        if citing > 0 {
            report.cited += 1;
        } else {
            report.uncited += 1;
        }
        report.citation_rows += rows;
        report.entries.push(EntryCitations {
            entry_id: entry.id,
            name: entry.name.clone(),
            kind: entry.kind.as_str().to_string(),
            span: entry.span_label(),
            scripts: citing,
            citations: rows,
        });
    }
    report.average_scripts_per_cited_entry = if report.cited == 0 {
        None
    } else {
        let citing = report.cited;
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
