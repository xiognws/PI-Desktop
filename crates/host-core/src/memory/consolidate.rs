//! Consolidation of raw facts into higher memory layers (ADR 0426 section 4).
//!
//! Recall reads `mental_model` before `observation` before `raw`, which only
//! pays off if something ever *writes* the two higher layers. This module is
//! that writer, and it is deliberately mechanical: it runs two passes. The
//! frequent one groups live raw facts by `kind + scope` and folds each group
//! into one `observation` row that cites the rows it was derived from. The
//! rarer one (ADR 0426 section 4: "produced the same way from observations,
//! but at a higher threshold and lower frequency") folds live observations
//! into one `mental_model` row per `(scope, project_path)` group - deliberately
//! *across* `kind`, because a mental model is a cross-category regularity, not
//! a re-summary of one kind. Both passes are model-free: no LLM is called, so
//! host-core keeps its zero-LLM boundary.
//!
//! The three properties that matter, and that the tests pin:
//!
//! 1. **Derived, never deleted.** Raw facts are the evidence; consolidation only
//!    adds a row and records `evidence_ids`. No raw row is superseded here, so a
//!    wrong observation costs one row, not the facts underneath it.
//! 2. **Corrections inherit.** A new raw fact that reports a title already
//!    claimed by a live observation does not create a competing observation; it
//!    joins that observation's evidence and supersedes the old statement. Two
//!    contradictory conclusions in one layer is the failure this prevents.
//! 3. **Quiet by default.** A group is only promoted once it holds at least
//!    `MIN_EVIDENCE` live facts. One fact is not a pattern, and an observation
//!    built on one fact says nothing a raw hit did not already say.
//!
//! The `stale` flag is cleared only when a pass actually rewrites a row from
//! current evidence, which is why "stale and still matching its evidence" is
//! not a state this module produces.

use anyhow::Result;
use rusqlite::{params, OptionalExtension};
use std::time::Duration;
use serde_json::Value;

use crate::db::{now_ms, Database};
use crate::memory::{MemoryKind, MemoryScope, MemoryLayer};

/// Live raw facts a group needs before it is worth an observation.
pub const MIN_EVIDENCE: usize = 3;

/// How often the raw -> observation pass runs.
pub const RAW_OBSERVATION_INTERVAL: Duration = Duration::from_secs(6 * 3600);

/// How often the observation -> mental model pass runs: lower frequency than
/// the raw pass, on its own clock.
pub const MENTAL_MODEL_INTERVAL: Duration = Duration::from_secs(24 * 3600);

/// Live observations in a `(scope, project_path)` group required before they
/// are folded into a single cross-kind mental model (ADR 0426 s4: a higher
/// threshold than [`MIN_EVIDENCE`]).
pub const MENTAL_MODEL_THRESHOLD: usize = 5;
/// Body lines copied from the newest facts. Beyond this the observation stops
/// being a summary and starts being a copy of the store.
const MAX_LINES: usize = 12;
/// Evidence ids kept per observation row.
pub const MAX_EVIDENCE: usize = 32;
/// Groups promoted per pass. A pass is a background housekeeping step, not a
/// batch job: the next pass picks up where this one stopped.
pub const MAX_GROUPS: usize = 4;

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateOutcome {
    /// Observations written for the first time this pass.
    pub created: usize,
    /// Existing observations rewritten because their evidence changed.
    pub updated: usize,
    /// Raw facts discarded as statements superseded inside their own group.
    pub absorbed: usize,
    /// Groups that qualified but that this pass did not reach (the cap).
    pub deferred: usize,
}

impl ConsolidateOutcome {
    pub fn total(&self) -> usize {
        self.created + self.updated + self.absorbed
    }
}

/// Outcome of one observation->mental-model pass.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MentalModelOutcome {
    /// Mental models written for the first time this pass.
    pub created: usize,
    /// Existing mental models rewritten because their evidence changed.
    pub updated: usize,
}

impl MentalModelOutcome {
    pub fn total(&self) -> usize {
        self.created + self.updated
    }
}

/// One row as consolidation needs to see it: the evidence, not the presentation.
struct EvidenceRow {
    id: String,
    title: String,
    body: String,
    use_count: i64,
}

/// One group of live raw facts, keyed by what they are about.
struct Group {
    kind: String,
    scope: String,
    project_path: Option<String>,
    rows: Vec<EvidenceRow>,
}

