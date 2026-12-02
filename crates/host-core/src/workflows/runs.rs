//! Workflow runs on disk: what happened, and where to continue (ADR 0433).
//!
//! A run is a JSON file per run under `<dataDir>/workflow-runs/`, written after each
//! step. Three things depend on it being a file rather than memory:
//!
//! * **Resume.** A run that died mid-way continues at the first step that is not
//!   `completed`, instead of paying for the completed ones again.
//! * **A view.** "Which step failed" is the only useful question about a failed run
//!   of six, and it should be answerable after the process that ran it is gone.
//! * **Honesty about what did not happen.** A step recorded as skipped stays
//!   skipped: resuming must not silently retry it as if nothing had been attempted.
//!
//! Writes are atomic (`.partial` then rename) so a crash during a write leaves the
//! previous state, not a truncated file. A file that cannot be parsed is reported
//! with its id instead of being deleted: a run record is evidence.

use std::path::{Path, PathBuf};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Where runs live, under the data directory.
pub const RUN_DIR: &str = "workflow-runs";

/// Most runs `list` returns, newest first.
pub const MAX_LISTED_RUNS: usize = 50;

/// One step's recorded outcome.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepRecord {
    pub id: String,
    /// `pending` | `running` | `completed` | `failed` | `skipped`.
    pub state: String,
    #[serde(default)]
    pub agents: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at: i64,
}

/// One run's record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunState {
    pub run_id: String,
    pub workflow_id: String,
    pub session_id: String,
    #[serde(default)]
    pub inputs: Value,
    #[serde(default)]
    pub steps: Vec<StepRecord>,
    #[serde(default)]
    pub started_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    /// True once the run has stopped, whatever the reason.
    #[serde(default)]
    pub finished: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<String>,
}

impl RunState {
    /// Steps a resumed run must not execute again.
    ///
    /// Only `completed` counts. A `failed` step is retried on resume — the point of
    /// resuming is usually that the failure was transient — and a `skipped` step is
    /// retried too, because whatever skipped it may now be able to run.
    pub fn completed_steps(&self) -> Vec<String> {
        self.steps
            .iter()
            .filter(|step| step.state == "completed")
            .map(|step| step.id.clone())
            .collect()
    }

    /// The recorded output of a completed step, for substituting into a later one.
    pub fn output_of(&self, step: &str) -> Option<String> {
        self.steps
            .iter()
            .find(|record| record.id == step && record.state == "completed")
            .and_then(|record| record.output.clone())
    }

    pub fn is_finished(&self) -> bool {
        self.finished
    }
}

/// `run-<timestamp>-<counter>`: sortable, and unique without a random source.
pub fn new_run_id(now_ms: i64, counter: u32) -> String {
    format!("run-{now_ms}-{counter}")
}

fn run_path(root: &Path, run_id: &str) -> Result<PathBuf> {
    // The id becomes a file name, so it is checked before it is joined.
    if run_id.is_empty()
        || run_id.len() > 96
        || run_id.contains('/')
        || run_id.contains(std::path::MAIN_SEPARATOR)
        || run_id.contains("..")
        || !run_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return Err(anyhow!("INVALID_ARGUMENT: run id is not a file name"));
    }
    Ok(root.join(format!("{run_id}.json")))
}

/// Write one run, atomically.
pub fn save(root: &Path, run: &RunState) -> Result<()> {
    std::fs::create_dir_all(root)?;
    let path = run_path(root, &run.run_id)?;
    let partial = path.with_extension("json.partial");
    let bytes = serde_json::to_vec_pretty(run)?;
    std::fs::write(&partial, bytes)?;
    std::fs::rename(&partial, &path)?;
    Ok(())
}

/// Read one run.
pub fn load(root: &Path, run_id: &str) -> Result<RunState> {
    let path = run_path(root, run_id)?;
    let text = std::fs::read_to_string(&path)
        .map_err(|error| anyhow!("RUN_NOT_FOUND: {run_id}: {error}"))?;
    serde_json::from_str::<RunState>(&text)
        .map_err(|error| anyhow!("RUN_UNREADABLE: {run_id}: {error}"))
}

/// Record one step's outcome on a run and rewrite the file.
pub fn record_step(
    root: &Path,
    run_id: &str,
    step: StepRecord,
    failed_step: Option<String>,
    finished: bool,
    now_ms: i64,
) -> Result<RunState> {
    let mut run = load(root, run_id)?;
    match run.steps.iter_mut().find(|record| record.id == step.id) {
        Some(existing) => *existing = step,
        None => run.steps.push(step),
    }
    run.updated_at = now_ms;
    if let Some(step) = failed_step {
        run.failed_step = Some(step);
    }
    if finished {
        run.finished = true;
    }
    save(root, &run)?;
    Ok(run)
}

