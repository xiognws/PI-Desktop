//! Durable agent memory (ADR 0371).
//!
//! One SQLite table holds every memory; a separate FTS5 table holds a verbatim
//! copy of the searchable text behind a `trigram` index. Splitting the index out
//! of the content table is deliberate: SQLite ships no CJK segmenter, and a
//! trigram index answers any substring of three characters or more in either
//! script, so a Chinese memory stays greppable without one. A query shorter than
//! three characters cannot be expressed by a trigram at all and is answered with
//! an `instr()` scan over the same rows.
//!
//! Scopes are the three budgets the runtime injects:
//!
//! * `global`  — cross-project preferences; injected every turn (small).
//! * `project` — facts about one checkout; injected for that project.
//! * `session` — notes for one conversation; recalled only inside it.
//!
//! Writes are model-free. Extraction (deciding *what* is worth remembering)
//! belongs to a later stage; this module owns storage, dedupe, supersession
//! and keyword recall only — the same boundary `@memharness/core` draws.

use anyhow::{anyhow, Result};
use rusqlite::types::Value;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::db::{now_ms, Connection, Database, MEMORIES_FTS_DDL};

mod consolidate;
mod seed;
mod tidy;
#[allow(unused_imports)] // Re-exported for test and downstream use
pub use consolidate::{
    consolidate_observations_to_mental_models,
    start_background_pass, ConsolidateOutcome, MentalModelOutcome, MENTAL_MODEL_INTERVAL,
    MENTAL_MODEL_THRESHOLD, RAW_OBSERVATION_INTERVAL, MAX_GROUPS, MAX_EVIDENCE, MIN_EVIDENCE,
};
pub use seed::seed_installation_facts;
#[allow(unused_imports)] // TidyOutcome is the documented return type
pub use tidy::{TidyOutcome, TidyPolicy};

/// Title characters kept (matches the schema CHECK).
pub const MAX_TITLE_CHARS: usize = 200;
/// Body bytes kept (matches the schema CHECK).
pub const MAX_BODY_BYTES: usize = 8000;
/// Default recall size; the injector asks for fewer.
pub const DEFAULT_RECALL_LIMIT: usize = 8;
/// Hard cap so one caller cannot pull the whole table into a prompt.
pub const MAX_RECALL_LIMIT: usize = 50;
/// Upper bound on pinned memories, which are injected unconditionally.
pub const MAX_PINNED: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryScope {
    Global,
    Project,
    Session,
}

impl MemoryScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Project => "project",
            Self::Session => "session",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "global" => Ok(Self::Global),
            "project" => Ok(Self::Project),
            "session" => Ok(Self::Session),
            other => Err(anyhow!("unknown memory scope: {other}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemoryKind {
    Fact,
    Preference,
    Decision,
    Pitfall,
    Procedure,
    /// Kind used by `mental_model` rows; cross-kind, not one of the five fact
    /// kinds (ADR 0426: a mental model generalises *across* categories).
    CrossKind,
}

impl MemoryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fact => "fact",
            Self::Preference => "preference",
            Self::Decision => "decision",
            Self::Pitfall => "pitfall",
            Self::Procedure => "procedure",
            Self::CrossKind => "cross_kind",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "fact" => Ok(Self::Fact),
            "preference" => Ok(Self::Preference),
            "decision" => Ok(Self::Decision),
            "pitfall" => Ok(Self::Pitfall),
            "procedure" => Ok(Self::Procedure),
            "cross_kind" => Ok(Self::CrossKind),
            other => Err(anyhow!("unknown memory kind: {other}")),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemorySource {
    Agent,
    User,
    Import,
}

impl MemorySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::User => "user",
            Self::Import => "import",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "agent" => Ok(Self::Agent),
            "user" => Ok(Self::User),
            "import" => Ok(Self::Import),
            other => Err(anyhow!("unknown memory source: {other}")),
        }
    }
}

/// Consolidation layer (ADR 0426). `Raw` is the unmodified write path;
/// `Observation` and `MentalModel` are produced by the background consolidation pass
/// (`memory::consolidate`), which folds raw facts into observations and observations
/// into cross-kind mental models.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum MemoryLayer {
    #[default]
    Raw,
    Observation,
    MentalModel,
}

impl MemoryLayer {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Raw => "raw",
            Self::Observation => "observation",
            Self::MentalModel => "mental_model",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "raw" => Ok(Self::Raw),
            "observation" => Ok(Self::Observation),
            "mental_model" => Ok(Self::MentalModel),
            other => Err(anyhow!("unknown memory layer: {other}")),
        }
    }
}

/// A memory as returned to callers (RPC and UI).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRecord {
    pub id: String,
    pub scope: MemoryScope,
    pub project_path: Option<String>,
    pub session_id: Option<String>,
    pub kind: MemoryKind,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub source: MemorySource,
    pub confidence: f64,
    pub pinned: bool,
    pub use_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_used_at: Option<i64>,
    pub valid_from: i64,
    pub valid_until: Option<i64>,
    pub superseded_by: Option<String>,
    /// Consolidation layer (ADR 0426); every legacy row is `Raw`.
    #[serde(default)]
    pub layer: MemoryLayer,
    /// JSON array of `memories.id` this row was consolidated from.
    #[serde(default)]
    pub evidence_ids: Vec<String>,
    /// How many raw facts currently back this row.
    #[serde(default)]
    pub proof_count: i64,
    /// Set when a member of `evidence_ids` changed after this row was written.
    #[serde(default)]
    pub stale: bool,
}

impl MemoryRecord {
    /// Whether this memory is still believed (not superseded).
    #[allow(dead_code)] // the stage-2 injector and the memory panel read it
    pub fn is_live(&self) -> bool {
        self.superseded_by.is_none()
    }
}