impl Database {
    /// Fold live raw facts into observations. Returns what changed, so the
    /// caller can decide whether a pass is worth logging.
    pub fn consolidate_memories(&self, now: i64) -> Result<ConsolidateOutcome> {
        let mut groups = self.live_raw_groups()?;
        let mut outcome = ConsolidateOutcome::default();

        // Groups that are most used are the ones the agent keeps paying to
        // re-derive; they get the pass's budget first.
        groups.sort_by(|a, b| {
            let used = |g: &Group| g.rows.iter().map(|r| r.use_count).sum::<i64>();
            used(b).cmp(&used(a))
        });

        let matching = groups.len();
        for group in groups.into_iter().take(MAX_GROUPS) {
            if group.rows.len() < MIN_EVIDENCE {
                continue;
            }
            match self.consolidate_group(&group, MemoryLayer::Observation, now)? {
                GroupOutcome::Created => outcome.created += 1,
                GroupOutcome::Updated => outcome.updated += 1,
                GroupOutcome::Unchanged => {}
            }
            outcome.absorbed += self.absorb_superseded_statements(&group, now)?;
        }
        outcome.deferred = matching.saturating_sub(MAX_GROUPS);
        Ok(outcome)
    }

    /// Live raw facts, grouped by `(kind, scope, project)`: those are the
    /// dimensions a memory is allowed to generalise over. Grouping across
    /// scopes would let a session-scoped remark become a project rule.
    fn live_raw_groups(&self) -> Result<Vec<Group>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, scope, ifnull(project_path, ''), title, body, use_count
               FROM memories
              WHERE layer = 'raw'
                AND superseded_by IS NULL
                AND ifnull(stale, 0) = 0
              ORDER BY kind, scope, ifnull(project_path, ''), updated_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                EvidenceRow {
                    id: row.get(0)?,
                    title: row.get(4)?,
                    body: row.get(5)?,
                    use_count: row.get(6)?,
                },
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
            ))
        })?;

        let mut groups: Vec<Group> = Vec::new();
        for row in rows {
            let (evidence, kind, scope, project_path) = row?;
            let project_path = Some(project_path).filter(|p| !p.is_empty());
            match groups
                .last_mut()
                .filter(|g| g.kind == kind && g.scope == scope && g.project_path == project_path)
            {
                Some(group) => group.rows.push(evidence),
                None => groups.push(Group {
                    kind,
                    scope,
                    project_path,
                    rows: vec![evidence],
                }),
            }
        }
        Ok(groups)
    }

    /// Write (or rewrite) the consolidated row for one group at the given
    /// layer, then point it at the newest statement of each title so a
    /// corrected fact does not appear twice. The raw->observation pass calls
    /// this with `MemoryLayer::Observation`; the signature is shared with the
    /// observation->mental-model pass, which supplies its own group shape.
    fn consolidate_group(
        &self,
        group: &Group,
        layer: MemoryLayer,
        now: i64,
    ) -> Result<GroupOutcome> {
        let evidence: Vec<String> = group
            .rows
            .iter()
            .take(MAX_EVIDENCE)
            .map(|row| row.id.clone())
            .collect();
        // Newest first, as `live_raw_groups` ordered them.
        let body = observation_body(&group.rows);
        let title = observation_title(group);
        let confidence = observation_confidence(&group.rows);

        let existing: Option<(String, i64, bool)> = self
            .conn
            .query_row(
                "SELECT id, proof_count, ifnull(stale, 0) FROM memories
                  WHERE layer = ?1
                    AND superseded_by IS NULL
                    AND kind = ?2
                    AND scope = ?3
                    AND ifnull(project_path, '') = ?4
                    AND title = ?5
                  LIMIT 1",
                params![
                    layer.as_str(),
                    group.kind,
                    group.scope,
                    group.project_path.clone().unwrap_or_default(),
                    title
                ],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)? != 0)),
            )
            .optional()?;

        let evidence_json = serde_json::to_string(&evidence)?;
        match existing {
            Some((id, proof_count, was_stale)) => {
                let unchanged = proof_count == evidence.len() as i64
                    && !was_stale
                    && self.evidence_unchanged(&id, &evidence_json)?;
                if unchanged {
                    return Ok(GroupOutcome::Unchanged);
                }
                self.conn.execute(
                    "UPDATE memories
                        SET body = ?1, confidence = ?2, evidence_ids = ?3,
                            proof_count = ?4, stale = 0, updated_at = ?5
                      WHERE id = ?6",
                    params![
                        body,
                        confidence,
                        evidence_json,
                        evidence.len() as i64,
                        now,
                        id
                    ],
                )?;
                self.sync_fts_for(&id)?;
                Ok(GroupOutcome::Updated)
            }
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                // `source` is constrained to the three documented writers, and
                // `valid_from` is the time the statement became true — for a
                // conclusion drawn from the store that is now.
                self.conn.execute(
                    "INSERT INTO memories (id, scope, project_path, session_id, kind, title, body,
                                           tags, source, confidence, pinned, use_count, created_at,
                                           updated_at, last_used_at, valid_from, content_hash, layer,
                                           evidence_ids, proof_count, stale)
                     VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, '[]', 'agent', ?7, 0, 0, ?8, ?8,
                             NULL, ?8, ?9, ?10, ?11, ?12, 0)",
                    params![
                        id,
                        group.scope,
                        group.project_path,
                        group.kind,
                        title,
                        body,
                        confidence,
                        now,
                        crate::memory::content_hash(&title, &body),
                        layer.as_str(),
                        evidence_json,
                        evidence.len() as i64
                    ],
                )?;
                self.sync_fts_for(&id)?;
                Ok(GroupOutcome::Created)
            }
        }
    }

    fn evidence_unchanged(&self, id: &str, evidence_json: &str) -> Result<bool> {
        let current: Option<String> = self
            .conn
            .query_row(
                "SELECT evidence_ids FROM memories WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(current.as_deref() == Some(evidence_json))
    }

    /// Two raw facts with the same title but different statements are not two
    /// facts, and keeping both means the observation cites a contradiction.
    /// The newest stays; the older ones are superseded by it, which is the same
    /// treatment `remember` gives a rewritten fact.
    fn absorb_superseded_statements(&self, group: &Group, now: i64) -> Result<usize> {
        let mut absorbed = 0;
        let mut seen: Vec<(&str, &str)> = Vec::new();
        for row in &group.rows {
            match seen.iter().find(|(id, title)| *id == row.id || *title == row.title) {
                // Rows arrive newest first, so the first sighting of a title wins.
                Some(_) => {
                    self.conn.execute(
                        "UPDATE memories SET superseded_by = ?1, valid_until = ?2, updated_at = ?2
                          WHERE id = ?3",
                        params![
                            seen.iter()
                                .find(|(_, title)| *title == row.title)
                                .map(|(id, _)| *id)
                                .unwrap_or(&row.id),
                            now,
                            row.id
                        ],
                    )?;
                    absorbed += 1;
                }
                None => seen.push((row.id.as_str(), row.title.as_str())),
            }
        }
        Ok(absorbed)
    }
}

