//! Retention for the durable memory store (ADR 0371, stage 2b).
//!
//! Three rules, all explainable to a user staring at their memory list:
//!
//! 1. **Expiry** — a memory that was never recalled, carries low confidence,
//!    is not pinned, and has not been touched for a long time is removed.
//!    "Never recalled" is the important half: a memory the agent keeps using
//!    survives no matter how old it is.
//! 2. **Supersede** — when several live memories share the same scope, kind
//!    and exact title (regardless of whether their content differs), only the
//!    most recently updated one stays live; every older sibling is marked
//!    `superseded_by` to point at it. Content never changes here: supersede
//!    only closes history, it never deletes.
//! 3. **Overflow** — above a hard cap on live rows the least valuable memories
//!    go first (`pinned`, then `use_count`, then `confidence`, then age).
//!    Pinned memories are never removed by either rule.
//!
//! Superseded rows are exempt: they are the history of a memory that replaced
//! them, and `forget` is the only thing that removes history.

use anyhow::Result;
use rusqlite::params;

use crate::db::{now_ms, Database};

const DAY_MS: i64 = 24 * 3600 * 1000;

/// Retention policy. Defaults are deliberately conservative; a user who never
/// opens the memory panel should not lose a memory they would miss.
#[derive(Debug, Clone)]
pub struct TidyPolicy {
    /// Age after which an unused, low-confidence memory expires.
    pub max_age_ms: i64,
    /// Confidence below which an unused memory may expire.
    pub min_confidence: f64,
    /// Hard cap on live memories; the least valuable are removed beyond it.
    pub max_live: usize,
    /// When false, only the overflow rule runs.
    pub expire: bool,
    /// When false, the supersede rule is skipped entirely.
    pub supersede: bool,
}

impl Default for TidyPolicy {
    fn default() -> Self {
        Self {
            max_age_ms: 90 * DAY_MS,
            min_confidence: 0.4,
            max_live: 50_000,
            expire: true,
            supersede: true,
        }
    }
}

#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TidyOutcome {
    /// Removed because they were never recalled, low confidence, and long idle.
    pub expired: usize,
    /// Removed because the live store exceeded its cap.
    pub overflow: usize,
    /// Marked as replaced by a newer memory with the same scope, kind and title.
    pub superseded: usize,
}

impl TidyOutcome {
    pub fn total(&self) -> usize {
        self.expired + self.overflow
    }
}