/// Write input. Scopes and paths are validated before any state changes.
#[derive(Debug, Clone)]
pub struct NewMemory {
    pub scope: MemoryScope,
    pub project_path: Option<String>,
    pub session_id: Option<String>,
    pub kind: MemoryKind,
    pub title: String,
    pub body: String,
    pub tags: Vec<String>,
    pub source: MemorySource,
    pub confidence: f64,
    pub pinned: bool,
}

#[allow(dead_code)] // builder helpers used by tests and the stage-2 extractor
impl NewMemory {
    pub fn new(
        scope: MemoryScope,
        kind: MemoryKind,
        title: impl Into<String>,
        body: impl Into<String>,
    ) -> Self {
        Self {
            scope,
            project_path: None,
            session_id: None,
            kind,
            title: title.into(),
            body: body.into(),
            tags: Vec::new(),
            source: MemorySource::Agent,
            confidence: 0.7,
            pinned: false,
        }
    }

    pub fn in_project(mut self, path: impl Into<String>) -> Self {
        self.project_path = Some(path.into());
        self
    }

    pub fn in_session(mut self, id: impl Into<String>) -> Self {
        self.session_id = Some(id.into());
        self
    }

    pub fn with_tags(mut self, tags: Vec<String>) -> Self {
        self.tags = tags;
        self
    }

    pub fn pinned(mut self, pinned: bool) -> Self {
        self.pinned = pinned;
        self
    }

    fn validate(&self) -> Result<()> {
        let title = self.title.trim();
        if title.is_empty() {
            return Err(anyhow!("memory title is empty"));
        }
        if title.chars().count() > MAX_TITLE_CHARS {
            return Err(anyhow!("memory title exceeds {MAX_TITLE_CHARS} characters"));
        }
        if self.body.trim().is_empty() {
            return Err(anyhow!("memory body is empty"));
        }
        if self.body.len() > MAX_BODY_BYTES {
            return Err(anyhow!("memory body exceeds {MAX_BODY_BYTES} bytes"));
        }
        if !(0.0..=1.0).contains(&self.confidence) {
            return Err(anyhow!("memory confidence must be within 0..=1"));
        }
        match self.scope {
            MemoryScope::Project => {
                if self.project_path.as_deref().unwrap_or("").trim().is_empty() {
                    return Err(anyhow!("project-scoped memory needs projectPath"));
                }
                if self.session_id.is_some() {
                    return Err(anyhow!("project-scoped memory cannot carry sessionId"));
                }
            }
            MemoryScope::Session => {
                if self.session_id.as_deref().unwrap_or("").trim().is_empty() {
                    return Err(anyhow!("session-scoped memory needs sessionId"));
                }
                if self.project_path.is_some() {
                    return Err(anyhow!("session-scoped memory cannot carry projectPath"));
                }
            }
            MemoryScope::Global => {
                if self.project_path.is_some() || self.session_id.is_some() {
                    return Err(anyhow!(
                        "global memory cannot carry projectPath or sessionId"
                    ));
                }
            }
        }
        Ok(())
    }
}

/// Outcome of a write; `deduped` means an identical live memory already
/// existed and was refreshed instead of duplicated.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RememberOutcome {
    pub memory: MemoryRecord,
    pub deduped: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecallQuery {
    pub query: String,
    pub scope: Option<MemoryScope>,
    pub project_path: Option<String>,
    pub session_id: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryHit {
    pub memory: MemoryRecord,
    /// BM25 score; lower is more relevant (SQLite convention).
    pub score: f64,
}

#[derive(Debug, Clone, Default)]
pub struct ListFilter {
    pub scope: Option<MemoryScope>,
    pub project_path: Option<String>,
    pub session_id: Option<String>,
    pub kind: Option<MemoryKind>,
    pub pinned: Option<bool>,
    pub include_superseded: bool,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryStats {
    pub total: i64,
    pub live: i64,
    pub pinned: i64,
    pub by_scope: serde_json::Value,
    pub by_kind: serde_json::Value,
}

/// Whether a character belongs to a CJK script. A term containing one is a
/// whole word on its own: there is no space to split on.
fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF      // kana
            | 0x3400..=0x4DBF // CJK ext A
            | 0x4E00..=0x9FFF // CJK unified
            | 0xF900..=0xFAFF // compatibility ideographs
            | 0x20000..=0x2FA1F // CJK ext B+
    )
}

/// Shortest substring the `trigram` tokenizer can answer.
const TRIGRAM_MIN_CHARS: usize = 3;
/// Most terms one recall query contributes; the same cap the pre-v30 index had.
const MAX_RECALL_TERMS: usize = 16;

/// A recall query, split into what the trigram index can answer and what only a
/// substring scan can.
///
/// FTS5 has no term shorter than a trigram, so `压缩` (two characters) cannot be
/// a MATCH expression at all — it returns nothing rather than failing. Those
/// terms are kept here and narrowed with `instr()` over the rows the MATCH
/// produced, which keeps the AND semantics of a mixed query like `压缩 20000`.
#[derive(Debug, Default, PartialEq, Eq)]
struct RecallPlan {
    /// Terms of at least `TRIGRAM_MIN_CHARS` characters.
    indexed: Vec<String>,
    /// Terms too short for the index.
    short: Vec<String>,
}

impl RecallPlan {
    fn parse(query: &str) -> Self {
        let mut plan = Self::default();
        for raw in query.split_whitespace() {
            // Quoting makes an FTS5 expression literal, so the only characters
            // worth keeping are the ones a user means as text.
            let term: String = raw
                .chars()
                .filter(|c| c.is_alphanumeric() || is_cjk(*c) || *c == '_')
                .collect();
            if term.is_empty() {
                continue;
            }
            let bucket = if term.chars().count() >= TRIGRAM_MIN_CHARS {
                &mut plan.indexed
            } else {
                &mut plan.short
            };
            if !bucket.contains(&term) {
                bucket.push(term);
            }
            if plan.indexed.len() + plan.short.len() >= MAX_RECALL_TERMS {
                break;
            }
        }
        plan
    }

