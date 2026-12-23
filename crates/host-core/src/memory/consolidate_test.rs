//! Consolidation, proven on a real store: what it writes, what it refuses to
//! write, and what happens to a conclusion when its evidence changes.

use super::*;
use crate::db::now_ms;
use crate::memory::{NewMemory, RecallQuery};

fn db() -> (Database, crate::test_temp::StoreDir) {
    let dir = crate::test_temp::store_dir("consolidate");
    let db = Database::open(&dir.path().join("pi.sqlite")).unwrap();
    (db, dir)
}

/// Facts in these tests belong to one project; recall without a project filter
/// would not see them, so every query names it.
const PROJECT: &str = "/w/pi";

fn fact(db: &Database, title: &str, body: &str) -> String {
    db.remember(
        NewMemory::new(MemoryScope::Project, MemoryKind::Fact, title, body).in_project(PROJECT),
    )
    .unwrap()
    .memory
    .id
}

fn observations(db: &Database) -> Vec<MemoryRecord> {
    let mut stmt = db
        .conn
        .prepare(
            "SELECT id, scope, project_path, session_id, kind, title, body, tags, source,
                    confidence, pinned, use_count, created_at, updated_at, last_used_at,
                    valid_from, valid_until, superseded_by, layer, evidence_ids, proof_count, stale
               FROM memories WHERE layer = 'observation' AND superseded_by IS NULL
              ORDER BY created_at",
        )
        .unwrap();
    let rows = stmt
        .query_map([], row_to_memory)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows
}

#[test]
fn a_group_below_the_threshold_is_not_promoted() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    let outcome = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(outcome.created, 0, "two facts are not a pattern");
    assert!(observations(&db).is_empty());
}

#[test]
fn three_related_facts_become_one_observation_that_cites_them() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");

    let outcome = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(outcome.created, 1);

    let rows = observations(&db);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].layer, MemoryLayer::Observation);
    assert_eq!(rows[0].proof_count, 3);
    assert_eq!(rows[0].evidence_ids.len(), 3);
    assert!(!rows[0].stale);
    // The body repeats the facts; the evidence is the raw rows themselves.
    assert!(rows[0].body.contains("first body"));
    assert!(rows[0].body.contains("third body"));
}

#[test]
fn observation_outranks_the_facts_it_was_built_from() {
    let (db, _dir) = db();
    fact(&db, "a", "project alpha uses sqlite");
    fact(&db, "b", "project alpha uses sqlite");
    fact(&db, "c", "project alpha uses sqlite");
    db.consolidate_memories(now_ms()).unwrap();

    let hits = db
        .recall(RecallQuery {
            query: "project alpha".into(),
            scope: Some(MemoryScope::Project),
            project_path: Some(PROJECT.into()),
            limit: Some(2),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(hits[0].memory.layer, MemoryLayer::Observation);
}

#[test]
fn a_second_pass_over_unchanged_evidence_writes_nothing() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();

    let again = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(again.created, 0);
    assert_eq!(again.updated, 0, "same evidence is not a rewrite");
    assert_eq!(observations(&db).len(), 1);
}

#[test]
fn a_new_fact_extends_the_observation_instead_of_adding_a_second_one() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();

    fact(&db, "d", "fourth body");
    let outcome = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(outcome.created, 0);
    assert_eq!(outcome.updated, 1);

    let rows = observations(&db);
    assert_eq!(rows.len(), 1, "one group, one observation");
    assert_eq!(rows[0].proof_count, 4);
}

#[test]
fn changing_a_fact_marks_the_conclusion_stale() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();
    assert!(!observations(&db)[0].stale);

    // Same title, different statement: the fact was rewritten, so what was
    // concluded from it no longer holds.
    fact(&db, "a", "first body, corrected");
    let rows = observations(&db);
    assert!(
        rows[0].stale,
        "a changed fact must invalidate its conclusion"
    );
}

#[test]
fn editing_a_fact_directly_also_marks_the_conclusion_stale() {
    let (db, _dir) = db();
    let id = fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();

    db.update_memory(&id, None, Some("first body, edited"), None, None, None)
        .unwrap();
    assert!(observations(&db)[0].stale);
}

#[test]
fn a_pass_clears_stale_by_rewriting_from_current_evidence() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();
    fact(&db, "a", "first body, corrected");
    assert!(observations(&db)[0].stale);

    let outcome = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(outcome.updated, 1);
    let rows = observations(&db);
    assert!(
        !rows[0].stale,
        "a rewrite from current evidence is fresh again"
    );
    assert!(rows[0].body.contains("first body, corrected"));
}

#[test]
fn consolidation_never_supersedes_a_raw_fact() {
    let (db, _dir) = db();
    let ids = [
        fact(&db, "a", "first body"),
        fact(&db, "b", "second body"),
        fact(&db, "c", "third body"),
    ];
    db.consolidate_memories(now_ms()).unwrap();
    for id in ids {
        assert!(
            db.get_memory(&id).unwrap().is_live(),
            "raw facts are the evidence and must stay live"
        );
    }
}

#[test]
fn facts_in_different_scopes_are_never_folded_together() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    db.remember(NewMemory::new(
        MemoryScope::Global,
        MemoryKind::Fact,
        "c",
        "third body",
    ))
    .unwrap();
    let outcome = db.consolidate_memories(now_ms()).unwrap();
    assert_eq!(
        outcome.created, 0,
        "a global fact must not complete a project group"
    );
}

