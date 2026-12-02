mod activation;
mod agent_capabilities;
mod artifacts;
mod audit;
mod audit_export;
mod background_tasks;
mod computer;
mod config_sync;
mod data_relocation;
mod db;
mod file_batches;
mod file_resources;
mod hooks;
mod keyboard;
mod mcp_servers;
mod memory;
mod mode_runs;
mod network_policy;
mod network_proxy;
mod notifications;
mod permission_profiles;
mod permissions;
mod pi_home;
mod plans;
mod plugin_sessions;
mod plugin_usage;
mod plugins;
mod providers;
mod review;
mod rpc;
mod runtime_tmp;
mod scheduled;
mod scratch;
mod secrets;
mod session_collaboration;
mod session_file_occupancy;
mod session_ledger;
mod session_search;
mod session_worktrees;
mod sessions;
mod state;
mod stream_rules_setting;
mod todos;
mod tool_budget;
mod tool_packages;
mod tools;
mod workflows;
mod transcripts;
#[cfg(test)]
mod test_temp;
mod turn_queue;
mod user_skills;
mod user_subagents;
mod visualizations;
mod widgets;
mod workspace;

use std::sync::Arc;
use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;

use crate::state::AppState;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    if data_relocation::run_cli()? {
        return Ok(());
    }
    if std::env::args().any(|arg| arg == tools::INTERNAL_TOOL_RUNNER_FLAG) {
        let exit_code = match tools::run_internal_tool_runner().await {
            Ok(exit_code) => exit_code,
            Err(error) => {
                eprintln!("internal tool runner failed: {error:#}");
                1
            }
        };
        std::process::exit(exit_code);
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let data_dir = pi_home::data_dir().unwrap_or_else(|| std::path::PathBuf::from(".pi-desktop"));

    std::fs::create_dir_all(&data_dir)?;
    std::fs::create_dir_all(data_dir.join("logs"))?;
    std::fs::create_dir_all(data_dir.join("plugins/installed"))?;
    std::fs::create_dir_all(data_dir.join("plugins/data"))?;
    std::fs::create_dir_all(data_dir.join("plugins/market"))?;
    std::fs::create_dir_all(data_dir.join("plugins/cache/download"))?;
    std::fs::create_dir_all(data_dir.join("cache"))?;
    std::fs::create_dir_all(data_dir.join("scratch"))?;

    let state = Arc::new(Mutex::new(AppState::open(&data_dir)?));
    tracing::info!(path = %data_dir.display(), "host-core starting");
    {
        // The installation's own standing facts (platform, temp-file location,
        // language) belong to every conversation, so they are seeded here rather
        // than left to a session that happens to mention them.
        let st = state.lock().await;
        match memory::seed_installation_facts(&st.db, &data_dir) {
            Ok(count) => tracing::info!(count, "installation memories in place"),
            Err(error) => tracing::warn!(error = %error, "could not seed installation memories"),
        }
        // Recall reads the consolidated layers before raw facts, so something
        // has to fill them while the user is not waiting on it (ADR 0426 s4).
        // The pass needs its own connection: `Database` is neither `Clone` nor
        // `Send`, and it must not hold the state lock while it works. SQLite
        // serialises the writers, and the pass only touches the memory tables.
        match crate::db::Database::open_in_dir(&data_dir) {
            Ok(handle) => memory::start_background_pass(
                handle,
                std::time::Duration::from_secs(6 * 3600),
            ),
            Err(error) => tracing::warn!(error = %error, "consolidation pass not started"),
        }
    }
    {
        // Sweep orphaned/stale session scratch dirs left behind by crashes or
        // deletions that bypassed session.delete (D114).
        let st = state.lock().await;
        // Only sweep with a real session list: an empty fallback on a db
        // error would wipe scratch dirs of sessions that still exist.
        if let Ok(list) = sessions::list_sessions(&st.db) {
            let live: std::collections::HashSet<String> = list.into_iter().map(|s| s.id).collect();
            scratch::sweep(&data_dir, &live);
            // Visualization dirs are swept for orphans only, never by age
            // (D671): live transcripts still reference their cards.
            visualizations::sweep(&data_dir, &live);
            review::sweep(&data_dir, &live);
        }
    }
    // Drop half-created worktrees, mark vanished ones, repair links after a
    // moved data directory, and remove orphans (ADR 0329).
    tokio::spawn(session_worktrees::lifecycle::reconcile(
        state.clone(),
        session_worktrees::git::GitRunner::default(),
    ));
    // Sweep expired file-occupancy leases so the table never grows unbounded
    // (ADR: concurrent sessions see each other's file occupancy).
    {
        let state_clone = state.clone();
        tokio::spawn(async move {
            let st = state_clone.lock().await;
            let now = crate::db::now_ms();
            if let Err(e) = session_file_occupancy::sweep_expired(&st.db, now) {
                tracing::warn!(error = %e, "occupancy sweep at startup failed");
            }
        });
    }
    rpc::serve(state).await
}