    fn is_empty(&self) -> bool {
        self.indexed.is_empty() && self.short.is_empty()
    }

    /// The MATCH expression for the indexable terms: each quoted, AND-ed, so a
    /// memory has to contain all of them. FTS5 operators a user types (`*`, `-`,
    /// `:`, `OR`) are inert inside the quotes.
    fn match_expression(&self) -> String {
        self.indexed
            .iter()
            .map(|term| format!("\"{term}\""))
            .collect::<Vec<_>>()
            .join(" AND ")
    }
}

/// Dedupe key: identical title+body writes the same hash regardless of scope.
pub fn content_hash(title: &str, body: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.trim().as_bytes());
    hasher.update(b"\n");
    hasher.update(body.trim().as_bytes());
    hex::encode(hasher.finalize())
}

impl Database {
    /// Store a memory, or refresh an identical one that is still live.
    pub fn remember(&self, input: NewMemory) -> Result<RememberOutcome> {
        input.validate()?;
        let now = now_ms();
        let hash = content_hash(&input.title, &input.body);
        let project_path = input.project_path.as_deref().map(str::trim);
        let session_id = input.session_id.as_deref().map(str::trim);

        // The dedupe key is the memory's identity: scope, project, session and
        // exact title. A second live row with the same key is the agent
        // rewriting the memory, not a new one: an identical write refreshes the
        // live row in place (no new body, no history); a changed one closes the
        // old body as history (pointed at by the new row's `superseded_by`) and
        // writes the new one. The unique half of `idx_memories_dedupe` does not
        // apply, because the key deliberately ignores content — a title's body
        // is expected to change.
        let existing: Option<(String, bool, String, String)> = self
            .conn
            .query_row(
                "SELECT id, superseded_by IS NOT NULL, ifnull(content_hash, ''), layer FROM memories
                  WHERE scope = ?1
                    AND ifnull(project_path, '') = ifnull(?2, '')
                    AND ifnull(session_id, '') = ifnull(?3, '')
                    AND ifnull(layer, 'raw') = 'raw'
                    AND title = ?4
                  ORDER BY superseded_by IS NOT NULL, updated_at DESC
                  LIMIT 1",
                params![
                    input.scope.as_str(),
                    project_path.unwrap_or(""),
                    session_id.unwrap_or(""),
                    input.title.trim()
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;

        // When a live twin is superseded, the old row must point at its
        // replacement, whose id does not exist until the INSERT below — so the
        // replacement id is generated up front and reused by both.
        let mut new_id: Option<String> = None;
        if let Some((id, _already_superseded, old_hash, layer)) = existing {
            if old_hash == hash {
                // The same body under the same key is a rewrite of one memory, not a
                // second one: refresh the row in place and hand back its id. This
                // holds whether the row is still live or was already closed by an
                // earlier supersede — the dedupe index is deliberately not UNIQUE any
                // more, so nothing else would stop the duplicate from landing.
                let confidence: f64 = self
                    .conn
                    .query_row(
                        "SELECT confidence FROM memories WHERE id = ?1",
                        params![id],
                        |row| row.get(0),
                    )
                    .unwrap_or(input.confidence);
                let new_confidence = if input.confidence > confidence {
                    input.confidence
                } else {
                    confidence
                };
                let pinned: i64 = self
                    .conn
                    .query_row(
                        "SELECT pinned FROM memories WHERE id = ?1",
                        params![id],
                        |row| row.get(0),
                    )
                    .unwrap_or(0);
                let new_pinned = if input.pinned || pinned != 0 {
                    1
                } else {
                    0
                };
                self.conn.execute(
                    "UPDATE memories SET confidence = ?1, pinned = ?2, updated_at = ?3 WHERE id = ?4",
                    params![new_confidence, new_pinned, now, id],
                )?;
                self.sync_fts_for(&id)?;
                return Ok(RememberOutcome {
                    memory: self.get_memory(&id)?,
                    deduped: true,
                });
            }
            // The old row must point at its replacement, and the replacement's
            // id does not exist until the INSERT below, so generate it first.
            let replacement = uuid::Uuid::new_v4().to_string();
            self.conn.execute(
                "UPDATE memories SET valid_until = ?1, updated_at = ?1 WHERE id = ?2",
                params![now, id],
            )?;
            self.supersede_memory(&id, &replacement)?;
            // A raw fact whose statement changed just invalidated every
            // conclusion drawn from it (ADR 0426 section 4).
            if layer == MemoryLayer::Raw.as_str() {
                self.mark_dependents_stale(&id, now)?;
            }
            new_id = Some(replacement);
        }

        if input.pinned {
            self.enforce_pinned_budget()?;
        }

        // A supersede reuses the id the old row already points at; a fresh
        // write mints its own.
        let id = new_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let tags = serde_json::to_string(&input.tags)?;
        self.conn.execute(
            "INSERT INTO memories (
                        id, scope, project_path, session_id, kind, title, body, tags, source,
                        confidence, pinned, content_hash, use_count, created_at, updated_at,
                        last_used_at, valid_from, valid_until, superseded_by
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0, ?13, ?13, NULL, ?13, NULL, NULL)",
                    params![
                        id,
                        input.scope.as_str(),
                        project_path,
                        session_id,
                        input.kind.as_str(),
                        input.title.trim(),
                        input.body.trim(),
                        tags,
                        input.source.as_str(),
                        input.confidence,
                        if input.pinned { 1 } else { 0 },
                        hash,
                        now
                    ],
                )?;
        self.sync_fts_for(&id)?;
        Ok(RememberOutcome {
            memory: self.get_memory(&id)?,
            deduped: false,
        })
    }

    /// Keyword recall. Scope filtering is part of the query, not a post-filter:
    /// a project session must never see another project's memories.
    ///
    /// Pinned memories (global, this project, this session) are prepended
    /// unconditionally and take the first slots; the query fills the rest. That is
    /// what makes a pinned rule a rule rather than a lucky hit.
    ///
    /// The trigram index answers the terms it can express as a substring; a term
    /// too short for one is narrowed with `instr()` in the same statement, so a
    /// two-character Chinese query still filters instead of matching everything.
    /// A query with no indexable term at all is a plain scan of `memories`,
    /// which holds hundreds of rows — reading them is cheaper than not matching.
    /// Character budget for the fused recall result; a layer that fills it
    /// ends the walk so lower layers are not fetched (ADR 0426).
    const RECALL_CHAR_BUDGET: usize = 2400;

    pub fn recall(&self, query: RecallQuery) -> Result<Vec<MemoryHit>> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_RECALL_LIMIT)
            .clamp(1, MAX_RECALL_LIMIT);
        // Pinned memories are standing facts: the installation's platform,
        // temp-file and language rules are written there. They are returned
        // whatever the query says, because a rule the agent must always follow
        // cannot depend on how one message happens to be worded.
        let plan = RecallPlan::parse(&query.query);
        // A pinned rule must always arrive, but it must not take every slot. With
        // MAX_PINNED at 32 and a five-hit block, five pinned notes left the query
        // nothing to fill, so recall silently degraded into "pinned only" as soon
        // as the user pinned five things.
        let pinned_limit = if plan.is_empty() {
            limit
        } else {
            limit.saturating_sub(1).max(1)
        };
        let mut hits: Vec<MemoryHit> = self
            .pinned_memories(
                query.project_path.as_deref(),
                query.session_id.as_deref(),
                pinned_limit,
            )?
            .into_iter()
            .map(|memory| MemoryHit { memory, score: 0.0 })
            .collect();
        if plan.is_empty() {
            let touched: Vec<String> = hits.iter().map(|hit| hit.memory.id.clone()).collect();
            self.mark_injected(&touched)?;
            return Ok(hits);
        }
        let limit = limit as i64;
        let indexed = !plan.indexed.is_empty();
        let (from, score) = if indexed {
            (
                "memories_fts JOIN memories m ON m.rowid = memories_fts.rowid",
                "bm25(memories_fts)",
            )
        } else {
            // A scan has no ranking signal of its own; recency and use_count
            // order the page, and the constant keeps the result shape identical.
            ("memories m", "0.0")
        };
        // Placeholder numbering: the layer filter sits between the FTS match
        // (if present) and the scope filter, so scope_at shifts by one when
        // the index is used.
        let layer_at = if indexed { 2 } else { 1 };
        let scope_at = layer_at + 1;
        let project_at = scope_at + 1;
        let session_at = scope_at + 2;
        let mut next = session_at + 1;
        let mut match_filter = String::new();
        if indexed {
            match_filter.push_str("memories_fts MATCH ?1 AND ");
        }
        for _ in &plan.short {
            match_filter.push_str(&format!(
                "(instr(lower(m.title), lower(?{next})) > 0
                  OR instr(lower(m.body), lower(?{next})) > 0) AND "
            ));
            next += 1;
        }
        let limit_at = next;
        // Walk layers top-down (ADR 0426): a mental model that matches outranks
        // any number of matching raw facts. The char budget ends the walk early
        // so a layer that fills it does not drag in lower layers. The budget is
        // crossed by a layer's *last* appended hit, which means the loop must be
        // checked before the next layer is queried — not inside this one.
        for layer in [
            MemoryLayer::MentalModel,
            MemoryLayer::Observation,
            MemoryLayer::Raw,
        ] {
            if hits.len() >= limit as usize {
                break;
            }
            let sql = format!(
                "SELECT m.id, m.scope, m.project_path, m.session_id, m.kind, m.title, m.body,
                        m.tags, m.source, m.confidence, m.pinned, m.use_count, m.created_at,
                        m.updated_at, m.last_used_at, m.valid_from, m.valid_until, m.superseded_by,
                        m.layer, m.evidence_ids, m.proof_count, m.stale,
                        {score} AS score
                   FROM {from}
                  WHERE {match_filter}m.superseded_by IS NULL
                    AND m.layer = ?{layer_at}
                    AND (?{scope_at} IS NULL OR m.scope = ?{scope_at})
                    AND (
                          m.scope = 'global'
                          OR (m.scope = 'project' AND m.project_path = ?{project_at})
                          OR (m.scope = 'session' AND m.session_id = ?{session_at})
                          OR ?{project_at} IS NULL
                        )
                  ORDER BY m.pinned DESC, score ASC, m.use_count DESC, m.created_at DESC
                  LIMIT ?{limit_at}"
            );
            // Bound in ascending placeholder order, which is what positional
            // binding means even for a statement that numbers its own params.
            let mut binds: Vec<Value> = Vec::with_capacity(limit_at);
            if indexed {
                binds.push(Value::Text(plan.match_expression()));
            }
            binds.push(Value::Text(layer.as_str().to_string()));
            binds.push(optional_text(query.scope.map(MemoryScope::as_str)));
            binds.push(optional_text(query.project_path.as_deref()));
            binds.push(optional_text(query.session_id.as_deref()));
            for term in &plan.short {
                binds.push(Value::Text(term.clone()));
            }
            binds.push(Value::Integer(limit));
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(rusqlite::params_from_iter(binds), |row| {
                Ok((row_to_memory(row)?, row.get::<_, f64>(22)?))
            })?;
            let mut layer_chars = 0usize;
            for row in rows {
                let (memory, row_score) = row?;
                // A pinned memory already occupies its slot above; the query
                // must not spend a second one on the same row.
                if hits.iter().any(|hit| hit.memory.id == memory.id) {
                    continue;
                }
                if hits.len() >= limit as usize {
                    break;
                }
                // The budget is measured on what this layer actually appended:
                // once the last appended hit crosses it, a lower layer would
                // only crowd out the conclusion we already have.
                layer_chars += memory.title.len() + memory.body.len();
                hits.push(MemoryHit { memory, score: row_score });
            }
            drop(stmt);
            if layer_chars >= Self::RECALL_CHAR_BUDGET {
                break;
            }
            if hits.len() >= limit as usize {
                break;
            }
        }
        // Stale high-layer hits carry their evidence so the model can check
        // the conclusion against the facts (ADR 0426 section 3).
        let existing_ids: std::collections::HashSet<&str> =
            hits.iter().map(|h| h.memory.id.as_str()).collect();
        let stale_evidence: Vec<String> = hits
            .iter()
            .filter(|h| h.memory.stale && !h.memory.evidence_ids.is_empty())
            .flat_map(|h| h.memory.evidence_ids.iter().cloned())
            .filter(|id| !existing_ids.contains(id.as_str()))
            .collect();
        if !stale_evidence.is_empty() && hits.len() < limit as usize {
            for id in &stale_evidence {
                if hits.len() >= limit as usize {
                    break;
                }
                if let Ok(memory) = self.get_memory(id) {
                    if memory.superseded_by.is_none() {
                        hits.push(MemoryHit { memory, score: 0.0 });
                    }
                }
            }
        }
        let touched: Vec<String> = hits.iter().map(|hit| hit.memory.id.clone()).collect();
        self.mark_injected(&touched)?;
        Ok(hits)
    }

    pub fn get_memory(&self, id: &str) -> Result<MemoryRecord> {
        self.conn
            .query_row(
                "SELECT id, scope, project_path, session_id, kind, title, body, tags, source,
                        confidence, pinned, use_count, created_at, updated_at, last_used_at,
                        valid_from, valid_until, superseded_by, layer, evidence_ids, proof_count, stale
                   FROM memories WHERE id = ?1",
                params![id],
                row_to_memory,
            )
            .map_err(|e| anyhow!("memory {id} not found: {e}"))
    }

    /// List memories for the UI. Returns the page and the total row count that
    /// matches the filter, so the panel can paginate without guessing.
    pub fn list_memories(&self, filter: &ListFilter) -> Result<(Vec<MemoryRecord>, i64)> {
        let limit = filter.limit.unwrap_or(50).clamp(1, 500) as i64;
        let offset = filter.offset.unwrap_or(0) as i64;
        let scope = filter.scope.map(MemoryScope::as_str);
        let kind = filter.kind.map(MemoryKind::as_str);
        let pinned = filter.pinned.map(|value| if value { 1 } else { 0 });
        let where_sql = "WHERE (?1 IS NULL OR scope = ?1)
                           AND (?2 IS NULL OR kind = ?2)
                           AND (?3 IS NULL OR pinned = ?3)
                           AND (?4 IS NULL OR project_path = ?4)
                           AND (?5 IS NULL OR session_id = ?5)
                           AND (?6 = 1 OR superseded_by IS NULL)";
        let total: i64 = self.conn.query_row(
            &format!("SELECT count(*) FROM memories {where_sql}"),
            params![
                scope,
                kind,
                pinned,
                filter.project_path.as_deref(),
                filter.session_id.as_deref(),
                if filter.include_superseded { 1 } else { 0 }
            ],
            |row| row.get(0),
        )?;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT id, scope, project_path, session_id, kind, title, body, tags, source,
                    confidence, pinned, use_count, created_at, updated_at, last_used_at,
                    valid_from, valid_until, superseded_by, layer, evidence_ids, proof_count, stale
               FROM memories {where_sql}
              ORDER BY pinned DESC, created_at DESC
              LIMIT ?7 OFFSET ?8"
        ))?;
        let rows = stmt.query_map(
            params![
                scope,
                kind,
                pinned,
                filter.project_path.as_deref(),
                filter.session_id.as_deref(),
                if filter.include_superseded { 1 } else { 0 },
                limit,
                offset
            ],
            row_to_memory,
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok((out, total))
    }

    /// Patch a memory in place. `None` means "leave unchanged".
    pub fn update_memory(
        &self,
        id: &str,
        title: Option<&str>,
        body: Option<&str>,
        tags: Option<&[String]>,
        confidence: Option<f64>,
        pinned: Option<bool>,
    ) -> Result<MemoryRecord> {
        let current = self.get_memory(id)?;
        let next_title = title.map(str::trim).unwrap_or(&current.title).to_string();
        let next_body = body.map(str::trim).unwrap_or(&current.body).to_string();
        let next_title = if next_title.is_empty() {
            return Err(anyhow!("memory title is empty"));
        } else {
            next_title
        };
        let next_body = if next_body.is_empty() {
            return Err(anyhow!("memory body is empty"));
        } else {
            next_body
        };
        if next_title.chars().count() > MAX_TITLE_CHARS {
            return Err(anyhow!("memory title exceeds {MAX_TITLE_CHARS} characters"));
        }
        if next_body.len() > MAX_BODY_BYTES {
            return Err(anyhow!("memory body exceeds {MAX_BODY_BYTES} bytes"));
        }
        let next_confidence = confidence.unwrap_or(current.confidence);
        if !(0.0..=1.0).contains(&next_confidence) {
            return Err(anyhow!("memory confidence must be within 0..=1"));
        }
        let next_tags = match tags {
            Some(values) => serde_json::to_string(values)?,
            None => serde_json::to_string(&current.tags)?,
        };
        let next_pinned = pinned.unwrap_or(current.pinned);
        if next_pinned && !current.pinned {
            self.enforce_pinned_budget()?;
        }
        let hash = content_hash(&next_title, &next_body);
        let now = now_ms();
        let content_changed = hash != content_hash(&current.title, &current.body);
        self.conn.execute(
            "UPDATE memories
                SET title = ?1, body = ?2, tags = ?3, confidence = ?4, pinned = ?5,
                    content_hash = ?6, updated_at = ?7
              WHERE id = ?8",
            params![
                next_title,
                next_body,
                next_tags,
                next_confidence,
                if next_pinned { 1 } else { 0 },
                hash,
                now,
                id
            ],
        )?;
        // Editing a raw fact is the same event as remembering a different body
        // under the same title: the conclusion drawn from it no longer holds.
        if content_changed && current.layer == MemoryLayer::Raw {
            self.mark_dependents_stale(id, now)?;
        }
        self.sync_fts_for(id)?;
        self.get_memory(id)
    }

    /// Delete one memory (hard delete, index included). Returns whether a row
    /// existed.
    pub fn forget_memory(&self, id: &str) -> Result<bool> {
        let rowid: Option<i64> = self
            .conn
            .query_row(
                "SELECT rowid FROM memories WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(rowid) = rowid else {
            return Ok(false);
        };
        self.conn
            .execute("DELETE FROM memories_fts WHERE rowid = ?1", params![rowid])?;
        self.conn
            .execute("DELETE FROM memories WHERE id = ?1", params![id])?;
        Ok(true)
    }

    /// Forget everything a session taught the agent ("forget that session").
    pub fn forget_memories_for_session(&self, session_id: &str) -> Result<usize> {
        let ids: Vec<(String, i64)> = {
            let mut stmt = self.conn.prepare(
                "SELECT id, rowid FROM memories WHERE session_id = ?1 OR (scope = 'session' AND session_id = ?1)",
            )?;
            let rows = stmt.query_map(params![session_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if ids.is_empty() {
            return Ok(0);
        }
        for (_, rowid) in &ids {
            self.conn
                .execute("DELETE FROM memories_fts WHERE rowid = ?1", params![rowid])?;
        }
        self.conn.execute(
            "DELETE FROM memories WHERE session_id = ?1 OR (scope = 'session' AND session_id = ?1)",
            params![session_id],
        )?;
        Ok(ids.len())
    }

    /// Close an old fact and point it at its replacement, instead of
    /// overwriting history.
    pub fn supersede_memory(&self, old_id: &str, new_id: &str) -> Result<()> {
        let now = now_ms();
        let changed = self.conn.execute(
            "UPDATE memories SET superseded_by = ?1, valid_until = ?2, updated_at = ?2
              WHERE id = ?3 AND superseded_by IS NULL",
            params![new_id, now, old_id],
        )?;
        if changed == 0 {
            return Err(anyhow!("memory {old_id} is missing or already superseded"));
        }
        self.conn.execute(
            "UPDATE memories SET valid_from = ?1 WHERE id = ?2 AND valid_from > ?1",
            params![now, new_id],
        )?;
        Ok(())
    }

    pub fn memory_stats(&self) -> Result<MemoryStats> {
        let total: i64 = self
            .conn
            .query_row("SELECT count(*) FROM memories", [], |row| row.get(0))?;
        let live: i64 = self.conn.query_row(
            "SELECT count(*) FROM memories WHERE superseded_by IS NULL",
            [],
            |row| row.get(0),
        )?;
        let pinned: i64 = self.conn.query_row(
            "SELECT count(*) FROM memories WHERE pinned = 1",
            [],
            |row| row.get(0),
        )?;
        let mut by_scope = serde_json::Map::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT scope, count(*) FROM memories GROUP BY scope")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            for row in rows {
                let (scope, count) = row?;
                by_scope.insert(scope, serde_json::json!(count));
            }
        }
        let mut by_kind = serde_json::Map::new();
        {
            let mut stmt = self
                .conn
                .prepare("SELECT kind, count(*) FROM memories GROUP BY kind")?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })?;
            for row in rows {
                let (kind, count) = row?;
                by_kind.insert(kind, serde_json::json!(count));
            }
        }
        Ok(MemoryStats {
            total,
            live,
            pinned,
            by_scope: serde_json::Value::Object(by_scope),
            by_kind: serde_json::Value::Object(by_kind),
        })
    }

    /// Memories that are injected unconditionally: pinned first, then the most
    /// used, inside one scope window.
    pub fn pinned_memories(
        &self,
        project_path: Option<&str>,
        session_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemoryRecord>> {
        let limit = limit.clamp(1, MAX_PINNED) as i64;
        let mut stmt = self.conn.prepare(
            "SELECT id, scope, project_path, session_id, kind, title, body, tags, source,
                    confidence, pinned, use_count, created_at, updated_at, last_used_at,
                    valid_from, valid_until, superseded_by, layer, evidence_ids, proof_count, stale
               FROM memories
              WHERE pinned = 1 AND superseded_by IS NULL
                AND (scope = 'global'
                     OR (scope = 'project' AND project_path = ?1)
                     OR (scope = 'session' AND session_id = ?2))
              ORDER BY use_count DESC, created_at DESC
              LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![project_path, session_id, limit], row_to_memory)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// A raw fact that reports the same title more than once, after its
    /// content changed, means new facts landed underneath it. Any live
    /// consolidated row built from it must now say so (ADR 0426 section 4):
    /// `stale` is cleared only by the next consolidation pass, never here.
    fn mark_dependents_stale(&self, evidence_id: &str, now: i64) -> Result<usize> {
        let pattern = format!("%\"{}\"%", evidence_id.replace('"', ""));
        Ok(self.conn.execute(
            "UPDATE memories
                SET stale = 1, updated_at = ?1
              WHERE layer != 'raw'
                AND superseded_by IS NULL
                AND evidence_ids LIKE ?2",
            params![now, pattern],
        )?)
    }

    /// Explicitly mark one memory row as `stale`, then cascade the flag to
    /// every consolidated row that cites it as evidence (ADR 0426 s4: when a
    /// member of `evidence_ids` changes, the row depending on it must say so).
    /// Returns the number of dependent rows marked. `stale` is cleared only
    /// by the next consolidation pass, never here.
    pub fn mark_stale(&self, id: &str) -> Result<usize> {
        let now = now_ms();
        self.conn.execute(
            "UPDATE memories SET stale = 1, updated_at = ?2 WHERE id = ?1",
            params![id, now],
        )?;
        self.mark_dependents_stale(id, now)
    }

    /// Bump `use_count` for an explicit user read/get of a memory (the read
    /// path in §4a-2 of the recall-quality plan). Returns the number of rows
    /// actually updated so the caller can distinguish "marked" from "no such
    /// id". Deliberately distinct from `mark_injected`: injection proves a
    /// memory was *seen*, `use_count` is reserved for explicit user reads
    /// (§4a), so the two stay independent signals.
    pub fn mark_used(&self, ids: &[String]) -> Result<usize> {
        if ids.is_empty() {
            return Ok(0);
        }
        let now = now_ms();
        let mut updated = 0usize;
        for id in ids {
            updated += self.conn.execute(
                "UPDATE memories SET use_count = use_count + 1, last_used_at = ?1 WHERE id = ?2",
                params![now, id],
            )?;
        }
        Ok(updated)
    }

    /// Bump `injected_count` for memories that were actually placed into a
    /// prompt this session. Distinct from `mark_used`: injection proves a memory
    /// was *seen*, `use_count` is reserved for explicit user reads (§4a of the
    /// recall-quality plan), so the two stay independent signals.
    fn mark_injected(&self, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Ok(());
        }
        for id in ids {
            self.conn.execute(
                "UPDATE memories SET injected_count = injected_count + 1 WHERE id = ?1",
                params![id],
            )?;
        }
        Ok(())
    }

    /// Keep pinned memories inside `MAX_PINNED` by unpinning the least used.
    fn enforce_pinned_budget(&self) -> Result<()> {
        let count: i64 = self.conn.query_row(
            "SELECT count(*) FROM memories WHERE pinned = 1 AND superseded_by IS NULL",
            [],
            |row| row.get(0),
        )?;
        if count < MAX_PINNED as i64 {
            return Ok(());
        }
        self.conn.execute(
            "UPDATE memories SET pinned = 0
              WHERE id IN (
                SELECT id FROM memories WHERE pinned = 1 AND superseded_by IS NULL
                 ORDER BY use_count ASC, created_at ASC LIMIT 1
              )",
            [],
        )?;
        Ok(())
    }

    /// Rebuild the index row for one memory from its stored text.
    pub(crate) fn sync_fts_for(&self, id: &str) -> Result<()> {
        let row: Option<(i64, String, String, String)> = self
            .conn
            .query_row(
                "SELECT rowid, title, body, tags FROM memories WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        let Some((rowid, title, body, tags)) = row else {
            return Ok(());
        };
        self.conn
            .execute("DELETE FROM memories_fts WHERE rowid = ?1", params![rowid])?;
        let (title, body, tags) = index_row(&title, &body, &tags);
        self.conn.execute(
            "INSERT INTO memories_fts (rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)",
            params![rowid, title, body, tags],
        )?;
        Ok(())
    }
}

