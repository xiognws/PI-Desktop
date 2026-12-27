//! The recipe book's tables and the only way to read them back.
//!
//! Ported from the PiPiAgent autotest service, whose design notes lived in that
//! repository under docs/dev and are not part of this one. The design splits the knowledge
//! the author step needs into three layers:
//!
//! * `kb_contract_entries` — signatures and identifiers, extracted
//!   deterministically, **every row carrying a document span**;
//! * `kb_exemplars` — whole scripts copied from runs that passed;
//! * `kb_rules` — short, human-written pages.
//!
//! A fourth table sits beside them, owned by [`super::recipe_citations`]:
//! `kb_entry_citations` records which script mentions which entry and on what
//! line. It is *derived*, not authored — a projection of the scripts already in
//! the database — so it lives here only for the schema and the migration, and its
//! read/write API belongs to the index module.
//!
//! There is no model in this module and none in the extractor behind it: the
//! value of a contract entry is that it is a quotation, and a quotation loses its
//! point the moment something rewrites it.
//!
//! The span is a hard invariant. `source_doc_id` may not be empty and
//! `char_end > char_start`, enforced by [`require_span`] and again by `CHECK`
//! constraints, because an entry that cannot be traced back to a document cannot
//! be quoted to the model and cannot be audited when a generated script is wrong.
//!
//! Unit 3 of the design (§5) is the first caller of this API — the author step.
//! Until it lands, the only callers are the tests, so `dead_code` is switched off
//! for the module rather than deleting an interface that is already specified.
#![allow(dead_code)]

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::knowledge::error::{ApiError, ApiResult};

use super::recipe_extract::{ContractDraft, ParamDraft};

/// Contract entries. The `CHECK`s are the invariant, not a comment: an entry
/// without a span is a fact with no source, which §2.1 rule 1 calls a bug.
pub const CONTRACT_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS kb_contract_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    service TEXT NOT NULL DEFAULT '',
    did TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL DEFAULT '[]',
    returns_json TEXT NOT NULL DEFAULT '[]',
    errors_json TEXT NOT NULL DEFAULT '[]',
    source_doc_id TEXT NOT NULL,
    char_start INTEGER NOT NULL,
    char_end INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    updated_at TEXT NOT NULL DEFAULT '',
    CHECK (kind IN ('callable', 'did', 'service', 'message', 'param', 'model')),
    CHECK (source_doc_id <> ''),
    CHECK (char_start >= 0),
    CHECK (char_end > char_start),
    CHECK (name <> '')
);
";

/// Re-importing a document must not duplicate its entries: the same `(kind,
/// name)` at the same span is the same fact. `rebuild_document` deletes the
/// document's rows first as well, so this index is the second line of defence.
const CONTRACT_INDEXES: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_contract_entry
    ON kb_contract_entries (project_id, kind, name, source_doc_id, char_start);
CREATE INDEX IF NOT EXISTS idx_kb_contract_project
    ON kb_contract_entries (project_id, kind, name);
CREATE INDEX IF NOT EXISTS idx_kb_contract_doc
    ON kb_contract_entries (project_id, source_doc_id);
CREATE INDEX IF NOT EXISTS idx_kb_contract_lookup
    ON kb_contract_entries (project_id, did, service);
";

/// Exemplars. `verified_at` is the time a real run passed; a row without it is
/// never handed to the author step ([`list_exemplars`] filters it out).
pub const EXEMPLAR_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS kb_exemplars (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    task_tag TEXT NOT NULL,
    title TEXT NOT NULL,
    script TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'harvested',
    verified_at TEXT,
    script_id TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    CHECK (source IN ('harvested', 'curated')),
    CHECK (title <> '')
);
";

const EXEMPLAR_INDEXES: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_exemplars_title
    ON kb_exemplars (project_id, title);
CREATE INDEX IF NOT EXISTS idx_kb_exemplars_tag
    ON kb_exemplars (project_id, task_tag, verified_at);
";

/// Rules pages. One row per section, because the author step receives the whole
/// page, not a retrieved fragment of it.
pub const RULES_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS kb_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    section TEXT NOT NULL,
    body_md TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT '',
    CHECK (section <> '')
);
";

const RULES_INDEXES: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_rules_section
    ON kb_rules (project_id, section);
";