#[test]
fn a_repeated_title_inside_one_group_leaves_one_live_statement() {
    let (db, _dir) = db();
    fact(&db, "a", "first body");
    fact(&db, "b", "second body");
    fact(&db, "c", "third body");
    db.consolidate_memories(now_ms()).unwrap();
    // Rewrite "a": the old statement is superseded, the new one is live, and
    // the observation must not cite both.
    fact(&db, "a", "first body, corrected");
    db.consolidate_memories(now_ms()).unwrap();

    let live_a: i64 = db
        .conn
        .query_row(
            "SELECT count(*) FROM memories WHERE layer = 'raw' AND title = 'a'
              AND superseded_by IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(live_a, 1);
}

// --- observation -> mental_model (ADR 0426 section 4) -----------------------

/// Insert a live `observation` row directly. A mental model is fed by
/// observations, not raw facts, so these tests seed that layer on purpose.
fn observation(db: &Database, title: &str, kind: MemoryKind, body: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let now = now_ms();
    db.conn
        .execute(
            "INSERT INTO memories
                (id, scope, project_path, session_id, kind, title, body,
                 tags, source, confidence, pinned, use_count, created_at,
                 updated_at, last_used_at, valid_from, layer, evidence_ids,
                 proof_count, stale, content_hash)
             VALUES (?1, 'project', ?2, NULL, ?3, ?4, ?5, '[]', 'agent', 0.7,
                     0, 0, ?6, ?6, NULL, ?6, 'observation', '[]', 3, 0,
                     hex(randomblob(32)))",
            rusqlite::params![id, PROJECT, kind.as_str(), title, body, now],
        )
        .unwrap();
    db.sync_fts_for(&id).unwrap();
    id
}

fn mental_models(db: &Database) -> Vec<MemoryRecord> {
    let mut stmt = db
        .conn
        .prepare(
            "SELECT id, scope, project_path, session_id, kind, title, body, tags, source,
                    confidence, pinned, use_count, created_at, updated_at, last_used_at,
                    valid_from, valid_until, superseded_by, layer, evidence_ids, proof_count, stale
               FROM memories WHERE layer = 'mental_model' AND superseded_by IS NULL",
        )
        .unwrap();
    let rows = stmt
        .query_map([], row_to_memory)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    rows
}

#[test]
fn five_cross_kind_observations_produce_one_mental_model() {
    let (db, _dir) = db();
    for i in 0..5 {
        observation(
            &db,
            &format!("observation {i}"),
            MemoryKind::Fact,
            "project alpha uses sqlite",
        );
    }
    let out = consolidate_observations_to_mental_models(&db).unwrap();
    assert_eq!(out.created, 1, "one group -> one mental model");

    let rows = mental_models(&db);
    assert_eq!(rows.len(), 1);
    assert!(
        rows[0].title.contains("Mental model - cross-category"),
        "title must say cross-category, got: {}",
        rows[0].title
    );
    assert_eq!(rows[0].evidence_ids.len(), 5);
}

#[test]
fn four_observations_below_threshold_produce_nothing() {
    let (db, _dir) = db();
    // Note: 4 is below MENTAL_MODEL_THRESHOLD (5). This is the negative
    // control that proves the threshold is really enforced.
    for i in 0..4 {
        observation(
            &db,
            &format!("observation {i}"),
            MemoryKind::Fact,
            "project alpha uses sqlite",
        );
    }
    let out = consolidate_observations_to_mental_models(&db).unwrap();
    assert_eq!(out.created, 0, "four < five: no model");
    assert!(
        mental_models(&db).is_empty(),
        "below threshold: zero mental_model rows"
    );
}

#[test]
fn a_second_pass_is_idempotent() {
    let (db, _dir) = db();
    for i in 0..5 {
        observation(&db, &format!("obs {i}"), MemoryKind::Fact, "body");
    }
    let first = consolidate_observations_to_mental_models(&db).unwrap();
    assert_eq!(first.created, 1);
    let second = consolidate_observations_to_mental_models(&db).unwrap();
    assert_eq!(second.created, 0, "no duplicate on the second pass");
    assert_eq!(mental_models(&db).len(), 1);
}

#[test]
fn a_mental_model_spans_multiple_kinds() {
    let (db, _dir) = db();
    let kinds = [
        MemoryKind::Fact,
        MemoryKind::Preference,
        MemoryKind::Decision,
        MemoryKind::Procedure,
        MemoryKind::Fact,
    ];
    for (i, kind) in kinds.iter().enumerate() {
        observation(&db, &format!("obs {i}"), *kind, "project alpha uses sqlite");
    }
    consolidate_observations_to_mental_models(&db).unwrap();
    let rows = mental_models(&db);
    assert_eq!(rows.len(), 1);
    let body = &rows[0].body;
    // The body names the distinct kinds it was distilled from; that is what
    // makes this a cross-category regularity rather than a single-kind summary.
    let mut distinct = std::collections::BTreeSet::new();
    for kind in &kinds {
        distinct.insert(kind.as_str());
    }
    for kind in distinct {
        assert!(
            body.contains(kind),
            "body must mention kind {kind}, got: {body}"
        );
    }
}

#[test]
fn marking_evidence_observation_stale_stales_the_mental_model() {
    let (db, _dir) = db();
    let mut ids = Vec::new();
    for i in 0..5 {
        ids.push(observation(
            &db,
            &format!("obs {i}"),
            MemoryKind::Fact,
            "body",
        ));
    }
    consolidate_observations_to_mental_models(&db).unwrap();
    assert!(!mental_models(&db)[0].stale);

    // mark_stale cascades to every row citing this id in evidence_ids.
    let affected = db.mark_stale(&ids[2]).unwrap();
    assert!(affected >= 1, "cascade must reach the mental_model row");
    assert!(
        mental_models(&db)[0].stale,
        "mental_model must be stale after its evidence changed"
    );
}