impl Database {
    /// Apply the retention policy. Returns how many rows were removed; every
    /// removal also drops the matching FTS row.
    pub fn tidy_memories(&self, policy: &TidyPolicy) -> Result<TidyOutcome> {
        let now = now_ms();
        let mut outcome = TidyOutcome::default();

        if policy.expire {
            let cutoff = now - policy.max_age_ms.max(0);
            let ids = self.collect_ids(
                "SELECT rowid FROM memories
                  WHERE pinned = 0
                    AND superseded_by IS NULL
                    AND use_count = 0
                    AND confidence < ?1
                    AND created_at < ?2
                  LIMIT 5000",
                params![policy.min_confidence, cutoff],
            )?;
            outcome.expired = self.delete_rowids(&ids)?;
        }

        if policy.supersede {
            outcome.superseded = self.supersede_same_title_rows()?;
        }

        let live: i64 = self.conn.query_row(
            "SELECT count(*) FROM memories WHERE superseded_by IS NULL",
            [],
            |row| row.get(0),
        )?;
        // Pinned rows are excluded from the overflow query below, so the cap
        // applies to unpinned rows only and needs no pinned floor.
        let cap = policy.max_live.max(1) as i64;
        if live > cap {
            let excess = live - cap;
            let now = now_ms();
            // Rank by the same decayed confidence recall uses, so a row is
            // never "too decayed to surface" yet "good enough to keep".
            let mut candidates: Vec<(i64, f64, i64, i64)> = {
                let mut stmt = self.conn.prepare(
                    "SELECT rowid, confidence, use_count, created_at, last_used_at
                       FROM memories
                      WHERE pinned = 0 AND superseded_by IS NULL",
                )?;
                let rows = stmt.query_map([], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, f64>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                    ))
                })?;
                rows.map(|r| {
                    r.map(|(id, conf, uses, created, last_used)| {
                        (
                            id,
                            crate::memory::decayed_confidence(conf, false, last_used, created, now),
                            uses,
                            created,
                        )
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?
            };
            candidates.sort_by(|a, b| {
                a.2.cmp(&b.2)
                    .then(a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                    .then(a.3.cmp(&b.3))
            });
            let overflow_ids: Vec<i64> = candidates
                .into_iter()
                .take(excess as usize)
                .map(|c| c.0)
                .collect();
            outcome.overflow = self.delete_rowids(&overflow_ids)?;
        }

        Ok(outcome)
    }

    fn collect_ids(&self, sql: &str, params: impl rusqlite::Params) -> Result<Vec<i64>> {
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map(params, |row| row.get::<_, i64>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn delete_rowids(&self, rowids: &[i64]) -> Result<usize> {
        if rowids.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.unchecked_transaction()?;
        let mut removed = 0;
        for rowid in rowids {
            tx.execute("DELETE FROM memories_fts WHERE rowid = ?1", params![rowid])?;
            removed += tx.execute("DELETE FROM memories WHERE rowid = ?1", params![rowid])?;
        }
        tx.commit()?;
        Ok(removed)
    }

    /// Close every live row that has a strictly newer live sibling with the
    /// same scope, kind and exact title. Unlike expiry and overflow this only
    /// writes `superseded_by`; it never deletes a row, so a user can still
    /// read the history. The newest sibling (by `updated_at`, ties broken by
    /// `id`) stays live.
    fn supersede_same_title_rows(&self) -> Result<usize> {
        let now = now_ms();
        self.conn
            .execute("DROP TABLE IF EXISTS tidy_supersede_plan", [])?;
        // Set-based pass over a snapshot: the `tidy_supersede_plan` temp
        // table records, for every live row, the anchor of its (scope, kind,
        // title) group — the newest row by `updated_at`, ties broken by max
        // `id` — and the group size. A group is eligible only when it holds
        // more than one live row. The UPDATE then closes every non-anchor
        // member of an eligible group in one statement. Because the plan is
        // materialised before any row is written, a row superseded by this
        // very UPDATE can never be picked as an anchor, and the pass never
        // re-reads its own state.
        self.conn.execute(
            "CREATE TEMPORARY TABLE tidy_supersede_plan (
                id TEXT NOT NULL,
                anchor_id TEXT NOT NULL,
                eligible INTEGER NOT NULL
            )",
            [],
        )?;
        self.conn.execute(
            "INSERT INTO tidy_supersede_plan (id, anchor_id, eligible)
             SELECT r.id,
                    (SELECT a.anchor_id FROM (
                         SELECT id,
                                FIRST_VALUE(id) OVER (
                                    PARTITION BY scope, kind, title
                                    ORDER BY updated_at DESC, id DESC
                                ) AS anchor_id
                         FROM memories WHERE superseded_by IS NULL
                     ) a WHERE a.id = r.id),
                    CASE WHEN r.group_size > 1 THEN 1 ELSE 0 END
             FROM (SELECT id,
                     count(*) OVER (PARTITION BY scope, kind, title) AS group_size
                   FROM memories WHERE superseded_by IS NULL) r
             WHERE r.group_size > 1",
            [],
        )?;
        let closed = self.conn.execute(
            "UPDATE memories
                SET superseded_by = (
                        SELECT p.anchor_id FROM tidy_supersede_plan p
                          WHERE p.id = memories.id
                    ),
                  valid_until = ?1,
                  updated_at = ?1
              WHERE EXISTS (
                      SELECT 1 FROM tidy_supersede_plan p
                        WHERE p.id = memories.id
                          AND p.eligible = 1
                          AND p.anchor_id != memories.id
                    )",
            params![now],
        )?;
        self.conn.execute("DROP TABLE tidy_supersede_plan", [])?;
        Ok(closed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::memory::{MemoryKind, MemoryScope, NewMemory};

    fn db() -> (Database, crate::test_temp::StoreDir) {
        let dir = crate::test_temp::store_dir("tidy");
        let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
        (db, dir)
    }

    fn write(db: &Database, title: &str, confidence: f64, pinned: bool) -> String {
        let mut input = NewMemory::new(
            MemoryScope::Project,
            MemoryKind::Fact,
            title,
            "body text for recall",
        )
        .in_project("/w/pi")
        .pinned(pinned);
        input.confidence = confidence;
        db.remember(input).unwrap().memory.id
    }

    fn age(db: &Database, id: &str, created_ms: i64) {
        db.conn
            .execute(
                "UPDATE memories SET created_at = ?1 WHERE id = ?2",
                params![created_ms, id],
            )
            .unwrap();
    }

    fn count(db: &Database) -> i64 {
        db.conn
            .query_row("SELECT count(*) FROM memories", [], |row| row.get(0))
            .unwrap()
    }

    #[test]
    fn an_old_unused_low_confidence_memory_expires() {
        let (db, _dir) = db();
        let id = write(&db, "stale note", 0.2, false);
        age(&db, &id, now_ms() - 200 * DAY_MS);

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.expired, 1);
        assert_eq!(count(&db), 0);
    }

    #[test]
    fn a_used_memory_never_expires_however_old() {
        let (db, _dir) = db();
        let id = write(&db, "used note", 0.2, false);
        age(&db, &id, now_ms() - 400 * DAY_MS);
        db.conn
            .execute(
                "UPDATE memories SET use_count = 3 WHERE id = ?1",
                params![id],
            )
            .unwrap();

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.expired, 0);
        assert_eq!(count(&db), 1);
    }

    #[test]
    fn a_pinned_memory_never_expires() {
        let (db, _dir) = db();
        let id = write(&db, "pinned rule", 0.1, true);
        age(&db, &id, now_ms() - 400 * DAY_MS);

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.expired, 0);
        assert_eq!(count(&db), 1);
    }

    #[test]
    fn a_confident_recent_memory_survives() {
        let (db, _dir) = db();
        write(&db, "fresh note", 0.9, false);
        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.total(), 0);
        assert_eq!(count(&db), 1);
    }

    #[test]
    fn superseded_history_is_never_expired() {
        let (db, _dir) = db();
        let old = write(&db, "deploy host v1", 0.2, false);
        let new = write(&db, "deploy host v2", 0.9, false);
        db.supersede_memory(&old, &new).unwrap();
        age(&db, &old, now_ms() - 400 * DAY_MS);

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.expired, 0);
        assert_eq!(count(&db), 2);
    }