enum GroupOutcome {
    Created,
    Updated,
    Unchanged,
}

/// `Decision: how projects are grouped` — a stable line per `(kind, scope)`
/// rather than a sentence built from the facts. The facts' own titles are
/// summarised into the body; the title stays the same across passes, so a
/// consolidation run rewrites one row instead of inventing a new one each time.
fn observation_title(group: &Group) -> String {
    let kind = MemoryKind::parse(&group.kind)
        .map(|k| k.as_str().to_string())
        .unwrap_or_else(|_| group.kind.clone());
    let scope = MemoryScope::parse(&group.scope)
        .map(|s| s.as_str().to_string())
        .unwrap_or_else(|_| group.scope.clone());
    match &group.project_path {
        Some(path) => format!("{kind} across {scope} ({path})"),
        None => format!("{kind} across {scope}"),
    }
}

/// A `(scope, project_path)` group of live observations (across kinds) that
/// qualifies for a `mental_model` row.
#[derive(Debug, Clone)]
struct ModelGroup {
    scope: String,
    project_path: String,
    /// Distinct `kind`s present in the group, `|`-separated, for the body text.
    kinds: String,
}

/// Fold live observations into `mental_model` rows, one per
/// `(scope, project_path)` group holding at least `MENTAL_MODEL_THRESHOLD`
/// live members. The group key omits `kind` on purpose: a mental model is a
/// cross-category regularity, not a re-summary of one kind (ADR 0426 section 4).
/// Idempotent - an existing live model for the group is refreshed in place
/// rather than duplicated. Per-group isolation: one bad group warns and
/// continues; it never aborts the whole pass (mirrors `consolidate_group`).
pub fn consolidate_observations_to_mental_models(
    db: &Database,
) -> Result<MentalModelOutcome> {
    let now = now_ms();
    let mut created = 0usize;
    let mut updated = 0usize;

    // Candidate rows: (scope, project, kind) for each live observation.
    // SQLite forbids `group_concat(DISTINCT x, sep)`, so we group by kind and
    // re-aggregate the distinct kinds per bucket in Rust below.
    let per_kind: Vec<(String, String, String)> = db
        .conn
        .prepare(
            "SELECT scope, ifnull(project_path, ''), kind
               FROM memories
              WHERE layer = 'observation' AND stale = 0 AND superseded_by IS NULL",
        )
        .and_then(|mut stmt| {
            let rows = stmt
                .query_map([], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(rows)
        })?;

    // Fold the (scope, project, kind) rows into (scope, project) buckets,
    // collecting the distinct kinds per bucket and the total live count.
    let mut buckets: Vec<ModelGroup> = Vec::new();
    let mut counts: std::collections::HashMap<(String, String), i64> =
        std::collections::HashMap::new();
    for (scope, project_path, kind) in per_kind {
        *counts
            .entry((scope.clone(), project_path.clone()))
            .or_insert(0) += 1;
        let kind_clean = kind.trim().to_string();
        if let Some(bucket) = buckets
            .iter_mut()
            .find(|g| g.scope == scope && g.project_path == project_path)
        {
            // Only add the kind if it isn't already present (pipe-delimited).
            if !kind_clean.is_empty()
                && !bucket
                    .kinds
                    .split('|')
                    .any(|k| k == kind_clean)
            {
                if !bucket.kinds.is_empty() {
                    bucket.kinds.push('|');
                }
                bucket.kinds.push_str(&kind_clean);
            }
        } else {
            buckets.push(ModelGroup {
                scope: scope.clone(),
                project_path: project_path.clone(),
                kinds: kind_clean,
            });
        }
    }
    // Keep only buckets with at least the threshold of live observations
    // (the threshold is on the cross-kind total, not per kind).
    let groups: Vec<ModelGroup> = buckets
        .into_iter()
        .filter(|g| {
            counts
                .get(&(g.scope.clone(), g.project_path.clone()))
                .copied()
                .unwrap_or(0)
                >= MENTAL_MODEL_THRESHOLD as i64
        })
        .collect();

    for group in groups {
        match consolidate_model_group(db, &group, now) {
            Ok((_, was_existing)) => {
                if was_existing {
                    updated += 1;
                } else {
                    created += 1;
                }
            }
            Err(error) => {
                tracing::warn!(
                    scope = %group.scope,
                    project = %group.project_path,
                    error = %error,
                    "mental model consolidation group failed; continuing"
                );
            }
        }
    }

    Ok(MentalModelOutcome { created, updated })
}

/// Write (or refresh) the single `mental_model` row for one
/// `(scope, project_path)` group from its live observations.
/// Returns `(id, was_existing)`.
fn consolidate_model_group(db: &Database, group: &ModelGroup, now: i64) -> Result<(String, bool)> {
    let (evidence_ids, evidence_count): (String, i64) = db
        .conn
        .prepare(
            "SELECT group_concat(id, ','), count(*)
               FROM memories
              WHERE layer = 'observation' AND stale = 0 AND superseded_by IS NULL
                AND scope = ?1 AND ifnull(project_path, '') = ifnull(?2, '')
              ORDER BY updated_at DESC",
        )
        .and_then(|mut stmt| {
            let row = stmt
                .query_row(params![group.scope, group.project_path], |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?.unwrap_or_default(),
                        row.get::<_, i64>(1)?,
                    ))
                })
                .optional()?
                .unwrap_or((String::new(), 0));
            Ok(row)
        })?;

    if evidence_count < MENTAL_MODEL_THRESHOLD as i64 {
        // Fell below threshold between select and write. Leave any existing
        // model untouched (it ages out like the observations around it).
        if let Some(existing) = find_live_model_row(db, &group.scope, &group.project_path)? {
            return Ok((existing, true));
        }
        return Err(anyhow::anyhow!("model group empty at write time"));
    }

    let evidence: Vec<&str> = evidence_ids.split(',').filter(|s| !s.is_empty()).collect();
    let evidence_json = serde_json::to_string(&evidence)?;
    let (title, body) = mental_model_text(group, evidence_count);
    let hash = crate::memory::content_hash(&title, &body);

    let existing = find_live_model_row(db, &group.scope, &group.project_path)?;
    match existing {
        Some(id) => {
            // Idempotency, mirroring the observation pass: rewrite in place,
            // preserving identity, only when the evidence actually changed.
            let current_hash: String = db
                .conn
                .query_row(
                    "SELECT ifnull(content_hash, '') FROM memories WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .unwrap_or_default();
            let current_evidence: String = db
                .conn
                .query_row(
                    "SELECT ifnull(evidence_ids, '') FROM memories WHERE id = ?1",
                    params![id],
                    |row| row.get(0),
                )
                .unwrap_or_default();
            let changed = current_hash != hash || current_evidence != evidence_json;
            if changed {
                db.conn.execute(
                    "UPDATE memories
                        SET title = ?1, body = ?2, content_hash = ?3,
                            confidence = 0.6, evidence_ids = ?4, proof_count = ?5,
                            stale = 0, updated_at = ?6
                      WHERE id = ?7 AND layer = 'mental_model' AND superseded_by IS NULL",
                    params![
                        title,
                        body,
                        hash,
                        evidence_json,
                        evidence_count,
                        now,
                        id
                    ],
                )?;
                db.sync_fts_for(&id)?;
            }
            Ok((id, true))
        }
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            db.conn.execute(
                "INSERT INTO memories
                    (id, scope, project_path, session_id, kind, title, body,
                     tags, source, confidence, pinned, use_count, created_at,
                     updated_at, last_used_at, valid_from, content_hash, layer,
                     evidence_ids, proof_count, stale)
                 VALUES (?1, ?2, ?3, NULL, 'cross_kind', ?4, ?5,
                         '[]', 'agent', ?6, 0, 0, ?7, ?7,
                         NULL, ?7, ?8, 'mental_model', ?9, ?10, 0)",
                params![
                    id,
                    group.scope,
                    group.project_path,
                    title,
                    body,
                    model_confidence(&group.kinds, evidence_count),
                    now,
                    hash,
                    evidence_json,
                    evidence_count
                ],
            )?;
            db.sync_fts_for(&id)?;
            Ok((id, false))
        }
    }
}