/// Bind a nullable text parameter.
fn optional_text(value: Option<&str>) -> Value {
    value.map_or(Value::Null, |text| Value::Text(text.to_string()))
}

/// The three columns the keyword index stores for one memory.
///
/// The trigram tokenizer indexes substrings of this text, so it is the raw title,
/// body and tags. Normalising CJK to one token per ideograph here — the pre-v30
/// scheme — would put a space inside every run and hide it from a substring
/// query.
fn index_row(title: &str, body: &str, tags_json: &str) -> (String, String, String) {
    let tags = serde_json::from_str::<Vec<String>>(tags_json)
        .unwrap_or_default()
        .join(" ");
    (title.to_string(), body.to_string(), tags)
}

/// Drop the keyword index, recreate it with the current DDL, and re-index every
/// stored memory.
///
/// Runs inside the caller's transaction (schema v29 -> v30). `memories` is only
/// read: the index is a copy, so a rebuild cannot lose a row or rewrite user
/// text. Superseded rows are indexed too, because the forget and supersede paths
/// delete index rows by `rowid` and an index that skipped them would carry
/// phantom delete targets; recall filters them out in SQL.
pub(crate) fn rebuild_memories_fts(conn: &Connection) -> Result<()> {
    // A stamp is not proof of shape: a fixture that dropped the memory tables
    // keeps its version, and the rebuild has to stay a no-op there.
    let has_memories: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memories')",
        [],
        |row| row.get(0),
    )?;
    if !has_memories {
        return Ok(());
    }
    conn.execute_batch("DROP TABLE IF EXISTS memories_fts;")?;
    conn.execute_batch(MEMORIES_FTS_DDL)?;
    let rows: Vec<(i64, String, String, String)> = {
        let mut stmt = conn.prepare("SELECT rowid, title, body, tags FROM memories")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let mut insert = conn
        .prepare("INSERT INTO memories_fts (rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)")?;
    for (rowid, title, body, tags) in rows {
        let (title, body, tags) = index_row(&title, &body, &tags);
        insert.execute(params![rowid, title, body, tags])?;
    }
    Ok(())
}

