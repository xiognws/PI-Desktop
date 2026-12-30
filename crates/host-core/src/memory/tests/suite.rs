use super::*;

#[test]
fn recall_plan_quotes_indexable_terms_and_keeps_short_ones() {
    let plan = RecallPlan::parse("压缩 20000 keepRecentTokens push");
    assert_eq!(
        plan.match_expression(),
        "\"20000\" OR \"keepRecentTokens\" OR \"push\""
    );
    // A term of one or two characters cannot be a trigram, so it never reaches
    // the MATCH expression; `recall` narrows with `instr()` instead.
    assert_eq!(plan.short, vec!["压缩"]);
    assert_eq!(RecallPlan::parse("压缩").match_expression(), "");
    assert_eq!(
        RecallPlan::parse("部署 plan").match_expression(),
        "\"plan\""
    );
    // Quoting makes an FTS5 operator a literal.
    assert_eq!(
        RecallPlan::parse("deploy* OR x").match_expression(),
        "\"deploy\""
    );
    // Duplicates are collapsed and an operator-only query is empty.
    assert_eq!(RecallPlan::parse("20000 20000").indexed, vec!["20000"]);
    assert!(RecallPlan::parse("  ** -- ").is_empty());
}

#[test]
fn recall_plan_splits_a_cjk_sentence_into_trigrams() {
    // A CJK message contains no whitespace, so it arrives as one token. Keeping
    // that token whole made recall demand that a memory repeat the entire
    // sentence verbatim — which is why written memories stayed invisible while
    // only pinned rows ever reached the prompt.
    let plan = RecallPlan::parse("上下文压缩为什么没生效");
    assert!(
        plan.indexed.len() > 3,
        "expected overlapping trigrams, got {:?}",
        plan.indexed
    );
    assert_eq!(plan.indexed[0], "上下文");
    assert_eq!(plan.indexed[1], "下文压");
    let expression = plan.match_expression();
    assert!(
        expression.contains("\"上下文\" OR \"下文压\""),
        "{expression}"
    );
    assert!(!expression.contains("AND"), "{expression}");
}

#[test]
fn recall_plan_drops_english_stopwords() {
    let plan = RecallPlan::parse("how do I use the memory tool");
    assert_eq!(plan.indexed, vec!["memory", "tool"]);
    assert_eq!(plan.match_expression(), "\"memory\" OR \"tool\"");
}

#[test]
fn content_hash_ignores_surrounding_whitespace() {
    assert_eq!(content_hash(" t ", " b "), content_hash("t", "b"));
    assert_ne!(content_hash("t", "b"), content_hash("t", "b2"));
}

/// Regression: `Database::open` must migrate a v25 database instead of falling
/// into the "newer than supported" arm. Users upgrade in place, so a missing
/// match arm here is an app that will not start on their existing data.
#[test]
fn opening_a_v25_database_migrates_instead_of_failing() {
    let dir = crate::test_temp::store_dir("migration-v24");
    let path = dir.path().join("pi.sqlite");
    {
        let db = Database::open(&path).unwrap();
        db.conn
            .execute_batch(
                "DROP TABLE IF EXISTS memories_fts;
                 DROP TABLE IF EXISTS memories;
                 PRAGMA user_version = 25;",
            )
            .unwrap();
    }

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(
        version,
        crate::db::SCHEMA_VERSION,
        "a v25 database must be migrated to the latest schema"
    );
    let rows: i64 = db
        .conn
        .query_row("SELECT count(*) FROM memories", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 0, "migration must leave an empty memory store");
}

