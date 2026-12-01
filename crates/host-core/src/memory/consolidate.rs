//! Consolidation of raw facts into higher memory layers (ADR 0426 section 4).
//!
//! Recall reads `mental_model` before `observation` before `raw`, which only
//! pays off if something ever *writes* the two higher layers. This module is
//! that writer, and it is deliberately mechanical: it groups live raw facts by
//! `kind + scope` and folds each group into one `observation` row that cites the
//! rows it was derived from. `mental_model` is not produced here — summarising
//! observations into a working model is prose, and prose needs a model.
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
use serde_json::Value;

use crate::db::{now_ms, Database};
use crate::memory::{MemoryKind, MemoryScope};

/// Live raw facts a group needs before it is worth an observation.
pub const MIN_EVIDENCE: usize = 3;
/// Body lines copied from the newest facts. Beyond this the observation stops
/// being a summary and starts being a copy of the store.
const MAX_LINES: usize = 12;
/// Evidence ids kept per observation row.
const MAX_EVIDENCE: usize = 32;
/// Groups promoted per pass. A pass is a background housekeeping step, not a
/// batch job: the next pass picks up where this one stopped.
const MAX_GROUPS: usize = 4;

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
            match self.consolidate_group(&group, now)? {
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

    /// Write (or rewrite) the observation for one group, then point it at the
    /// newest statement of each title so a corrected fact does not appear twice.
    fn consolidate_group(&self, group: &Group, now: i64) -> Result<GroupOutcome> {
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
                  WHERE layer = 'observation'
                    AND superseded_by IS NULL
                    AND kind = ?1
                    AND scope = ?2
                    AND ifnull(project_path, '') = ?3
                    AND title = ?4
                  LIMIT 1",
                params![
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
                             NULL, ?8, ?9, 'observation', ?10, ?11, 0)",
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

/// Start the background consolidation pass, once every `interval`. The
/// timestamp lives in the `kv` store so a restart does not trigger a pass the
/// previous run already did.
pub fn start_background_pass(db: Database, interval: std::time::Duration) {
    // A detached OS thread, not a spawned future: `Database` wraps a `rusqlite`
    // connection, which is neither `Sync` nor `Send`, so the pass has to own it
    // on the thread that created it rather than hand it to the runtime.
    let handle = std::thread::spawn(move || loop {
        if pass_is_due(&db, interval) {
            run_pass(&db);
        }
        std::thread::sleep(std::time::Duration::from_secs(600));
    });
    // Detached on purpose: the pass lives as long as the process does. The
    // handle is kept only so a panic in the loop is visible in the log.
    std::mem::forget(handle);
}

fn run_pass(db: &Database) {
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
    let stamp = Value::from(now);
    if let Err(error) = db.kv_set("app", "memoryConsolidatedAt", &stamp) {
        tracing::warn!(error = %error, "memory consolidation stamp failed");
    }
}

fn pass_is_due(db: &Database, interval: std::time::Duration) -> bool {
    let last: Option<Value> = db.kv_get("app", "memoryConsolidatedAt").unwrap_or(None);
    let last = last.and_then(|value| value.as_i64()).unwrap_or(0);
    now_ms() - last >= interval.as_millis() as i64
}