/// Longest title derived from a retired entry's first line. A title names a row
/// in the memory page and in a recall hit; a paragraph is a body.
const MAX_IMPORT_TITLE_CHARS: usize = 80;

/// Title derived from a retired entry: its first line, or the start of the entry
/// when the first line is blank. Clipped by characters, not bytes, so a Chinese
/// title is not cut mid-character.
fn entry_title(entry: &str) -> String {
    let first_line = entry.lines().next().unwrap_or("").trim();
    let source = if first_line.is_empty() {
        entry.trim()
    } else {
        first_line
    };
    let title: String = source.chars().take(MAX_IMPORT_TITLE_CHARS).collect();
    let title = title.trim().to_string();
    if title.is_empty() {
        entry.trim().chars().take(MAX_IMPORT_TITLE_CHARS).collect()
    } else {
        title
    }
}

/// Import the retired flat entry list into the store — the last reader of
/// `memory_entries` (ADR 0393, schema v31).
///
/// The table held what the agent had to say while `memories` held the structured
/// rows, and the two were never reconciled: this is the direction that copy now
/// runs, once, inside the transaction that drops the table. A `user`-target entry
/// describes the person, so `preference`; everything else is the agent's own note
/// and becomes `fact`.
///
/// `INSERT OR IGNORE` against the dedupe index is what makes a re-run harmless —
/// a row already imported (by an earlier launch, or by a previous attempt) is
/// skipped instead of duplicated. One bad row (NUL byte, oversized body) is
/// logged and skipped rather than aborting the migration: the alternative is a
/// database that cannot open because of one note.
pub(crate) fn import_retired_entries_tx(tx: &rusqlite::Transaction<'_>) -> Result<usize> {
    let rows: Vec<(String, String)> = {
        let mut stmt =
            tx.prepare("SELECT target, content FROM memory_entries ORDER BY target, ordinal")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    let now = now_ms();
    let mut insert = tx.prepare(
        "INSERT OR IGNORE INTO memories (
            id, scope, project_path, session_id, kind, title, body, tags, source,
            confidence, pinned, content_hash, use_count, created_at, updated_at,
            last_used_at, valid_from, valid_until, superseded_by
         ) VALUES (?1, 'global', NULL, NULL, ?2, ?3, ?4, '[]', 'import', 0.7, 0, ?5, 0, ?6, ?6, NULL, ?6, NULL, NULL)",
    )?;
    let mut inserted = 0usize;
    for (target, content) in rows {
        let text = content.trim();
        if text.is_empty() {
            continue;
        }
        if text.contains('\u{0}') || text.chars().count() > MAX_BODY_BYTES {
            tracing::warn!(target = %target, "skipped an entry the store cannot hold");
            continue;
        }
        let kind = if target == "user" {
            MemoryKind::Preference
        } else {
            MemoryKind::Fact
        };
        let title = entry_title(text);
        if title.is_empty() {
            continue;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let hash = content_hash(&title, text);
        // The dedupe index is no longer UNIQUE (a title's body is allowed to
        // change), so `INSERT OR IGNORE` has nothing to ignore: an entry the store
        // already holds has to be looked up and skipped here, or the upgrade
        // duplicates it.
        let already_stored: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM memories
                             WHERE content_hash = ?1
                               AND scope = 'global'
                               AND ifnull(project_path, '') = ''
                               AND ifnull(session_id, '') = '')",
            params![hash],
            |row| row.get(0),
        )?;
        if already_stored {
            continue;
        }
        let written = insert.execute(params![id, kind.as_str(), title, text, hash, now])?;
        if written == 0 {
            continue;
        }
        inserted += 1;
        let rowid: Option<i64> = tx
            .query_row(
                "SELECT rowid FROM memories WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(rowid) = rowid {
            let (title, body, tags) = index_row(&title, text, "[]");
            tx.execute(
                "INSERT INTO memories_fts (rowid, title, body, tags) VALUES (?1, ?2, ?3, ?4)",
                params![rowid, title, body, tags],
            )?;
        }
    }
    Ok(inserted)
}

