use super::*;

pub(crate) const OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE: &str = "planApprovalPermissionMode";

pub(crate) fn strip_obsolete_plan_approval_permission_mode(value: &mut Value) -> bool {
    value
        .as_object_mut()
        .and_then(|object| object.remove(OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE))
        .is_some()
}

const PROJECT_MEMORY_NAMESPACE: &str = "projectMemory";
pub(crate) const MAX_PROJECT_MEMORY_BYTES: usize = 32 * 1024;

pub(crate) fn normalize_project_path(path: &str) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut normalized = trimmed.replace('\\', "/");
    // Strip the forward-slash form of the Windows extended-length prefix
    // (`//?/C:/...` → `C:/...`) which older versions stored in the DB.
    if normalized.starts_with("//?/")
        && normalized.len() >= 7
        && normalized.as_bytes()[5] == b':'
        && normalized.as_bytes()[6] == b'/'
    {
        normalized = normalized[4..].to_string();
    }
    while normalized.len() > 1
        && normalized.ends_with('/')
        && !normalized
            .strip_suffix('/')
            .is_some_and(|prefix| prefix.ends_with(':'))
    {
        normalized.pop();
    }
    Some(normalized)
}

/// Canonical storage spelling of a project path: resolve symlinks when the
/// directory exists (matching `WorkspaceState::set`), then normalize
/// separators/trailing slashes.
pub(crate) fn canonical_project_path(path: &str) -> Option<String> {
    if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
        return normalize_project_path(path);
    }
    let canonical = std::path::Path::new(path).canonicalize().ok().map(|p| {
        let s = p.to_string_lossy().to_string();
        // Strip Windows extended-length prefix `\\?\X:\...` → `X:\...`
        #[cfg(windows)]
        {
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                if rest.len() >= 3 && rest.as_bytes()[1] == b':' && rest.as_bytes()[2] == b'\\' {
                    return rest.to_string();
                }
            }
        }
        s
    });
    normalize_project_path(canonical.as_deref().unwrap_or(path))
}

pub(crate) fn project_display_name(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("workspace")
        .to_string()
}

/// Upsert a projects row by raw path on any connection (used by live code and
/// the v1 migration alike). Returns None for blank paths.
pub(crate) fn upsert_project_row(conn: &Connection, raw: &str, touch: bool) -> Result<Option<i64>> {
    let Some(path) = canonical_project_path(raw) else {
        return Ok(None);
    };
    let name = project_display_name(&path);
    let now = now_ms();
    let mut stmt = conn.prepare_cached(
        "INSERT INTO projects (path, name, created_at, last_opened_at)
         VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(path) DO UPDATE SET
           last_opened_at = CASE WHEN ?4 THEN excluded.last_opened_at
                                 ELSE projects.last_opened_at END
         RETURNING id",
    )?;
    let id: i64 = stmt.query_row(params![path, name, now, touch], |r| r.get(0))?;
    Ok(Some(id))
}

impl Database {
    pub fn open_in_dir(data_dir: &Path) -> Result<Self> {
        Self::open(&data_dir.join("pi.sqlite"))
    }