/// Regression: a database already stamped at v26 must migrate to the latest
/// schema. v26 is a pure version stamp, so the same number can come from the
/// merged line or from a build that created the memory store before the merge;
/// both must open, and the second one must not fail on tables that already exist.
#[test]
fn opening_a_v26_database_migrates_instead_of_failing() {
    for memories_already_present in [false, true] {
        let dir = crate::test_temp::store_dir(&format!("migration-v26-{memories_already_present}"));
        let path = dir.path().join("pi.sqlite");
        {
            let db = Database::open(&path).unwrap();
            if !memories_already_present {
                db.conn
                    .execute_batch(
                        "DROP TABLE IF EXISTS memories_fts;
                         DROP TABLE IF EXISTS memories;",
                    )
                    .unwrap();
            }
            db.conn.execute_batch("PRAGMA user_version = 26;").unwrap();
        }

        let db = Database::open(&path).unwrap();
        let version: i64 = db
            .conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            version,
            crate::db::SCHEMA_VERSION,
            "a v26 database (memories present: {memories_already_present}) must be \
             migrated to the latest schema"
        );
        let rows: i64 = db
            .conn
            .query_row("SELECT count(*) FROM memories", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0, "migration must leave an empty memory store");
    }
}

/// A profile written before v30 carries the `unicode61` index, where a whole
/// Chinese phrase is one token and only that exact phrase matched. Opening it
/// must rebuild the index — without rewriting a single stored row.
#[test]
fn a_pre_v30_database_becomes_searchable_for_chinese_after_the_migration() {
    let dir = crate::test_temp::store_dir("migration-v25");
    let path = dir.path().join("pi.sqlite");
    let memory_id = {
        let db = Database::open(&path).unwrap();
        let outcome = db
            .remember(project_memory(
                "上下文压缩阈值",
                "keepRecentTokens 设为 20000",
                "/w/pi",
            ))
            .unwrap();
        // Rewind the index to the v29 shape: the old tokenizer over a normalised
        // copy, plus the old stamp.
        db.conn
            .execute_batch(
                "DROP TABLE memories_fts;
                 CREATE VIRTUAL TABLE memories_fts USING fts5(
                   title, body, tags, tokenize = 'unicode61 remove_diacritics 2'
                 );
                 INSERT INTO memories_fts (rowid, title, body, tags)
                   SELECT rowid, '上 下 文 压 缩 阈 值',
                          'keepRecentTokens 设 为 20000', ''
                     FROM memories;
                 PRAGMA user_version = 29;",
            )
            .unwrap();
        let old_index_hits: i64 = db
            .conn
            .query_row(
                "SELECT count(*) FROM memories_fts WHERE memories_fts MATCH '\"文压缩\"'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            old_index_hits, 0,
            "the fixture has to reproduce the old, phrase-only behaviour"
        );
        outcome.memory.id
    };

    let db = Database::open(&path).unwrap();
    let version: i64 = db
        .conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, crate::db::SCHEMA_VERSION);
    // The same memory, now reachable by substring.
    assert_eq!(
        recall_into(&db, "文压缩", "/w/pi", "s1"),
        vec!["上下文压缩阈值"]
    );

    // Nothing in `memories` was rewritten, and no row was lost.
    let stored = db.get_memory(&memory_id).unwrap();
    assert_eq!(stored.title, "上下文压缩阈值");
    assert_eq!(stored.body, "keepRecentTokens 设为 20000");
    let rows: i64 = db
        .conn
        .query_row("SELECT count(*) FROM memories", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 1);
    // The re-index stored the raw text, not a per-ideograph normalisation.
    let indexed: String = db
        .conn
        .query_row("SELECT title FROM memories_fts", [], |row| row.get(0))
        .unwrap();
    assert_eq!(indexed, "上下文压缩阈值");

    // Re-running the rebuild converges on the same index, so the step is safe to
    // repeat.
    super::rebuild_memories_fts(db.conn()).unwrap();
    assert_eq!(
        recall_into(&db, "文压缩", "/w/pi", "s1"),
        vec!["上下文压缩阈值"]
    );
}