pub(crate) fn row_to_memory(row: &rusqlite::Row<'_>) -> rusqlite::Result<MemoryRecord> {
    let scope: String = row.get(1)?;
    let kind: String = row.get(4)?;
    let tags: String = row.get(7)?;
    let source: String = row.get(8)?;
    let layer: String = row.get(18)?;
    let evidence_ids_json: Option<String> = row.get(19)?;
    let proof_count: i64 = row.get(20)?;
    let stale: i64 = row.get(21)?;
    Ok(MemoryRecord {
        id: row.get(0)?,
        scope: MemoryScope::parse(&scope).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, e.into())
        })?,
        project_path: row.get(2)?,
        session_id: row.get(3)?,
        kind: MemoryKind::parse(&kind).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, e.into())
        })?,
        title: row.get(5)?,
        body: row.get(6)?,
        tags: serde_json::from_str(&tags).unwrap_or_default(),
        source: MemorySource::parse(&source).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(8, rusqlite::types::Type::Text, e.into())
        })?,
        confidence: row.get(9)?,
        pinned: row.get::<_, i64>(10)? != 0,
        use_count: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        last_used_at: row.get(14)?,
        valid_from: row.get(15)?,
        valid_until: row.get(16)?,
        superseded_by: row.get(17)?,
        layer: MemoryLayer::parse(&layer).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(18, rusqlite::types::Type::Text, e.into())
        })?,
        evidence_ids: evidence_ids_json
            .as_deref()
            .and_then(|j| serde_json::from_str(j).ok())
            .unwrap_or_default(),
        proof_count,
        stale: stale != 0,
    })
}

#[cfg(test)]
#[path = "memory/consolidate_test.rs"]
mod consolidate_test;
#[cfg(test)]
mod tests;