    #[test]
    fn overflow_removes_the_least_valuable_and_keeps_pinned() {
        let (db, _dir) = db();
        let pinned = write(&db, "pinned", 0.9, true);
        let used = write(&db, "used", 0.9, false);
        db.conn
            .execute(
                "UPDATE memories SET use_count = 5 WHERE id = ?1",
                params![used],
            )
            .unwrap();
        let idle = write(&db, "idle", 0.9, false);

        let policy = TidyPolicy {
            max_live: 2,
            expire: false,
            ..Default::default()
        };
        let outcome = db.tidy_memories(&policy).unwrap();
        assert_eq!(outcome.overflow, 1);
        let left: Vec<String> = {
            let mut stmt = db
                .conn
                .prepare("SELECT id FROM memories ORDER BY id")
                .unwrap();
            let rows = stmt.query_map([], |row| row.get::<_, String>(0)).unwrap();
            rows.map(|row| row.unwrap()).collect()
        };
        assert!(left.contains(&pinned));
        assert!(left.contains(&used));
        assert!(!left.contains(&idle));
    }

    #[test]
    fn expiry_drops_the_index_row_too() {
        let (db, _dir) = db();
        let id = write(&db, "stale deploys", 0.2, false);
        age(&db, &id, now_ms() - 200 * DAY_MS);
        db.tidy_memories(&TidyPolicy::default()).unwrap();

        let hits = db
            .recall(crate::memory::RecallQuery {
                query: "stale".into(),
                project_path: Some("/w/pi".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(hits.is_empty());
    }

    #[test]
    fn tidying_twice_is_stable() {
        let (db, _dir) = db();
        let id = write(&db, "stale note", 0.2, false);
        age(&db, &id, now_ms() - 200 * DAY_MS);
        let first = db.tidy_memories(&TidyPolicy::default()).unwrap();
        let second = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(first.total(), 1);
        assert_eq!(second.total(), 0);
    }

    #[test]
    fn expire_can_be_disabled() {
        let (db, _dir) = db();
        let id = write(&db, "stale note", 0.2, false);
        age(&db, &id, now_ms() - 400 * DAY_MS);
        let policy = TidyPolicy {
            expire: false,
            ..Default::default()
        };
        assert_eq!(db.tidy_memories(&policy).unwrap().total(), 0);
        assert_eq!(count(&db), 1);
    }

    // --- supersede rule (same scope + kind + exact title) ---

    /// Insert a raw row with a fixed `updated_at` so the tests control the
    /// "newness" order independently of wall-clock time. The row is written by
    /// raw SQL, but it uses the *production* `content_hash(title, body)`, so
    /// the `idx_memories_dedupe` index (on `content_hash, scope,
    /// project_path, session_id`) is exercised. Rows carry no FTS entry: tidy
    /// and the assertions below never search.
    fn insert(
        db: &Database,
        scope: MemoryScope,
        kind: MemoryKind,
        title: &str,
        body: &str,
        created_ms: i64,
        updated_ms: i64,
    ) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        let hash = crate::memory::content_hash(title, body);
        let project_path = if scope == MemoryScope::Project {
            Some("/w/pi".to_string())
        } else {
            None
        };
        db.conn
            .execute(
                "INSERT INTO memories
                   (id, scope, project_path, kind, title, body, content_hash,
                    source, confidence, pinned, created_at, updated_at,
                    valid_from)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'agent', 0.9, 0, ?8, ?9, ?8)",
                params![
                    id,
                    scope.as_str(),
                    project_path,
                    kind.as_str(),
                    title,
                    body,
                    hash,
                    created_ms,
                    updated_ms
                ],
            )
            .unwrap();
        id
    }

    fn superseded_by(db: &Database, id: &str) -> Option<String> {
        db.conn
            .query_row(
                "SELECT superseded_by FROM memories WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn an_older_row_with_a_changed_body_is_superseded() {
        let (db, _dir) = db();
        let old = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v1",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let new = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v2",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );
        assert_ne!(
            crate::memory::content_hash("deploy host", "body v1"),
            crate::memory::content_hash("deploy host", "body v2")
        );

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        // Supersede only closes history; it never deletes rows.
        assert_eq!(count(&db), 2);
        assert_eq!(outcome.superseded, 1);
        assert_eq!(outcome.expired, 0);
        assert_eq!(outcome.overflow, 0);
        // The older row points at the newer one; the newer one stays live.
        assert_eq!(superseded_by(&db, &old).as_deref(), Some(new.as_str()));
        assert_eq!(superseded_by(&db, &new), None);
    }

    #[test]
    fn supersede_can_be_disabled() {
        let (db, _dir) = db();
        let old = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v1",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let new = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v2",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );

        let policy = TidyPolicy {
            supersede: false,
            ..Default::default()
        };
        let outcome = db.tidy_memories(&policy).unwrap();
        // Both rows stay live: the rule is skipped entirely.
        assert_eq!(count(&db), 2);
        assert_eq!(outcome.superseded, 0);
        assert_eq!(superseded_by(&db, &old), None);
        assert_eq!(superseded_by(&db, &new), None);
    }