/// Which script mentions which contract entry, and where.
///
/// Derived from the script's own bytes ([`super::recipe_citations`]), never
/// written by hand: the row is a claim that line `line_no` of `script_id` names
/// this entry, and the only thing that can prove it is the text of that script.
/// `entry_id` is not a foreign key with `ON DELETE CASCADE` — SQLite enforces one
/// only when `PRAGMA foreign_keys` is on, which this crate does not rely on
/// anywhere, so the cascades are the explicit deletes in the index module.
/// `basis` records how the row came to exist, because the two ways a script can
/// reach an entry are not equally strong evidence:
///
/// * `direct` — the script itself names the entry (a callee, or a documented name
///   as a device call's string argument).
/// * `borrowed` — the script names the entry's *owner* (the callable or message
///   whose row it is documented under) and the index records the entry as reached
///   through it. Nothing in the text names this entry, so it must never be summed
///   with `direct`; the wiki shows the parent and the count is reported apart.
pub const CITATION_BASIS_DIRECT: &str = "direct";
pub const CITATION_BASIS_BORROWED: &str = "borrowed";

pub const CITATION_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS kb_entry_citations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    entry_id INTEGER NOT NULL,
    script_id TEXT NOT NULL,
    line_no INTEGER NOT NULL,
    basis TEXT NOT NULL DEFAULT 'direct',
    created_at TEXT NOT NULL DEFAULT '',
    CHECK (entry_id > 0),
    CHECK (line_no >= 1),
    CHECK (script_id <> ''),
    CHECK (basis IN ('direct', 'borrowed'))
);
";

/// Columns added to `kb_entry_citations` after the table shipped.
///
/// `ALTER TABLE ADD COLUMN` is the only migration SQLite offers here, and
/// `CREATE TABLE IF NOT EXISTS` does nothing to a table that already exists — so a
/// project database written before `basis` existed has to be widened explicitly.
/// The default is `direct` because that is what every pre-existing row was: the
/// borrow rule did not exist when they were written.
const CITATION_POST_COLUMNS: [(&str, &str); 1] = [("basis", "TEXT NOT NULL DEFAULT 'direct'")];

/// The uniqueness constraint is the idempotence guarantee: refreshing a script
/// deletes its rows first, and this index is the second line of defence, exactly
/// as `idx_kb_contract_entry` is for a re-imported document.
const CITATION_INDEXES: &str = "
CREATE UNIQUE INDEX IF NOT EXISTS idx_kb_citation_row
    ON kb_entry_citations (project_id, entry_id, script_id, line_no);
CREATE INDEX IF NOT EXISTS idx_kb_citation_entry
    ON kb_entry_citations (project_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_kb_citation_script
    ON kb_entry_citations (project_id, script_id);
";

/// What a contract row describes.
///
/// `model` is not in the design doc's list, which omits it while also asking for
/// part numbers (`DH1798`) to be extracted; a part number is not a callable, a
/// DID, a service, a message or a parameter, so it gets its own kind rather than
/// being filed under a wrong one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ContractKind {
    Callable,
    Did,
    Service,
    Message,
    Param,
    Model,
}

impl ContractKind {
    pub const ALL: [ContractKind; 6] = [
        Self::Callable,
        Self::Did,
        Self::Service,
        Self::Message,
        Self::Param,
        Self::Model,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Callable => "callable",
            Self::Did => "did",
            Self::Service => "service",
            Self::Message => "message",
            Self::Param => "param",
            Self::Model => "model",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|kind| kind.as_str().eq_ignore_ascii_case(raw.trim()))
    }

    /// Bridge from the unit-1 identifier kinds (`did`, `service`, `message`,
    /// `param`, `model`) to a contract kind.
    pub fn from_term_kind(kind: &str) -> Option<Self> {
        match kind {
            "callable" => Some(Self::Callable),
            "did" => Some(Self::Did),
            "service" => Some(Self::Service),
            "message" => Some(Self::Message),
            "param" => Some(Self::Param),
            "model" => Some(Self::Model),
            _ => None,
        }
    }

    /// Order used when two entries are equally relevant: a signature first, an
    /// identifier after it, a bare parameter last.
    pub(crate) fn rank(self) -> u8 {
        match self {
            Self::Callable => 0,
            Self::Did => 1,
            Self::Service => 2,
            Self::Message => 3,
            Self::Param => 4,
            Self::Model => 5,
        }
    }
}

/// One contract entry as the author step receives it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContractEntry {
    pub id: i64,
    pub project_id: String,
    pub kind: ContractKind,
    pub name: String,
    pub service: String,
    pub did: String,
    pub params: Vec<Value>,
    pub returns: Vec<Value>,
    pub errors: Vec<Value>,
    pub source_doc_id: String,
    pub char_start: i64,
    pub char_end: i64,
    pub status: String,
    pub updated_at: String,
}