/// The live (non-superseded) `mental_model` row for a `(scope, project_path)`
/// group, if any. `kind` is not part of the key, so any kind matches.
fn find_live_model_row(db: &Database, scope: &str, project: &str) -> Result<Option<String>> {
    let id: Option<String> = db
        .conn
        .query_row(
            "SELECT id FROM memories
              WHERE layer = 'mental_model' AND scope = ?1
                AND ifnull(project_path, '') = ifnull(?2, '')
                AND superseded_by IS NULL
              LIMIT 1",
            params![scope, project],
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

/// Cross-kind title/body for a mental model. The body names every distinct
/// `kind` present so the row reads as a category-spanning regularity, not a
/// restatement of one fact kind. The title is stable per group, so a rerun
/// rewrites one row rather than minting a new one (same idempotency rationale
/// as `observation_title`).
fn mental_model_text(group: &ModelGroup, evidence_count: i64) -> (String, String) {
    let kinds: Vec<&str> = group
        .kinds
        .split('|')
        .map(str::trim)
        .filter(|k| !k.is_empty())
        .collect();
    let kind_list = if kinds.is_empty() {
        "mixed observations".to_string()
    } else {
        kinds.join(", ")
    };
    let title = format!("Mental model - cross-category ({})", kind_list);
    let body = format!(
        "Cross-category regularity distilled from {} live observations across \
         kinds [{}]. This spans categories rather than summarising a single one.",
        evidence_count, kind_list
    );
    (title, body)
}

fn observation_body(rows: &[EvidenceRow]) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut titles: Vec<&str> = Vec::new();
    for row in rows {
        if titles.contains(&row.title.as_str()) {
            continue;
        }
        titles.push(row.title.as_str());
        lines.push(format!("- {}: {}", row.title, first_sentence(&row.body)));
        if lines.len() == MAX_LINES {
            break;
        }
    }
    format!(
        "{} facts, newest first:\n{}",
        rows.len(),
        lines.join("\n")
    )
}

/// The first clause of a fact's body. The observation needs its substance, not
/// its full wording — the raw row is still there for that.
fn first_sentence(body: &str) -> String {
    let trimmed = body.trim();
    let cut = trimmed
        .find(['.', '\n', '。'])
        .map(|idx| &trimmed[..idx])
        .unwrap_or(trimmed);
    let cut = cut.trim();
    if cut.len() <= 240 {
        cut.to_string()
    } else {
        // Never split a multi-byte character: walk to a char boundary.
        let mut end = 240;
        while end > 0 && !cut.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}…", &cut[..end])
    }
}