    #[test]
    fn the_same_title_in_a_different_kind_is_never_superseded() {
        let (db, _dir) = db();
        // Distinct bodies are required: the dedupe key
        // (content_hash, scope, project_path, session_id) has no `kind`, so two
        // rows with the identical title+body cannot both exist, even in
        // different kinds. Same title, different body, different kind.
        let fact = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "a",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let decision = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Decision,
            "deploy host",
            "b",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        // Kinds are never merged: both stay live.
        assert_eq!(count(&db), 2);
        assert_eq!(outcome.superseded, 0);
        assert_eq!(superseded_by(&db, &fact), None);
        assert_eq!(superseded_by(&db, &decision), None);
    }

    #[test]
    fn the_same_title_in_a_different_scope_is_never_superseded() {
        let (db, _dir) = db();
        let global = insert(
            &db,
            MemoryScope::Global,
            MemoryKind::Fact,
            "deploy host",
            "body",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let project = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        // Scopes are never merged: both stay live.
        assert_eq!(count(&db), 2);
        assert_eq!(outcome.superseded, 0);
        assert_eq!(superseded_by(&db, &global), None);
        assert_eq!(superseded_by(&db, &project), None);
    }

    /// The dedupe index caps live rows at one per (content_hash, scope,
    /// project_path, session_id), so a second live row with byte-identical
    /// title+body cannot exist — the write API would refresh the first row
    /// instead. The closest state this rule can be probed with is a same-title
    /// pair whose content differs: the older row is superseded by the newest.
    #[test]
    fn an_older_same_title_row_with_different_content_is_superseded() {
        let (db, _dir) = db();
        let old = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v1",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let new = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v2",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );
        // Distinct bodies, so the rows are real and the supersede rule is what
        // closes the older one.
        assert_eq!(count(&db), 2);

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(outcome.superseded, 1);
        assert_eq!(superseded_by(&db, &old).as_deref(), Some(new.as_str()));
        assert_eq!(superseded_by(&db, &new), None);
    }