impl ContractEntry {
    /// `doc-1234:120-158` — what the recipe view cites.
    pub fn span_label(&self) -> String {
        format!(
            "{}:{}-{}",
            self.source_doc_id, self.char_start, self.char_end
        )
    }

    /// The verbatim-ish rendering the prompt carries. Table cells are joined,
    /// not paraphrased: `name (type; range) — description`.
    pub fn render(&self) -> String {
        let mut out = format!("### [{}] {}\n", self.kind.as_str(), self.name);
        if !self.service.is_empty() {
            out.push_str(&format!("service: {}\n", self.service));
        }
        if !self.did.is_empty() {
            out.push_str(&format!("did: {}\n", self.did));
        }
        for param in &self.params {
            out.push_str(&format!("param {}\n", render_param(param)));
        }
        if !self.returns.is_empty() {
            out.push_str(&format!("returns: {}\n", render_list(&self.returns)));
        }
        if !self.errors.is_empty() {
            out.push_str(&format!("errors: {}\n", render_list(&self.errors)));
        }
        out.push_str(&format!("source: {}\n\n", self.span_label()));
        out
    }
}

fn render_param(param: &Value) -> String {
    let part = |key: &str| {
        param
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    };
    let name = part("name");
    let mut detail = Vec::new();
    for key in ["type", "range"] {
        let value = part(key);
        if !value.is_empty() {
            detail.push(value);
        }
    }
    let description = part("description");
    let mut out = name;
    if !detail.is_empty() {
        out.push_str(&format!(" ({})", detail.join("; ")));
    }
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

/// A script that already ran and passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Exemplar {
    pub id: i64,
    pub project_id: String,
    pub task_tag: String,
    pub title: String,
    pub script: String,
    pub source: String,
    pub verified_at: String,
    pub script_id: String,
    pub updated_at: String,
}

/// A human-written rules page.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rule {
    pub id: i64,
    pub project_id: String,
    pub section: String,
    pub body_md: String,
    pub updated_at: String,
}

/// Which entries a lookup wants. All fields are optional so one function serves
/// the wiki view (browse by kind) and the validator (resolve one name).
#[derive(Debug, Clone, Default)]
pub struct ContractFilter {
    pub kind: Option<ContractKind>,
    pub name: Option<String>,
    pub service: Option<String>,
    pub did: Option<String>,
}

impl ContractFilter {
    pub fn of_kind(kind: ContractKind) -> Self {
        Self {
            kind: Some(kind),
            ..Self::default()
        }
    }

    pub fn named(name: &str) -> Self {
        Self {
            name: Some(name.to_string()),
            ..Self::default()
        }
    }
}

/// Whether a recipe table has been created yet. Public to the knowledge module
/// because the document-delete path cascades into `kb_contract_entries`, and a
/// project database imported before the recipe book existed has no such table.
pub(super) fn table_exists(conn: &Connection, name: &str) -> ApiResult<bool> {
    let found: Option<String> = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type='table' AND name=?1",
            [name],
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Create the recipe tables when they are missing, and widen the ones that
/// predate a column this module now writes. Additive and idempotent: an existing
/// database gains the tables and the missing columns and is otherwise untouched,
/// and a second call is a read of `sqlite_master`, not a write.
pub fn ensure(conn: &Connection) -> ApiResult<()> {
    for (name, schema, indexes) in [
        ("kb_contract_entries", CONTRACT_SCHEMA, CONTRACT_INDEXES),
        ("kb_exemplars", EXEMPLAR_SCHEMA, EXEMPLAR_INDEXES),
        ("kb_rules", RULES_SCHEMA, RULES_INDEXES),
        ("kb_entry_citations", CITATION_SCHEMA, CITATION_INDEXES),
        (
            "kb_locators",
            crate::knowledge::locators::LOCATOR_SCHEMA,
            crate::knowledge::locators::LOCATOR_INDEXES,
        ),
    ] {
        if !table_exists(conn, name)? {
            conn.execute_batch(schema)?;
            conn.execute_batch(indexes)?;
        }
    }
    widen_citations(conn)?;
    Ok(())
}

/// Add the [`CITATION_POST_COLUMNS`] a table created by an older build lacks.
///
/// A no-op on a database this build created, which is the common case; the read
/// is `PRAGMA table_info` and the write happens only once per project database.
fn widen_citations(conn: &Connection) -> ApiResult<()> {
    if !table_exists(conn, "kb_entry_citations")? {
        return Ok(());
    }
    let mut statement = conn.prepare("PRAGMA table_info(kb_entry_citations)")?;
    let present: Vec<String> = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<Result<Vec<_>, _>>()?;
    for (name, declaration) in CITATION_POST_COLUMNS {
        if present.iter().any(|column| column == name) {
            continue;
        }
        conn.execute(
            &format!("ALTER TABLE kb_entry_citations ADD COLUMN {name} {declaration}"),
            [],
        )?;
    }
    Ok(())
}

/// A contract entry that cannot be quoted cannot be trusted. Both halves of the
/// span are required, and the span must be non-empty.
pub fn require_span(doc_id: &str, char_start: i64, char_end: i64) -> Result<(), ApiError> {
    if doc_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "contract entry requires a source document id",
        ));
    }
    if char_end <= char_start || char_start < 0 {
        return Err(ApiError::bad_request(format!(
            "contract entry span must be non-empty: {char_start}..{char_end}"
        )));
    }
    Ok(())
}