/// Newest first, and a file that does not parse is reported rather than dropped.
pub fn list(root: &Path) -> Vec<Value> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    // The id starts with a timestamp, so a name sort is a newest-first sort.
    paths.sort();
    paths.reverse();
    paths
        .into_iter()
        .take(MAX_LISTED_RUNS)
        .map(|path| {
            let name = path
                .file_stem()
                .map(|value| value.to_string_lossy().into_owned())
                .unwrap_or_default();
            match std::fs::read_to_string(&path)
                .ok()
                .and_then(|text| serde_json::from_str::<RunState>(&text).ok())
            {
                Some(run) => serde_json::json!({
                    "runId": run.run_id,
                    "workflowId": run.workflow_id,
                    "sessionId": run.session_id,
                    "finished": run.finished,
                    "failedStep": run.failed_step,
                    "startedAt": run.started_at,
                    "updatedAt": run.updated_at,
                    "steps": run.steps.len(),
                }),
                None => serde_json::json!({
                    "runId": name,
                    "unreadable": true,
                }),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(root: &Path) -> RunState {
        let run = RunState {
            run_id: new_run_id(1_700_000_000_000, 1),
            workflow_id: "review".into(),
            session_id: "s1".into(),
            inputs: serde_json::json!({ "target": "a.ts" }),
            steps: Vec::new(),
            started_at: 1,
            updated_at: 1,
            finished: false,
            failed_step: None,
        };
        save(root, &run).unwrap();
        run
    }

    #[test]
    fn a_run_round_trips_and_records_each_step() {
        let dir = tempfile::tempdir().unwrap();
        let run = state(dir.path());

        record_step(
            dir.path(),
            &run.run_id,
            StepRecord {
                id: "read".into(),
                state: "completed".into(),
                agents: 1,
                output: Some("the file".into()),
                error: None,
                updated_at: 2,
            },
            None,
            false,
            2,
        )
        .unwrap();
        record_step(
            dir.path(),
            &run.run_id,
            StepRecord {
                id: "report".into(),
                state: "failed".into(),
                agents: 0,
                output: None,
                error: Some("model refused".into()),
                updated_at: 3,
            },
            Some("report".into()),
            true,
            3,
        )
        .unwrap();

        let loaded = load(dir.path(), &run.run_id).unwrap();
        assert_eq!(loaded.completed_steps(), vec!["read".to_string()]);
        assert_eq!(loaded.output_of("read").as_deref(), Some("the file"));
        assert_eq!(loaded.failed_step.as_deref(), Some("report"));
        assert!(loaded.is_finished());
    }

    #[test]
    fn recording_the_same_step_twice_updates_rather_than_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let run = state(dir.path());
        for (state_name, output) in [("running", None), ("completed", Some("done"))] {
            record_step(
                dir.path(),
                &run.run_id,
                StepRecord {
                    id: "read".into(),
                    state: state_name.into(),
                    agents: 0,
                    output: output.map(str::to_string),
                    error: None,
                    updated_at: 2,
                },
                None,
                false,
                2,
            )
            .unwrap();
        }
        let loaded = load(dir.path(), &run.run_id).unwrap();
        assert_eq!(loaded.steps.len(), 1);
        assert_eq!(loaded.steps[0].state, "completed");
        assert_eq!(loaded.completed_steps(), vec!["read".to_string()]);
    }

    #[test]
    fn a_failed_or_skipped_step_is_not_treated_as_done_on_resume() {
        let dir = tempfile::tempdir().unwrap();
        let run = state(dir.path());
        for (id, state_name) in [("a", "completed"), ("b", "failed"), ("c", "skipped")] {
            record_step(
                dir.path(),
                &run.run_id,
                StepRecord {
                    id: id.into(),
                    state: state_name.into(),
                    agents: 0,
                    output: None,
                    error: None,
                    updated_at: 2,
                },
                None,
                false,
                2,
            )
            .unwrap();
        }
        let loaded = load(dir.path(), &run.run_id).unwrap();
        assert_eq!(loaded.completed_steps(), vec!["a".to_string()]);
    }

    #[test]
    fn listing_is_newest_first_and_reports_unreadable_files() {
        let dir = tempfile::tempdir().unwrap();
        for (index, now) in [(1u32, 1_700_000_000_000i64), (2, 1_700_000_001_000)] {
            save(
                dir.path(),
                &RunState {
                    run_id: new_run_id(now, index),
                    workflow_id: "review".into(),
                    session_id: "s1".into(),
                    inputs: serde_json::Value::Null,
                    steps: Vec::new(),
                    started_at: now,
                    updated_at: now,
                    finished: false,
                    failed_step: None,
                },
            )
            .unwrap();
        }
        std::fs::write(dir.path().join("run-broken.json"), "{ not json").unwrap();

        let rows = list(dir.path());
        assert_eq!(rows.len(), 3, "{rows:?}");
        assert_eq!(rows[0]["runId"], serde_json::json!("run-broken"));
        assert_eq!(rows[0]["unreadable"], serde_json::json!(true));
        assert_eq!(
            rows[1]["runId"],
            serde_json::json!(new_run_id(1_700_000_001_000, 2))
        );
        assert_eq!(
            rows[2]["runId"],
            serde_json::json!(new_run_id(1_700_000_000_000, 1))
        );
    }

    #[test]
    fn a_run_id_that_is_not_a_file_name_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let error = load(dir.path(), "../escape").expect_err("refused");
        assert!(error.to_string().contains("not a file name"), "{error}");
    }

    #[test]
    fn a_save_leaves_no_partial_file_behind() {
        let dir = tempfile::tempdir().unwrap();
        let run = state(dir.path());
        save(dir.path(), &run).unwrap();
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".partial"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }
}