    #[test]
    fn all_but_the_newest_of_three_same_title_rows_are_superseded() {
        let (db, _dir) = db();
        let oldest = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v1",
            now_ms() - 11 * DAY_MS,
            now_ms() - 10 * DAY_MS,
        );
        let middle = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v2",
            now_ms() - 6 * DAY_MS,
            now_ms() - 5 * DAY_MS,
        );
        let newest = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v3",
            now_ms() - 4 * DAY_MS,
            now_ms(),
        );
        // All three siblings must have distinct content, so this test only
        // exercises the supersede rule (three rows with the same title, each
        // different) and not the `remember()` dedupe path.

        let outcome = db.tidy_memories(&TidyPolicy::default()).unwrap();
        assert_eq!(count(&db), 3);
        assert_eq!(outcome.superseded, 2);
        // Both closed rows point at the newest one.
        assert_eq!(
            superseded_by(&db, &oldest).as_deref(),
            Some(newest.as_str())
        );
        assert_eq!(
            superseded_by(&db, &middle).as_deref(),
            Some(newest.as_str())
        );
        assert_eq!(superseded_by(&db, &newest), None);
    }

    #[test]
    fn expiry_does_not_touch_the_pair_and_supersede_only_closes() {
        let (db, _dir) = db();
        // Two live rows share scope, kind and title. Neither qualifies for
        // expiry: confidence is above the threshold, and `updated_at` is recent
        // (only the old body changed, not the recency of the row).
        let old = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v1",
            now_ms() - 2 * DAY_MS,
            now_ms() - 1 * DAY_MS,
        );
        let new = insert(
            &db,
            MemoryScope::Project,
            MemoryKind::Fact,
            "deploy host",
            "body v2",
            now_ms() - 1 * DAY_MS,
            now_ms(),
        );

        // expire on, supersede off: nothing happens at all.
        let policy = TidyPolicy {
            expire: true,
            supersede: false,
            ..Default::default()
        };
        let outcome = db.tidy_memories(&policy).unwrap();
        assert_eq!(outcome.expired, 0);
        assert_eq!(outcome.superseded, 0);
        assert_eq!(count(&db), 2);
        assert_eq!(superseded_by(&db, &old), None);

        // expire on, supersede on: the old row is closed (not deleted) and the
        // row count is unchanged.
        let policy = TidyPolicy {
            expire: true,
            supersede: true,
            ..Default::default()
        };
        let outcome = db.tidy_memories(&policy).unwrap();
        assert_eq!(outcome.expired, 0);
        assert_eq!(outcome.superseded, 1);
        assert_eq!(count(&db), 2);
        assert_eq!(superseded_by(&db, &old).as_deref(), Some(new.as_str()));
        assert_eq!(superseded_by(&db, &new), None);
    }
}