fn params_json(params: &[ParamDraft]) -> Value {
    Value::Array(
        params
            .iter()
            .map(|param| {
                json!({
                    "name": param.name,
                    "type": param.data_type,
                    "range": param.range,
                    "description": param.description,
                })
            })
            .collect(),
    )
}

/// Insert one extracted entry. `Ok(None)` means the row already existed at the
/// same span — a duplicate import, not an error.
pub fn insert_entry(
    conn: &Connection,
    project_id: &str,
    doc_id: &str,
    draft: &ContractDraft,
) -> ApiResult<Option<i64>> {
    require_span(doc_id, draft.char_start as i64, draft.char_end as i64)?;
    if draft.name.trim().is_empty() {
        return Err(ApiError::bad_request("contract entry requires a name"));
    }
    let changed = conn.execute(
        "INSERT OR IGNORE INTO kb_contract_entries (project_id, kind, name, service, did, \
         params_json, returns_json, errors_json, source_doc_id, char_start, char_end, status, \
         updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'active', ?12)",
        rusqlite::params![
            project_id,
            draft.kind.as_str(),
            draft.name,
            draft.service,
            draft.did,
            params_json(&draft.params).to_string(),
            json!(draft.returns).to_string(),
            json!(draft.errors).to_string(),
            doc_id,
            draft.char_start as i64,
            draft.char_end as i64,
            super::store::now(),
        ],
    )?;
    Ok(if changed > 0 {
        Some(conn.last_insert_rowid())
    } else {
        None
    })
}

const ENTRY_COLUMNS: &str = "id, project_id, kind, name, service, did, params_json, returns_json, \
     errors_json, source_doc_id, char_start, char_end, status, updated_at";

fn json_list(raw: &str) -> Vec<Value> {
    serde_json::from_str::<Vec<Value>>(raw).unwrap_or_default()
}

fn entry_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ContractEntry> {
    let kind: String = row.get(2)?;
    Ok(ContractEntry {
        id: row.get(0)?,
        project_id: row.get(1)?,
        kind: ContractKind::parse(&kind).unwrap_or(ContractKind::Param),
        name: row.get(3)?,
        service: row.get(4)?,
        did: row.get(5)?,
        params: json_list(&row.get::<_, String>(6)?),
        returns: json_list(&row.get::<_, String>(7)?),
        errors: json_list(&row.get::<_, String>(8)?),
        source_doc_id: row.get(9)?,
        char_start: row.get(10)?,
        char_end: row.get(11)?,
        status: row.get(12)?,
        updated_at: row.get(13)?,
    })
}

/// Entries of a project, filtered. Ordered by kind then name so a browse view
/// and a test see the same sequence.
pub fn list_contract(
    conn: &Connection,
    project_id: &str,
    filter: &ContractFilter,
) -> ApiResult<Vec<ContractEntry>> {
    let mut clauses = vec!["project_id = ?".to_string()];
    let mut values: Vec<rusqlite::types::Value> = vec![project_id.to_string().into()];
    if let Some(kind) = filter.kind {
        clauses.push("kind = ?".to_string());
        values.push(kind.as_str().to_string().into());
    }
    for (column, wanted) in [
        ("name", &filter.name),
        ("service", &filter.service),
        ("did", &filter.did),
    ] {
        if let Some(value) = wanted.as_ref().filter(|value| !value.trim().is_empty()) {
            clauses.push(format!("{column} = ?"));
            values.push(value.trim().to_string().into());
        }
    }
    let sql = format!(
        "SELECT {ENTRY_COLUMNS} FROM kb_contract_entries WHERE {} \
         ORDER BY kind ASC, name ASC, char_start ASC",
        clauses.join(" AND ")
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map(rusqlite::params_from_iter(values), entry_from_row)?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// One entry by id, or `None` when this project has no such row.
///
/// The citation view needs it to answer "which entry is this", and an id that no
/// longer exists is a real state after a rebuild (ids are re-derived), so the
/// caller has to be able to tell "no such entry" from "no script cites it".
pub fn get_entry(
    conn: &Connection,
    project_id: &str,
    entry_id: i64,
) -> ApiResult<Option<ContractEntry>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {ENTRY_COLUMNS} FROM kb_contract_entries WHERE project_id = ?1 AND id = ?2"
    ))?;
    let mut rows = statement.query_map(rusqlite::params![project_id, entry_id], entry_from_row)?;
    match rows.next() {
        Some(row) => Ok(Some(row?)),
        None => Ok(None),
    }
}

