//! Runs one script and records the run as a RunEvent stream.
//!
//! The stream (schema v1) is the contract the panel, the report and the log
//! analysis all read, so this module keeps the same event shapes, the same
//! `executions` / `execution_cases` writes, and the same pass/fail/skip rules as
//! the Python executor it replaces — including the two that matter most:
//!
//! * a pytest run whose only tests were skipped is a *skip*, not a pass — in the
//!   run summary **and** in the `executions` row the list page renders;
//! * a host that cannot run the script (no interpreter, no pytest, or a `.deps`
//!   tree built for a different CPython) is `unavailable` with its reason, never a
//!   failure. A report must not put a verdict on a case that never ran.

mod adapter;
mod browser;
mod command;
mod e2e;
mod events;
mod python;
mod python_env;
mod recorder;

pub use events::{read_events, EventLog};
pub use python::execute_script;
pub use python_env::doctor;
#[cfg(test)]
pub use recorder::{capture_protocol_lines, clear_stdio_exec};
pub use recorder::{config_conn, is_stdio_exec, set_stdio_exec, Finish, Recorder};
// The ABI-tag helpers and the environment lock are exercised from the test
// modules only; the paths stay `crate::exec::*` so those call sites did not move
// with the split.
#[cfg(test)]
pub use python_env::{
    deps_conflict, deps_tag, interpreter_tag, tag_version, test_env_lock, DepsTree, Doctor,
};

// Items one channel module borrows from another. Binding them here keeps every
// submodule's `use super::*;` sufficient, so no call site changed shape when the
// single file became a directory.
use browser::{ab_step_end, ab_step_start, execute_agent_browser, AbCtx};
use command::execute_command;
use e2e::execute_e2e;
use events::{case_end, case_start, event_base, round1, run_end, run_start, step_end, step_start};
use python::{tail, ChildOutcome};
use python_env::service_root;

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::Utc;
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::config;
use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

pub const SCHEMA_VERSION: i64 = 1;
const STEP_ID: &str = "run-script";
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const OUTPUT_LIMIT: usize = 20_000;

/// One run's cancellation handle. The route flips it; the poll loop sees it and
/// kills the child within one poll interval.
#[derive(Debug, Default)]
pub struct CancelFlag {
    cancelled: AtomicBool,
    reason: Mutex<String>,
}

impl CancelFlag {
    pub fn cancel(&self, reason: &str) {
        *self.reason.lock().expect("reason lock") = reason.to_string();
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub fn reason(&self) -> String {
        self.reason.lock().expect("reason lock").clone()
    }
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Counts {
    pub pass: i64,
    pub fail: i64,
    pub skip: i64,
}

impl Counts {
    fn total(self) -> i64 {
        self.pass + self.fail + self.skip
    }
}

/// The numbers one `executions` row keeps.
///
/// The execution list page, the detail drawer and the report all read these off the
/// row, so they use the run summary's vocabulary and nothing else:
/// `total = passed + failed + skipped`, with a skip in its own column. Writing
/// `passed = pass + skip` here is what made a skeleton-only run print "总数 1 |
/// 通过 1" while the summary next to it said "1/1 通过（1 条骨架跳过）".
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ExecutionColumns {
    pub total: i64,
    pub passed: i64,
    pub failed: i64,
    pub skipped: i64,
}

impl ExecutionColumns {
    pub fn of(counts: &Counts) -> Self {
        Self {
            total: counts.total(),
            passed: counts.pass,
            failed: counts.fail,
            skipped: counts.skip,
        }
    }
}

/// Write a run's result columns. One call site, so the three numbers can never be
/// assembled from two different conventions.
pub fn write_execution_columns(
    conn: &rusqlite::Connection,
    execution_id: u32,
    status_label: &str,
    columns: ExecutionColumns,
) -> ApiResult<()> {
    conn.execute(
        "UPDATE executions SET status = ?1, finished_at = CURRENT_TIMESTAMP, total = ?2, \
         passed = ?3, failed = ?4, skipped = ?5, running = 0, replay_hits = 0, \
         model_calls = 0 WHERE id = ?6",
        rusqlite::params![
            status_label,
            columns.total,
            columns.passed,
            columns.failed,
            columns.skipped,
            execution_id
        ],
    )?;
    Ok(())
}

/// `GET /api/projects/{id}/executions/{execution_id}` payload helper: the run
/// row plus its event stream.
pub fn execution_with_events(db_path: &Path, execution_id: u32) -> ApiResult<Option<Value>> {
    let conn = db::open(db_path)?;
    let Some(execution) = db::query_one(
        &conn,
        "SELECT * FROM executions WHERE id = ?1",
        [execution_id],
    )?
    else {
        return Ok(None);
    };
    // The retry ledger lives in execution_cases.attempt (see autotest_db::attempts).
    let mut execution = execution;
    autotest_db::attempts::attach(&conn, std::slice::from_mut(&mut execution));
    // The triage decision for this execution, same helper the list uses.
    autotest_db::verdicts::attach(&conn, std::slice::from_mut(&mut execution));
    let events = EventLog::new(&conn, execution_id).replay()?;
    Ok(Some(json!({ "execution": execution, "events": events })))
}