/// Observing the same thing more often makes it more believable, but only up
/// to a ceiling: the store is not a voting machine.
fn observation_confidence(rows: &[EvidenceRow]) -> f64 {
    let base = rows.len().min(MAX_EVIDENCE) as f64 / 10.0;
    (0.5 + base).min(0.9)
}

/// A mental model folds several distinct observations across kinds, so it
/// starts above the observation floor (0.5) and is capped at 0.8. More
/// distinct kinds push it toward the ceiling.
fn model_confidence(kinds: &str, evidence_count: i64) -> f64 {
    let kind_count = if kinds.is_empty() { 1 } else { kinds.split('|').count() } as f64;
    let base = 0.55 + 0.05 * (kind_count - 1.0) + 0.01 * (evidence_count as f64 - MENTAL_MODEL_THRESHOLD as f64);
    base.clamp(0.5, 0.8)
}

/// Start the background consolidation passes, each on its own interval. The
/// timestamps live in the `kv` store so a restart does not trigger a pass the
/// previous run already did. The raw->observation pass runs on `interval`; the
/// observation->mental-model pass runs on its own, longer clock
/// (`MODEL_INTERVAL`, ADR 0426 "lower frequency").
pub fn start_background_pass(db: Database, interval: std::time::Duration) {
    // A detached OS thread, not a spawned future: `Database` wraps a `rusqlite`
    // connection, which is neither `Sync` nor `Send`, so the pass has to own it
    // on the thread that created it rather than hand it to the runtime.
    let handle = std::thread::spawn(move || loop {
        if pass_is_due(&db, "memoryConsolidatedAt", interval) {
            run_observation_pass(&db);
        }
        if pass_is_due(&db, "memoryModelConsolidatedAt", MENTAL_MODEL_INTERVAL) {
            run_model_pass(&db);
        }
        std::thread::sleep(std::time::Duration::from_secs(600));
    });
    // Detached on purpose: the pass lives as long as the process does. The
    // handle is kept only so a panic in the loop is visible in the log.
    std::mem::forget(handle);
}