/// Verified exemplars only: a script no run has passed is a guess, and the
/// author step is told to copy, not to guess.
pub fn list_exemplars(
    conn: &Connection,
    project_id: &str,
    task_tag: &str,
) -> ApiResult<Vec<Exemplar>> {
    let mut sql = String::from(
        "SELECT id, project_id, task_tag, title, script, source, COALESCE(verified_at, ''), \
         script_id, updated_at FROM kb_exemplars \
         WHERE project_id = ?1 AND COALESCE(verified_at, '') <> ''",
    );
    if !task_tag.trim().is_empty() {
        sql.push_str(" AND task_tag = ?2");
    }
    sql.push_str(" ORDER BY verified_at DESC, title ASC");
    let mut statement = conn.prepare(&sql)?;
    let map = |row: &rusqlite::Row<'_>| {
        Ok(Exemplar {
            id: row.get(0)?,
            project_id: row.get(1)?,
            task_tag: row.get(2)?,
            title: row.get(3)?,
            script: row.get(4)?,
            source: row.get(5)?,
            verified_at: row.get(6)?,
            script_id: row.get(7)?,
            updated_at: row.get(8)?,
        })
    };
    let rows = if task_tag.trim().is_empty() {
        statement
            .query_map([project_id], map)?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        statement
            .query_map([project_id, task_tag.trim()], map)?
            .collect::<Result<Vec<_>, _>>()?
    };
    Ok(rows)
}

pub fn list_rules(conn: &Connection, project_id: &str) -> ApiResult<Vec<Rule>> {
    let mut statement = conn.prepare(
        "SELECT id, project_id, section, body_md, updated_at FROM kb_rules \
         WHERE project_id = ?1 ORDER BY section ASC",
    )?;
    let rows = statement.query_map([project_id], |row| {
        Ok(Rule {
            id: row.get(0)?,
            project_id: row.get(1)?,
            section: row.get(2)?,
            body_md: row.get(3)?,
            updated_at: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Create or replace one rules page.
pub fn upsert_rule(
    conn: &Connection,
    project_id: &str,
    section: &str,
    body_md: &str,
) -> ApiResult<()> {
    if section.trim().is_empty() {
        return Err(ApiError::bad_request("rule section is required"));
    }
    conn.execute(
        "INSERT INTO kb_rules (project_id, section, body_md, updated_at) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(project_id, section) DO UPDATE SET body_md = excluded.body_md, \
         updated_at = excluded.updated_at",
        rusqlite::params![project_id, section.trim(), body_md, super::store::now()],
    )?;
    Ok(())
}

/// Insert a curated or harvested exemplar. A harvested row must say when a run
/// passed; without that field it would be copied as if it worked.
pub fn insert_exemplar(
    conn: &Connection,
    project_id: &str,
    task_tag: &str,
    title: &str,
    script: &str,
    source: &str,
    verified_at: Option<&str>,
) -> ApiResult<i64> {
    if !matches!(source, "harvested" | "curated") {
        return Err(ApiError::bad_request(format!(
            "exemplar source must be harvested or curated, got {source}"
        )));
    }
    let verified_at = verified_at.unwrap_or("").trim();
    if source == "harvested" && verified_at.is_empty() {
        return Err(ApiError::bad_request(
            "harvested exemplar requires the time a run passed",
        ));
    }
    conn.execute(
        // A hand-curated exemplar wins over the same script harvested from a run:
        // someone edited that one on purpose.
        "INSERT INTO kb_exemplars (project_id, task_tag, title, script, source, verified_at, \
         updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(project_id, title) DO UPDATE SET task_tag = excluded.task_tag, \
         script = excluded.script, source = excluded.source, verified_at = excluded.verified_at, \
         updated_at = excluded.updated_at WHERE kb_exemplars.source = 'harvested'",
        rusqlite::params![
            project_id,
            task_tag,
            title,
            script,
            source,
            verified_at,
            super::store::now(),
        ],
    )?;
    Ok(conn.last_insert_rowid())
}