    /// Open a specific database file, bootstrapping the latest schema on a
    /// fresh file. A pre-v7 file is archived and replaced by a fresh one
    /// (D119 breaking reset — content moved to transcript files, no data
    /// migration); a file written by a *newer* build is opened as it is, without
    /// migrating, because every step in the chain is additive (see the `newer`
    /// arm below).
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let data_dir = match path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
            _ => std::path::PathBuf::from("."),
        };
        let conn = Connection::open(path).context("open sqlite")?;
        conn.execute_batch(
            r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16000;
        PRAGMA trusted_schema = ON;
        "#,
        )?;
        // rusqlite's default plan cache is 16 statements and its eviction is
        // LRU, while this crate prepares well over a hundred distinct ones. The
        // write path alone runs four lookups per appended message, and an
        // evicted plan is a fresh `sqlite3_prepare` — a parse of the SQL text
        // and a query-plan search on the thread that holds the single
        // `Mutex<AppState>`. 128 keeps the hot paths resident with a bounded,
        // per-connection cost.
        conn.set_prepared_statement_cache_capacity(128);
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        // Migrating is a read-decide-write of the whole file, and several
        // clients may open this data directory at once. A stale `user_version`
        // would make this process apply a step another one is applying right
        // now, so the chain holds one cross-process lock and re-reads the
        // version once it has it: the other instance may have finished while
        // this one waited, and the file on disk is then already current.
        //
        // A pre-v7 file is not migrated in place — it is archived and reopened
        // as a fresh database — so it needs no lock, and taking one here would
        // deadlock the recursive `open` below on the same lock file.
        let mut version = version;
        let _migration_lock = if version != SCHEMA_VERSION && !(1..=6).contains(&version) {
            let lock = super::migration_lock::acquire(path)?;
            version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            Some(lock)
        } else {
            None
        };
        match version {
            0 => {
                let has_tables: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'",
                    [],
                    |r| r.get(0),
                )?;
                if has_tables > 0 {
                    return Err(anyhow!(
                        "database {} has tables but no schema version; refusing to touch it",
                        path.display()
                    ));
                }
                // auto_vacuum must be set before the first table exists.
                conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL;")?;
                let tx = conn.unchecked_transaction()?;
                tx.execute_batch(SCHEMA_LATEST)?;
                tx.execute_batch(PLAN_APPROVALS_SCHEMA)?;
                tx.execute_batch(crate::session_collaboration::SCHEMA)?;
                tx.execute_batch(WORKTREE_DDL)?;
                tx.execute_batch(super::MODE_RUNS_SCHEMA)?;
                tx.execute_batch(SUPERAGENT_STATE_DDL)?;
                tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
                tx.commit()?;
            }
            7 => {
                // v7 is the oldest in-place migration; back it up like every
                // later step so a failed rewrite never leaves a file with no
                // pre-migration copy.
                let backup = create_migration_backup(&conn, path, 7)?;
                migrate_v7_to_v8(&conn).with_context(|| {
                    format!(
                        "apply schema v7 to v8 migration; backup {} remains",
                        backup.display()
                    )
                })?;
                migrate_v8_to_v15(&conn, path)?;
            }
            8 => {
                migrate_v8_to_v15(&conn, path)?;
            }
            9 => {
                migrate_v9_to_v15(&conn, path)?;
            }
            10 => {
                migrate_v10_to_v15(&conn, path)?;
            }
            11 => {
                migrate_v11_to_v15(&conn, path)?;
            }
            12 => {
                migrate_v12_to_v15(&conn, path)?;
            }
            13 => {
                migrate_v13_to_v15(&conn, path)?;
            }
            14 => {
                migrate_v14_to_v15(&conn, path)?;
            }
            15 => {}
            16 => {}
            17 => {
                migrate_v17_to_v18(&conn, path)?;
            }
            18 => {
                migrate_v18_to_v19(&conn, path)?;
            }
            19 => {
                migrate_v19_to_v20(&conn, path)?;
            }
            20 => {
                migrate_v20_to_v21(&conn, path)?;
            }
            21 => {
                crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            }
            22 => {
                migrate_v22_to_v23(&conn, path)?;
            }
            23 => {
                migrate_v23_to_v24(&conn, path)?;
            }
            24 => {
                super::model_discovery_migration::migrate(&conn, path)?;
            }
            25 => {
                super::tool_image_storage_migration::migrate(&conn, path)?;
            }
            // Versions whose steps live in the chained `if migrated_version ==`
            // pass below. They must not fall through to `other`, which reports a
            // *newer* database: an older, upgradable file would be refused and
            // the user locked out of their transcript.
            //
            // v26 is the lossless tool-image envelope, a version stamp with no
            // table changes. A database can also already sit at 26 because the
            // memory branch stamped it there before the two lines merged, which
            // is equivalent: MEMORIES_DDL is IF NOT EXISTS. v27 is the session
            // Fast mode switch. v28 reconciles project path spellings and v29
            // adds staged mode runs, both upstream. The fork's own steps follow
            // at v30..v35: the memory store, the reply-text repair, the trigram
            // keyword index, the retirement of the flat entry list, the
            // Smart-mode session column, and the session ledger.
            26..=34 => {}
            // Every version between the chained steps' start and the current one is
            // upgradable by that pass. Naming a fixed ceiling (it used to be 34) left
            // each newly added version refused with "is newer than supported": a
            // database one version behind the build could not be opened at all, and the
            // message blamed the file instead of the missing arm.
            version if version > 34 && version < SCHEMA_VERSION => {}
            legacy @ 1..=6 => {
                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                drop(conn);
                archive_legacy_db(path, legacy)?;
                return Self::open(path);
            }
            SCHEMA_VERSION => {}
            // A database written by a *newer* build is opened, not refused.
            //
            // Every step in this chain is additive, and `converge_current_shape`
            // re-asserts this build's own shape on every open, so a newer file
            // differs from this build's shape only by objects it does not name:
            // every query this build makes still resolves, and the columns it
            // knows keep their meaning. Refusing the file instead locked a user
            // out of their own transcript because one installed copy had been
            // updated before the other — both shared one data directory, and the
            // older copy could not open it at all.
            //
            // What this build must not do is stamp the file back down to its own
            // version: `user_version` stays where the newer build left it, so that
            // build still finds its own migrations applied on its next launch.
            newer if newer > SCHEMA_VERSION => {
                tracing::warn!(
                    stored_version = newer,
                    supported_version = SCHEMA_VERSION,
                    "database schema is newer than this build knows; opening it without migrating"
                );
            }
            other => {
                return Err(anyhow!(
                    "database schema version {other} is not a version this build can open ({SCHEMA_VERSION})"
                ));
            }
        }
        // Each post-match step stamps the version it produces rather than the
        // latest constant, so a second step can follow it in the same launch.
        let mut migrated_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if migrated_version == 15 {
            super::session_collaboration_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 16 {
            super::plugin_providers_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 17 {
            migrate_v17_to_v18(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 18 {
            migrate_v18_to_v19(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 19 {
            migrate_v19_to_v20(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 20 {
            migrate_v20_to_v21(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        }
        if migrated_version == 21 {
            crate::db::migrations::migrate_v21_to_v22(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 22 {
            migrate_v22_to_v23(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 23 {
            migrate_v23_to_v24(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 24 {
            super::model_discovery_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 25 {
            super::tool_image_storage_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 26 {
            migrate_v26_to_v27(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // Project paths, reconciled by filesystem identity rather than by a
        // platform-wide lowercase guess (upstream v28).
        if migrated_version == 27 {
            super::project_path_migration::migrate(&conn, path, 27)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // Staged mode runs: snapshots, the run state machine, gate results
        // (upstream v29).
        if migrated_version == 28 {
            super::mode_runs_migration::migrate(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // The memory store is the fork's first step after the two upstream ones,
        // so a database that stops at v29 walks all of them in the same launch.
        if migrated_version == 29 {
            migrate_v29_to_v30(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // Repairs stored reply text that carried the replayed reasoning
        // placeholder (ADR 0378, #1945). A text repair rather than a schema
        // change, but it rewrites rows, so it keeps the usual backup and bump.
        if migrated_version == 30 {
            super::migrations::migrate_v30_to_v31(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // Rebuilds the memory keyword index on the trigram tokenizer, so recall
        // answers a substring of a Chinese memory instead of only its exact
        // phrase. `memories` is read, never rewritten.
        if migrated_version == 31 {
            super::migrations::migrate_v31_to_v32(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // The flat entry list retires (ADR 0393). The entries are imported into
        // `memories` and the table is dropped in the same transaction, so a
        // database that still holds entries keeps them as structured memories
        // and nothing reads the retired shape afterwards.
        if migrated_version == 32 {
            super::migrate_v32_to_v33(&conn, path)?;
            // Every later step is gated on the version this one just wrote: without
            // the refresh a database that starts below 32 stops at 33 while the
            // code above already assumes 35 (the six migration tests caught it).
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // Smart mode: the session's model pair and routing policy (ADR smart
        // mode). Additive — a session without a snapshot keeps one model.
        if migrated_version == 33 {
            super::migrate_v33_to_v34(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // The session ledger (ADR 0410): additive, empty, and written by the
        // kernel from the turn after it lands.
        if migrated_version == 34 {
            super::migrate_v34_to_v35(&conn, path)?;
            // The same refresh every other step above performs. Without it the local
            // version stays 34, so every later step is skipped, the database stops at 35
            // and a newer build then queries columns that were never added.
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // The session file-occupancy registry (ADR: concurrent sessions see
        // each other's file occupancy). Additive, self-expiring lease.
        if migrated_version == 35 {
            super::migrate_v35_to_v36(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 36 {
            // The memory recall quality plan, step 2: split injection from use.
            super::migrate_v36_to_v37(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // ADR 0426: memory gains a layer, evidence chain and freshness flag so
        // recall can read conclusions before facts. Additive; every existing row
        // stays raw, so an upgraded profile recalls as it did before.
        if migrated_version == 37 {
            super::migrate_v37_to_v38(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        if migrated_version == 38 {
            migrate_v38_to_v39(&conn, path)?;
            migrated_version = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        }
        // A stamp is not proof of shape. The memory branch stamped v28/v29 with
        // the memory tables but no `sessions.fast_mode`, while the merged line put
        // Fast mode in v28; a profile touched by both carries the newest stamp and
        // still fails on the first query that names the column, because the chain
        // above skips every step for a current version.
        super::migrations::converge_current_shape(&conn)?;
        let db = Self { conn, data_dir };
        db.boot_maintenance()?;
        crate::session_collaboration::recover(&db)?;
        Ok(db)
    }

    /// App data directory hosting the DB and the transcript file store.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    // ---- kv --------------------------------------------------------------

    pub fn kv_get(&self, ns: &str, key: &str) -> Result<Option<Value>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value_json FROM kv WHERE ns = ?1 AND key = ?2")?;
        let mut rows = stmt.query(params![ns, key])?;
        if let Some(row) = rows.next()? {
            let raw: String = row.get(0)?;
            Ok(Some(serde_json::from_str(&raw)?))
        } else {
            Ok(None)
        }
    }

    pub fn kv_set(&self, ns: &str, key: &str, value: &Value) -> Result<()> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO kv (ns, key, value_json, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(ns, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at",
        )?;
        stmt.execute(params![ns, key, value.to_string(), now_ms()])?;
        Ok(())
    }

    pub fn kv_delete(&self, ns: &str, key: &str) -> Result<()> {
        let mut stmt = self
            .conn
            .prepare_cached("DELETE FROM kv WHERE ns = ?1 AND key = ?2")?;
        stmt.execute(params![ns, key])?;
        Ok(())
    }

    // ---- settings compatibility shims (kv ns='app') -----------------------

    pub fn get_setting(&self, key: &str) -> Result<Option<Value>> {
        let mut value = self.kv_get("app", key)?;
        if key == "app" {
            if let Some(value) = value.as_mut() {
                strip_obsolete_plan_approval_permission_mode(value);
            }
        }
        Ok(value)
    }

    pub fn set_setting(&self, key: &str, value: &Value) -> Result<()> {
        if key != "app" {
            return self.kv_set("app", key, value);
        }
        let mut sanitized = value.clone();
        strip_obsolete_plan_approval_permission_mode(&mut sanitized);
        self.kv_set("app", key, &sanitized)
    }

    // ---- projects ----------------------------------------------------------

    /// Upsert a project row by path, returning its id. Also bumps
    /// last_opened_at when `touch` is set. The path is canonicalized when it
    /// exists on disk (matching `WorkspaceState::set`) so symlinked spellings
    /// of the same directory share one row.
    pub fn ensure_project(&self, path: &str, touch: bool) -> Result<i64> {
        if path.starts_with(super::REMOTE_PROJECT_PREFIX) {
            self.remote_workspace_for_path(path)?;
            let id = self.conn.query_row(
                "SELECT id FROM projects WHERE path = ?1",
                params![path],
                |row| row.get::<_, i64>(0),
            )?;
            if touch {
                self.conn.execute(
                    "UPDATE projects SET last_opened_at = ?1 WHERE id = ?2",
                    params![now_ms(), id],
                )?;
            }
            return Ok(id);
        }
        let target = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        super::project_path_migration::reconcile_project_paths(&self.conn, Some(&target))?;
        upsert_project_row(&self.conn, &target, touch)?
            .ok_or_else(|| anyhow!("project path must not be blank"))
    }

    pub fn project_path(&self, id: i64) -> Result<Option<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path FROM projects WHERE id = ?1")?;
        let mut rows = stmt.query(params![id])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    pub fn get_project(&self, id: i64) -> Result<Option<ProjectRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         WHERE id = ?1",
        )?;
        stmt.query_row(params![id], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })
        .optional()
        .map_err(Into::into)
    }

    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>> {
        super::project_path_migration::reconcile_project_paths(&self.conn, None)?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, path, name, pinned, created_at, last_opened_at
         FROM projects
         ORDER BY pinned DESC, last_opened_at DESC, name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProjectRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                pinned: row.get(3)?,
                created_at: row.get(4)?,
                last_opened_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Session ids attached to a project row, including sessions already
    /// marked deleted. Callers delete each session so its transcript files follow.
    pub fn project_session_ids(&self, path: &str) -> Result<Vec<String>> {
        let path = self
            .stored_project_path(path)?
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let mut stmt = self.conn.prepare_cached(
            "SELECT s.id FROM sessions s
             JOIN projects p ON p.id = s.project_id
             WHERE p.path = ?1",
        )?;
        let rows = stmt.query_map(params![path], |row| row.get::<_, String>(0))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Delete a project row by canonical path. Returns whether a row existed so
    /// callers can report an idempotent removal.
    pub fn delete_project(&self, path: &str) -> Result<bool> {
        let path = self
            .stored_project_path(path)?
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let deleted = self
            .conn
            .prepare_cached("DELETE FROM projects WHERE path = ?1")?
            .execute(params![path])?;
        Ok(deleted > 0)
    }

    pub fn get_project_memory(&self, path: &str) -> Result<ProjectMemoryRecord> {
        let key = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let value = self.kv_get(PROJECT_MEMORY_NAMESPACE, &key)?;
        let content = value
            .as_ref()
            .and_then(|item| item.get("content"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let updated_at = value
            .as_ref()
            .and_then(|item| item.get("updatedAt"))
            .and_then(Value::as_i64)
            .unwrap_or_default();
        let entries = value.as_ref().and_then(parse_project_memory_entries);
        Ok(ProjectMemoryRecord {
            content,
            entries,
            updated_at,
        })
    }

    /// Drop the durable memory entry for a project path. A missing entry is
    /// ignored so removing a project stays idempotent.
    pub fn delete_project_memory(&self, path: &str) -> Result<()> {
        let path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        self.kv_delete(PROJECT_MEMORY_NAMESPACE, &path)
    }

    pub fn set_project_memory(&self, path: &str, content: &str) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({ "content": content, "updatedAt": updated_at }),
        )?;
        Ok(ProjectMemoryRecord {
            content: content.to_string(),
            entries: None,
            updated_at,
        })
    }

    pub fn set_project_memory_entries(
        &self,
        path: &str,
        raw_entries: &Value,
    ) -> Result<ProjectMemoryRecord> {
        let project_path = canonical_project_path(path)
            .ok_or_else(|| anyhow!("project path must not be blank"))?;
        let entries = normalize_project_memory_entries(raw_entries)?;
        let content = render_project_memory_entries(&entries);
        if content.len() > MAX_PROJECT_MEMORY_BYTES {
            return Err(anyhow!(
                "project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"
            ));
        }
        self.ensure_project(&project_path, false)?;
        let updated_at = now_ms();
        self.kv_set(
            PROJECT_MEMORY_NAMESPACE,
            &project_path,
            &serde_json::json!({
                "format": "entries-v1",
                "content": content,
                "entries": entries,
                "updatedAt": updated_at
            }),
        )?;
        Ok(ProjectMemoryRecord {
            content,
            entries: Some(entries),
            updated_at,
        })
    }
}

pub(crate) fn parse_project_memory_entries(value: &Value) -> Option<Vec<ProjectMemoryEntryRecord>> {
    let entries = value.get("entries")?.as_array()?;
    entries
        .iter()
        .map(|entry| {
            Some(ProjectMemoryEntryRecord {
                id: entry.get("id")?.as_str()?.to_string(),
                title: entry.get("title")?.as_str()?.to_string(),
                content: entry.get("content")?.as_str()?.to_string(),
            })
        })
        .collect()
}

pub(crate) fn normalize_project_memory_entries(
    value: &Value,
) -> Result<Vec<ProjectMemoryEntryRecord>> {
    let entries = value
        .as_array()
        .ok_or_else(|| anyhow!("project memory entries must be an array"))?;
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        let id = entry
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow!("project memory entry id required"))?;
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let content = entry
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        if content.is_empty() {
            continue;
        }
        normalized.push(ProjectMemoryEntryRecord {
            id: id.to_string(),
            title: title.to_string(),
            content: content.to_string(),
        });
    }
    Ok(normalized)
}

pub(crate) fn render_project_memory_entries(entries: &[ProjectMemoryEntryRecord]) -> String {
    entries
        .iter()
        .map(|entry| {
            if entry.title.is_empty() {
                entry.content.clone()
            } else {
                format!("## {}\n\n{}", entry.title, entry.content)
            }
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}