/// `mark_used` bumps `use_count` for the named memory and leaves every other
/// counter untouched. This is the explicit "the user read this memory" signal
/// (§4a): it is the input that recall's `use_count DESC` ranking currently
/// cannot see because the code path was dead.
#[test]
fn mark_used_bumps_use_count_and_last_used_at() {
    let (db, _dir) = db();
    let outcome = db
        .remember(project_memory(
            "deploy target",
            "host is sda-build-02",
            "/w/pi",
        ))
        .unwrap();
    let id = outcome.memory.id.clone();

    // Fresh row: no uses, no last_used_at.
    let (use_count, last_used_at): (i64, Option<i64>) = db
        .conn
        .query_row(
            "SELECT use_count, last_used_at FROM memories WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(use_count, 0);
    assert!(last_used_at.is_none(), "a fresh memory has no last_used_at");

    db.mark_used(std::slice::from_ref(&id)).unwrap();
    let (use_count, last_used_at): (i64, Option<i64>) = db
        .conn
        .query_row(
            "SELECT use_count, last_used_at FROM memories WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(use_count, 1, "one mark_used call = one use");
    assert!(last_used_at.is_some(), "mark_used stamps last_used_at");

    // A second call adds another use, not another row.
    db.mark_used(std::slice::from_ref(&id)).unwrap();
    let use_count: i64 = db
        .conn
        .query_row(
            "SELECT use_count FROM memories WHERE id = ?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(use_count, 2);
}

/// `mark_used` against unknown ids is silent (rows updated: 0), matching
/// `memory.forget`'s "removed: 0" convention. A caller reporting a stale id
/// gets no error and no counter drift on any row that does exist.
#[test]
fn mark_used_with_unknown_id_is_silent() {
    let (db, _dir) = db();
    db.remember(project_memory(
        "deploy target",
        "host is sda-build-02",
        "/w/pi",
    ))
    .unwrap();

    let updated = db.mark_used(&["no-such-id".to_string()]).unwrap();
    assert_eq!(updated, 0, "no rows matched, no rows changed");

    // The real row must be untouched.
    let (use_count, injected): (i64, i64) = db
        .conn
        .query_row(
            "SELECT use_count, injected_count FROM memories LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(use_count, 0);
    assert_eq!(injected, 0);
}

/// The two counters must stay independent. Recall's `ORDER BY ... use_count
/// DESC` reads the explicit-user signal; `injected_count` is the per-turn
/// auto-recall signal. If the paths merge, either the ranking sees injection
/// (double-counted for auto-recalled memories) or the read signal gets
/// inflated. This is the negative control.
#[test]
fn mark_used_does_not_touch_injected_count() {
    let (db, _dir) = db();
    let outcome = db
        .remember(project_memory(
            "deploy target",
            "host is sda-build-02",
            "/w/pi",
        ))
        .unwrap();
    let id = outcome.memory.id.clone();

    // An injection from recall must not move `use_count`.
    let _ = db
        .recall(RecallQuery {
            query: "deploy".into(),
            project_path: Some("/w/pi".into()),
            ..Default::default()
        })
        .unwrap();
    let (use_count, injected): (i64, i64) = db
        .conn
        .query_row(
            "SELECT use_count, injected_count FROM memories WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(injected, 1, "recall counted the injection");
    assert_eq!(use_count, 0, "injection must not count as a use");

    // And a mark_used must not move `injected_count`.
    db.mark_used(std::slice::from_ref(&id)).unwrap();
    let (use_count, injected): (i64, i64) = db
        .conn
        .query_row(
            "SELECT use_count, injected_count FROM memories WHERE id = ?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(use_count, 1, "explicit use recorded");
    assert_eq!(injected, 1, "injection counter unchanged");
}

/// A 30-day half-life: `last_used_at` anchors the clock, and a row never used
/// falls back to when it was written.
#[test]
fn decayed_confidence_halves_every_thirty_days() {
    let now = 1_800_000_000_000i64;
    let day = 86_400_000i64;

    let fresh = decayed_confidence(0.8, false, Some(now), now, now);
    assert!((fresh - 0.8).abs() < 1e-9, "no age, no decay");

    let thirty = decayed_confidence(0.8, false, Some(now - 30 * day), now, now);
    assert!(
        (thirty - 0.4).abs() < 1e-9,
        "30 days is exactly one half-life, got {thirty}"
    );

    // No explicit use yet: the write date is the anchor.
    let from_created = decayed_confidence(0.8, false, None, now - 30 * day, now);
    assert!(
        (from_created - 0.4).abs() < 1e-9,
        "created_at is the fallback anchor"
    );
}

/// Pinning is an explicit "keep this at the top" instruction, so the decay
/// curve must not reach it.
#[test]
fn a_pinned_memory_does_not_decay() {
    let now = 1_800_000_000_000i64;
    let day = 86_400_000i64;
    let old = now - 365 * day;

    let pinned = decayed_confidence(0.6, true, Some(old), old, now);
    assert!(
        (pinned - 0.6).abs() < 1e-9,
        "pinned rows keep their confidence, got {pinned}"
    );
    let unpinned = decayed_confidence(0.6, false, Some(old), old, now);
    assert!(unpinned < 0.001, "the same unpinned row has decayed away");
}

/// Recall discounts confidence by age: a stale-but-confident row loses to a
/// fresher, less confident one.
#[test]
fn an_idle_memory_ranks_below_a_fresh_weaker_one() {
    let (db, _dir) = db();
    let stale = db
        .remember(project_memory(
            "deploy target",
            "the deploy target is staging",
            "/w/pi",
        ))
        .unwrap()
        .memory
        .id;
    let fresh = db
        .remember(project_memory(
            "deploy owner",
            "the deploy owner is the platform team",
            "/w/pi",
        ))
        .unwrap()
        .memory
        .id;

    let now = now_ms();
    let day = 86_400_000i64;
    // The confident row has been idle for two years; the weaker one is new.
    db.conn
        .execute(
            "UPDATE memories SET confidence = 0.95, last_used_at = ?2, created_at = ?2 WHERE id = ?1",
            rusqlite::params![stale, now - 730 * day],
        )
        .unwrap();
    db.conn
        .execute(
            "UPDATE memories SET confidence = 0.5, last_used_at = ?2, created_at = ?2 WHERE id = ?1",
            rusqlite::params![fresh, now - day],
        )
        .unwrap();

    let hits = db
        .recall(RecallQuery {
            query: "deploy".into(),
            scope: Some(MemoryScope::Project),
            project_path: Some("/w/pi".into()),
            session_id: None,
            limit: Some(10),
        })
        .unwrap();
    let order: Vec<&str> = hits.iter().map(|h| h.memory.id.as_str()).collect();
    assert_eq!(
        order.first().copied(),
        Some(fresh.as_str()),
        "the fresh row outranks the idle one despite lower confidence: {order:?}"
    );
}

/// Injection records when it happened, so a later pass can tell "seen once,
/// long ago" from "seen once, just now".
#[test]
fn recall_stamps_last_injected_at() {
    let (db, _dir) = db();
    let id = db
        .remember(project_memory(
            "deploy target",
            "the deploy target is staging",
            "/w/pi",
        ))
        .unwrap()
        .memory
        .id;

    let before: Option<i64> = db
        .conn
        .query_row(
            "SELECT last_injected_at FROM memories WHERE id = ?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(before.is_none(), "a new memory has never been injected");

    db.recall(RecallQuery {
        query: "deploy".into(),
        scope: Some(MemoryScope::Project),
        project_path: Some("/w/pi".into()),
        session_id: None,
        limit: Some(10),
    })
    .unwrap();

    let after: Option<i64> = db
        .conn
        .query_row(
            "SELECT last_injected_at FROM memories WHERE id = ?1",
            [&id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(after.is_some(), "recall stamped the injection time");
}

/// A Chinese message contains no whitespace, so it reaches recall as a single
/// token. Under the old AND-ed plan that demanded one memory repeat the entire
/// sentence verbatim, so nothing ever came back and every written memory stayed
/// invisible while pinned rows were the only ones injected.
#[test]
fn recall_matches_a_cjk_sentence_against_a_stored_memory() {
    let (db, _dir) = db();
    db.remember(project_memory(
        "上下文压缩策略",
        "压缩阈值按剩余 token 估算，超出时触发 compaction",
        "/w/pi",
    ))
    .unwrap();

    let hits = db
        .recall(RecallQuery {
            query: "上下文压缩为什么总是没生效".into(),
            project_path: Some("/w/pi".into()),
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert!(
        hits.iter().any(|hit| hit.memory.title == "上下文压缩策略"),
        "a CJK sentence that shares 上下文压缩 must recall the stored memory: {:?}",
        hits.iter()
            .map(|hit| hit.memory.title.as_str())
            .collect::<Vec<_>>()
    );
}
