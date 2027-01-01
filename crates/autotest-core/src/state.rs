//! Shared service state: where files live, the workspace change a user queued,
//! the environment probe cache, and the executions currently running.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

use serde_json::Value;

use crate::api::repo_progress::SharedRepoProgress;
use crate::config::Paths;
use crate::exec::CancelFlag;

pub struct AppState {
    /// Rebinding the workspace only takes effect on the next start, so a running
    /// process keeps one consistent view of where projects live.
    pub paths: RwLock<Paths>,
    pub pending_workspace: Mutex<String>,
    /// The repository URL chosen on the settings page, persisted as JSON.
    pub pending_framework_repo_url: Mutex<String>,
    /// Serialises clone / pull / commit / push so two requests cannot race.
    pub git_lock: Mutex<()>,
    /// Progress of the clone or pull holding `git_lock`. A first clone takes
    /// minutes on the internal network, so the settings page polls this instead
    /// of showing an indeterminate spinner.
    pub repo_progress: SharedRepoProgress,
    pub env_cache: Mutex<HashMap<String, (Instant, Value)>>,
    /// `"<project_id>:<execution_id>"` → the flag the runner polls. Execution ids
    /// are per project database, so the key needs both halves.
    pub runs: Mutex<HashMap<String, Arc<CancelFlag>>>,
    /// `"<project_id>:<resource>"` → the lease this process holds and who holds
    /// it. A script run inside a plan fire inherits the fire's lease instead of
    /// taking the same bench twice; two single runs still conflict in the
    /// database, as they should.
    pub held_resources: Mutex<HashMap<String, (i64, String)>>,
}

impl AppState {
    pub fn new(paths: Paths) -> Arc<Self> {
        let pending = paths.pending_workspace();
        let pending_url = paths.pending_framework_repo_url();
        Arc::new(Self {
            paths: RwLock::new(paths),
            pending_workspace: Mutex::new(pending),
            pending_framework_repo_url: Mutex::new(pending_url),
            git_lock: Mutex::new(()),
            repo_progress: crate::api::repo_progress::new_shared(),
            env_cache: Mutex::new(HashMap::new()),
            runs: Mutex::new(HashMap::new()),
            held_resources: Mutex::new(HashMap::new()),
        })
    }

    pub fn paths(&self) -> Paths {
        self.paths.read().expect("paths lock").clone()
    }

    fn run_key(project_id: &str, execution_id: u32) -> String {
        format!("{project_id}:{execution_id}")
    }

    pub fn register_run(&self, project_id: &str, execution_id: u32, flag: Arc<CancelFlag>) {
        self.runs
            .lock()
            .expect("runs lock")
            .insert(Self::run_key(project_id, execution_id), flag);
    }

    fn resource_key(project_id: &str, name: &str) -> String {
        format!("{project_id}:{name}")
    }

    /// Remember that this process holds `name` in `project_id` as `holder`.
    pub fn hold_resource(&self, project_id: &str, name: &str, lease_id: i64, holder: &str) {
        self.held_resources
            .lock()
            .expect("held resources lock")
            .insert(
                Self::resource_key(project_id, name),
                (lease_id, holder.to_string()),
            );
    }

    /// The lease this process holds for `name`, if any: `(lease_id, holder)`.
    pub fn held_lease(&self, project_id: &str, name: &str) -> Option<(i64, String)> {
        self.held_resources
            .lock()
            .expect("held resources lock")
            .get(&Self::resource_key(project_id, name))
            .cloned()
    }

    pub fn drop_resource(&self, project_id: &str, name: &str) {
        self.held_resources
            .lock()
            .expect("held resources lock")
            .remove(&Self::resource_key(project_id, name));
    }

    pub fn clear_run(&self, project_id: &str, execution_id: u32) {
        self.runs
            .lock()
            .expect("runs lock")
            .remove(&Self::run_key(project_id, execution_id));
    }

    /// Ask a running executor to stop. `false` means it already finished — the
    /// route answers 409 rather than pretending the stop worked.
    pub fn cancel_run(&self, project_id: &str, execution_id: u32) -> bool {
        let flag = self
            .runs
            .lock()
            .expect("runs lock")
            .get(&Self::run_key(project_id, execution_id))
            .cloned();
        match flag {
            Some(flag) => {
                flag.cancel("cancelled by user");
                true
            }
            None => false,
        }
    }

    /// True while any execution of this project is still running: deleting a
    /// project mid-run would move the database out from under the writer.
    pub fn is_project_running(&self, project_id: &str) -> bool {
        let prefix = format!("{project_id}:");
        self.runs
            .lock()
            .expect("runs lock")
            .keys()
            .any(|key| key.starts_with(&prefix))
    }
}
