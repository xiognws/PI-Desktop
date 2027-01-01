/// Return from the calling test when this environment cannot follow directory
/// links. The tests that need a link to resolve still run unchanged wherever
/// the filesystem is real; where a command sandbox breaks link resolution,
/// they say so instead of reporting a product failure.
#[cfg(test)]
macro_rules! skip_without_dir_links {
    () => {
        if !$crate::session_worktrees::test_support::dir_links_supported() {
            eprintln!(
                "skipping {}: directory links cannot be followed in this environment",
                module_path!()
            );
            return;
        }
    };
}

/// Return from the calling test when this environment cannot remove a
/// non-empty directory tree with `std::fs::remove_dir_all`.
#[cfg(test)]
macro_rules! skip_without_recursive_removal {
    () => {
        if !$crate::session_worktrees::test_support::recursive_removal_supported() {
            eprintln!(
                "skipping {}: recursive directory removal is blocked in this environment",
                module_path!()
            );
            return;
        }
    };
}

mod activation;
mod agent_capabilities;
mod artifacts;
mod atomic_json;
mod audit;
mod autotest;
mod background_tasks;
mod browser_keychain;
mod computer;
mod config_sync;
mod data_relocation;
mod db;
mod eventbus;
mod file_batches;
mod file_resources;
mod file_time;
mod git_diff;
mod keyboard;
mod knowledge;
mod local_inference;
mod local_time;
mod mcp_servers;
mod memory;
mod mode_runs;
mod network_policy;
mod network_proxy;
mod notifications;
mod permissions;
mod pi_home;
mod plans;
mod plugin_agent;
mod plugin_sessions;
mod plugin_usage;
mod plugins;
mod project_search;
mod provider_retry;
mod providers;
mod restart_recovery;
mod retired_settings;
mod review;
mod rpc;
mod scheduled;
mod scratch;
mod secrets;
mod session_artifacts;
mod session_collaboration;
mod session_experts;
mod session_goals;
mod session_search;
mod session_worktrees;
mod sessions;
mod settings_sync;
#[cfg(any(windows, test))]
mod ssh_askpass;
mod state;
mod task_slot;
#[cfg(test)]
mod test_temp;
mod timestamps;
mod todos;
mod tool_budget;
mod tool_result_readback;
mod tools;
mod transcripts;
mod turn_permissions;
mod turn_queue;
mod user_skills;
mod user_subagents;
mod visualizations;
#[cfg(windows)]
mod windows_relative;
mod workspace;

use std::sync::Arc;
use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;

use crate::state::AppState;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    if std::env::var_os("PI_DESKTOP_SSH_ASKPASS_PIPE").is_some() {
        return ssh_askpass::run().await;
    }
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

    // Before any window is measured: computer use reports and clicks in
    // physical desktop pixels, which only holds when the process is per-monitor
    // DPI aware. Declaring it here is the single earliest safe point.
    #[cfg(target_os = "windows")]
    computer::declare_process_awareness();

    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let data_dir = crate::pi_home::data_dir().unwrap_or_else(|| std::path::PathBuf::from("."));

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
            Ok(handle) => memory::start_background_pass(handle, memory::RAW_OBSERVATION_INTERVAL),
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
            session_artifacts::sweep(&st.db, &live);
            tools::hashline::sweep(&data_dir, &live);
        }
    }
    // Drop half-created worktrees, mark vanished ones, repair links after a
    // moved data directory, and remove orphans (ADR 0329).
    tokio::spawn(session_worktrees::lifecycle::reconcile(
        state.clone(),
        session_worktrees::git::GitRunner::default(),
    ));
    rpc::serve(state).await
}
