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
mod store;
mod tidy;
#[allow(unused_imports)] // Re-exported for test and downstream use
pub use consolidate::{
    consolidate_observations_to_mental_models, start_background_pass, ConsolidateOutcome,
    MentalModelOutcome, MAX_EVIDENCE, MAX_GROUPS, MENTAL_MODEL_INTERVAL, MENTAL_MODEL_THRESHOLD,
    MIN_EVIDENCE, RAW_OBSERVATION_INTERVAL,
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
/// terms are kept here and narrowed with `instr()`.
///
/// Terms are OR-ed, never AND-ed. A recall query is the user's whole message, so
/// AND-ing every token demands that a single memory repeat that entire message.
/// With CJK there is no whitespace to split on, which makes the whole sentence
/// one term that no memory contains verbatim — recall then degrades to "pinned
/// rows only" and every written memory stays invisible. Ranking (BM25, then
/// decayed confidence) picks the best partial match instead.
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
            let chars: Vec<char> = term.chars().collect();
            let has_cjk = chars.iter().any(|c| is_cjk(*c));
            // A whitespace-delimited token holding CJK is a whole sentence, not
            // a word. The string itself is a phrase no memory repeats verbatim,
            // so contribute its overlapping trigrams: those are exactly the
            // units the trigram index answers.
            if has_cjk && chars.len() > TRIGRAM_MIN_CHARS {
                for window in chars.windows(TRIGRAM_MIN_CHARS) {
                    let gram: String = window.iter().collect();
                    if !plan.indexed.contains(&gram) {
                        plan.indexed.push(gram);
                    }
                    if plan.len() >= MAX_RECALL_TERMS {
                        return plan;
                    }
                }
                continue;
            }
            // Function words add an OR branch that matches almost everything
            // while narrowing relevance to nothing.
            if !has_cjk && is_recall_stopword(&term) {
                continue;
            }
            let bucket = if chars.len() >= TRIGRAM_MIN_CHARS {
                &mut plan.indexed
            } else {
                &mut plan.short
            };
            if !bucket.contains(&term) {
                bucket.push(term);
            }
            if plan.len() >= MAX_RECALL_TERMS {
                break;
            }
        }
        plan
    }

    fn len(&self) -> usize {
        self.indexed.len() + self.short.len()
    }

    fn is_empty(&self) -> bool {
        self.indexed.is_empty() && self.short.is_empty()
    }

    /// The MATCH expression for the indexable terms: each quoted and OR-ed, so a
    /// memory matching any part of the message is a candidate and ranking
    /// decides the order. FTS5 operators a user types (`*`, `-`, `:`, `OR`) are
    /// inert inside the quotes.
    fn match_expression(&self) -> String {
        self.indexed
            .iter()
            .map(|term| format!("\"{term}\""))
            .collect::<Vec<_>>()
            .join(" OR ")
    }
}

/// Function words that would only widen a recall query without narrowing it to
/// anything relevant. CJK tokens are never tested: they carry no such list and
/// are already reduced to trigrams.
fn is_recall_stopword(term: &str) -> bool {
    const STOPWORDS: &[&str] = &[
        "about", "after", "again", "all", "also", "and", "any", "are", "because", "been",
        "before", "being", "but", "can", "could", "did", "does", "doing", "done", "for",
        "from", "get", "got", "had", "has", "have", "help", "her", "here", "him", "his",
        "how", "into", "its", "just", "like", "make", "may", "need", "not", "now", "our",
        "out", "please", "should", "some", "than", "that", "the", "their", "them", "then",
        "there", "these", "they", "this", "those", "use", "used", "using", "want", "was",
        "were", "what", "when", "where", "which", "who", "why", "will", "with", "would",
        "you", "your",
        // Two-letter words never reach the index, so dropping them only removes
        // `instr()` branches that would match almost every row.
        "an", "as", "at", "be", "by", "do", "he", "if", "in", "is", "it", "me", "my",
        "no", "of", "on", "or", "so", "to", "up", "us", "we",
    ];
    let lower = term.to_ascii_lowercase();
    STOPWORDS.contains(&lower.as_str())
}

/// Dedupe key: identical title+body writes the same hash regardless of scope.
pub fn content_hash(title: &str, body: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(title.trim().as_bytes());
    hasher.update(b"\n");
    hasher.update(body.trim().as_bytes());
    hex::encode(hasher.finalize())
}

/// Half-life, in days, for a memory's ranking score (ADR 0426 §4). A row that
/// has not been used for 30 days ranks at half the confidence it started with.
const RECALL_HALF_LIFE_DAYS: f64 = 30.0;

const MS_PER_DAY: f64 = 86_400_000.0;

/// Confidence discounted by how long the row has gone unused.
///
/// `pinned` rows are exempt: pinning is an explicit "keep this at the top"
/// instruction, and a decay curve would quietly undo it. Otherwise the clock
/// starts at the last explicit use, falling back to when the row was written.
pub(crate) fn decayed_confidence(
    confidence: f64,
    pinned: bool,
    last_used_at: Option<i64>,
    created_at: i64,
    now: i64,
) -> f64 {
    if pinned {
        return confidence;
    }
    let anchor = last_used_at.unwrap_or(created_at);
    let age_days = ((now - anchor) as f64 / MS_PER_DAY).max(0.0);
    confidence * 2f64.powf(-age_days / RECALL_HALF_LIFE_DAYS)
}

impl Database {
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
    #[allow(dead_code)] // used by the consolidation tests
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
        let now = now_ms();
        for id in ids {
            self.conn.execute(
                "UPDATE memories \
                    SET injected_count = injected_count + 1, last_injected_at = ?2 \
                  WHERE id = ?1",
                params![id, now],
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