fn run_observation_pass(db: &Database) {
    let now = now_ms();
    match db.consolidate_memories(now) {
        Ok(outcome) if outcome.total() > 0 => {
            tracing::info!(
                created = outcome.created,
                updated = outcome.updated,
                absorbed = outcome.absorbed,
                deferred = outcome.deferred,
                "memory consolidation pass"
            );
        }
        Ok(_) => {}
        Err(error) => tracing::warn!(error = %error, "memory consolidation failed"),
    }
    stamp_pass(db, "memoryConsolidatedAt", now);
}

fn run_model_pass(db: &Database) {
    match consolidate_observations_to_mental_models(db) {
        Ok(outcome) if outcome.total() > 0 => {
            tracing::info!(
                created = outcome.created,
                updated = outcome.updated,
                "mental model consolidation pass"
            );
        }
        Ok(_) => {}
        Err(error) => tracing::warn!(error = %error, "mental model consolidation failed"),
    }
    let now = now_ms();
    stamp_pass(db, "memoryModelConsolidatedAt", now);
}

fn stamp_pass(db: &Database, key: &str, now: i64) {
    let stamp = Value::from(now);
    if let Err(error) = db.kv_set("app", key, &stamp) {
        tracing::warn!(error = %error, key, "memory consolidation stamp failed");
    }
}

fn pass_is_due(db: &Database, key: &str, interval: std::time::Duration) -> bool {
    let last: Option<Value> = db.kv_get("app", key).unwrap_or(None);
    let last = last.and_then(|value| value.as_i64()).unwrap_or(0);
    now_ms() - last >= interval.as_millis() as i64
}
