#![allow(unused_imports)]

pub(crate) use anyhow::{anyhow, Context, Result};
pub(crate) use rusqlite::{params, Connection, OptionalExtension};
pub(crate) use serde::Serialize;
pub(crate) use serde_json::Value;
pub(crate) use std::path::{Path, PathBuf};

/// Current SQLite schema version.
pub const SCHEMA_VERSION: i64 = 39;

/// Absolute approval deadline for a newly submitted Plan or Goal proposal.
pub const PLAN_APPROVAL_TIMEOUT_MS: i64 = 30 * 60 * 1000;

/// Durable notification rows kept globally.
pub const NOTIFICATION_KEEP: i64 = 200;

mod memory_entries_retire_migration;
mod memory_injected_count_migration;
mod memory_layer_migration;
mod migration_lock;
mod migrations;
mod mode_runs_migration;
mod model;
mod model_discovery_migration;
mod plugin_providers_migration;
mod project_groups;
mod project_path_migration;
mod repositories;
mod schema;
mod session_collaboration_migration;
mod session_fast_mode_migration;
mod session_file_occupancy_migration;
mod session_ledger_migration;
mod session_smart_mode_migration;
mod session_title_source_migration;
mod superagent_state_migration;
mod todo_graph_migration;
mod tool_image_storage_migration;
mod worktree_migration;
pub(crate) use memory_entries_retire_migration::migrate_v32_to_v33;
pub(crate) use memory_injected_count_migration::migrate_v36_to_v37;
pub(crate) use memory_layer_migration::{ensure_memory_layer_columns, migrate_v37_to_v38};
pub(crate) use migrations::{
    archive_legacy_db, create_migration_backup, migrate_and_validate_top_level_mode,
    migrate_app_settings, migrate_v10_to_v15, migrate_v11_to_v15, migrate_v12_to_v15,
    migrate_v13_to_v15, migrate_v14_to_v15, migrate_v17_to_v18, migrate_v18_to_v19,
    migrate_v19_to_v20, migrate_v20_to_v21, migrate_v29_to_v30, migrate_v7_to_v8,
    migrate_v8_to_v15, migrate_v9_to_v15, migration_backup_path, validate_session_modes,
};
pub(crate) use mode_runs_migration::MODE_RUNS_SCHEMA;
pub(crate) use model::PlanWorkRow;
pub use model::{Database, ProjectMemoryEntryRecord, ProjectMemoryRecord, ProjectRecord};
pub use project_groups::{
    ProjectGroupContextRecord, ProjectGroupRecord, ProjectGroupRoot, RemoteWorkspace,
    REMOTE_PROJECT_PREFIX,
};
pub(crate) use repositories::{
    canonical_project_path, normalize_project_path, project_display_name,
    strip_obsolete_plan_approval_permission_mode, upsert_project_row, MAX_PROJECT_MEMORY_BYTES,
    OBSOLETE_PLAN_APPROVAL_PERMISSION_MODE,
};
pub(crate) use schema::{
    MEMORIES_DDL, MEMORIES_FTS_DDL, PLAN_APPROVALS_SCHEMA, SCHEMA_LATEST, SESSION_TODO_DDL,
};
pub(crate) use session_fast_mode_migration::migrate_v26_to_v27;
pub(crate) use session_file_occupancy_migration::{
    ensure_session_file_occupancy_table, migrate_v35_to_v36,
};
pub(crate) use session_ledger_migration::{ensure_session_ledger_table, migrate_v34_to_v35};
pub(crate) use session_smart_mode_migration::{ensure_smart_mode_column, migrate_v33_to_v34};
pub(crate) use session_title_source_migration::migrate_v22_to_v23;
pub(crate) use superagent_state_migration::{
    ensure_superagent_state_table, migrate_v38_to_v39, SUPERAGENT_STATE_DDL,
};
pub(crate) use worktree_migration::{migrate_v23_to_v24, WORKTREE_DDL};

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Parse an RFC3339 timestamp into epoch ms, falling back to `now`.
pub fn ts_to_ms(value: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(value)
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|_| now_ms())
}

/// Epoch ms -> RFC3339 (UTC, `Z` suffix) for the wire format.
pub fn ms_to_ts(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_else(chrono::Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
#[path = "db/project_path_tests.rs"]
mod project_path_tests;
