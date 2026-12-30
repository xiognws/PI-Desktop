use super::*;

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
                let new_pinned = if input.pinned || pinned != 0 { 1 } else { 0 };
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
        // Two groups joined by AND, each group internally OR-ed: a row must
        // satisfy the FTS expression (if any) and contain at least one term that
        // only a substring scan can find. AND-ing every term — the old shape —
        // demanded that one memory repeat the user's entire message, which no
        // CJK sentence can satisfy because it arrives as a single token.
        let mut conditions: Vec<String> = Vec::new();
        if indexed {
            conditions.push("memories_fts MATCH ?1".to_string());
        }
        let mut short_conditions: Vec<String> = Vec::new();
        for _ in &plan.short {
            short_conditions.push(format!(
                "(instr(lower(m.title), lower(?{next})) > 0
                  OR instr(lower(m.body), lower(?{next})) > 0)"
            ));
            next += 1;
        }
        if !short_conditions.is_empty() {
            conditions.push(format!("({})", short_conditions.join(" OR ")));
        }
        let match_filter = if conditions.is_empty() {
            String::new()
        } else {
            format!("{} AND ", conditions.join(" AND "))
        };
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
            let mut layer_rows: Vec<(MemoryRecord, f64)> = Vec::new();
            for row in rows {
                let (memory, row_score) = row?;
                // A pinned memory already occupies its slot above; the query
                // must not spend a second one on the same row.
                if hits.iter().any(|hit| hit.memory.id == memory.id) {
                    continue;
                }
                layer_rows.push((memory, row_score));
            }
            // Re-rank inside the layer before the budget is spent. Confidence
            // is discounted by how long the row has gone unused (ADR 0426 §4),
            // which SQL cannot express without a math extension; the text
            // score is the primary key and stays untouched.
            let now = now_ms();
            layer_rows.sort_by(|a, b| {
                let da = decayed_confidence(
                    a.0.confidence,
                    a.0.pinned,
                    a.0.last_used_at,
                    a.0.created_at,
                    now,
                );
                let db = decayed_confidence(
                    b.0.confidence,
                    b.0.pinned,
                    b.0.last_used_at,
                    b.0.created_at,
                    now,
                );
                db.partial_cmp(&da)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then(b.0.use_count.cmp(&a.0.use_count))
                    .then(b.0.created_at.cmp(&a.0.created_at))
            });
            for (memory, row_score) in layer_rows {
                if hits.len() >= limit as usize {
                    break;
                }
                // The budget is measured on what this layer actually appended:
                // once the last appended hit crosses it, a lower layer would
                // only crowd out the conclusion we already have.
                layer_chars += memory.title.len() + memory.body.len();
                hits.push(MemoryHit {
                    memory,
                    score: row_score,
                });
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
}
