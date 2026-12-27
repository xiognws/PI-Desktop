//! Batched dispatch and result aggregation (reusing the executor, not building a
//! second process model).
//!
//! `exec::execute_script` already creates the `executions` row, writes the
//! RunEvent stream and writes the case status back. This layer only runs several
//! scripts in a row and folds the answers into one fixed shape, with stdout and
//! stderr trimmed to something that fits in a conversation.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::exec;
use crate::state::AppState;

pub const MAX_TAIL_CHARS: usize = 2_000;
pub const MAX_RESULTS: usize = 200;

fn tail(text: &str) -> String {
    let text = text.trim();
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= MAX_TAIL_CHARS {
        return text.to_string();
    }
    format!(
        "…{}",
        chars[chars.len() - MAX_TAIL_CHARS..]
            .iter()
            .collect::<String>()
    )
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

/// The executor's run status, as this layer buckets it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Pass,
    Fail,
    Skip,
    Error,
    Cancelled,
    /// The host could not run the script at all. Not a verdict.
    Unavailable,
}

impl Outcome {
    pub fn parse(raw: &str) -> Self {
        match raw {
            "pass" => Self::Pass,
            "fail" => Self::Fail,
            "skip" => Self::Skip,
            "cancelled" => Self::Cancelled,
            "unavailable" => Self::Unavailable,
            // `error`, and anything the executor invents later, is a script-level
            // failure to run — not a case verdict.
            _ => Self::Error,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::Skip => "skip",
            Self::Error => "error",
            Self::Cancelled => "cancelled",
            Self::Unavailable => "unavailable",
        }
    }
}

/// The counters one batch produces.
///
/// Two levels, deliberately separate:
///
/// * **cases** — `pass` / `fail` / `skip`, summed from what pytest measured. These
///   are the three columns the report prints, and `total = pass + fail + skip`.
/// * **scripts** — how many scripts landed in each bucket. `error`, `cancelled` and
///   `unavailable` exist only here, because a script that never ran has no case to
///   count, and reporting it as a failing case would be a fabrication.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Tally {
    pub pass: i64,
    pub fail: i64,
    pub skip: i64,
    pub error: i64,
    pub cancelled: i64,
    pub unavailable: i64,
    pub skipped_scripts: i64,
    pub scripts: i64,
}

impl Tally {
    /// Fold one script's response in. `counts` is the executor's measured
    /// `{pass, fail, skip}`; when it is absent or empty the run status stands in for
    /// a single case.
    pub fn record(&mut self, status: &str, counts: &Value) {
        let outcome = Outcome::parse(status);
        self.scripts += 1;
        match outcome {
            Outcome::Pass | Outcome::Fail => {}
            Outcome::Skip => self.skipped_scripts += 1,
            Outcome::Error => self.error += 1,
            Outcome::Cancelled => self.cancelled += 1,
            Outcome::Unavailable => self.unavailable += 1,
        }
        let measured = counts.as_object().map(|map| map.is_empty()).unwrap_or(true);
        if !measured {
            self.pass += counts.get("pass").and_then(Value::as_i64).unwrap_or(0);
            self.fail += counts.get("fail").and_then(Value::as_i64).unwrap_or(0);
            self.skip += counts.get("skip").and_then(Value::as_i64).unwrap_or(0);
            return;
        }
        match outcome {
            Outcome::Pass => self.pass += 1,
            Outcome::Skip => self.skip += 1,
            Outcome::Fail | Outcome::Error => self.fail += 1,
            Outcome::Cancelled | Outcome::Unavailable => {}
        }
    }

    pub fn total(&self) -> i64 {
        self.pass + self.fail + self.skip
    }

    /// The `stats` object the report, the panel and the summary text all read.
    pub fn stats(&self, duration_ms: f64) -> Value {
        json!({
            // total / pass / fail / skip count pytest cases; `scripts` keeps the
            // script count, so "36 cases" and "36 scripts" are never conflated.
            "total": self.total(),
            "pass": self.pass,
            "skip": self.skip,
            "fail": self.fail,
            // Script-level buckets, never folded into the columns above.
            "error": self.error,
            "cancelled": self.cancelled,
            "unavailable": self.unavailable,
            "skipped_scripts": self.skipped_scripts,
            "scripts": self.scripts,
            "duration_ms": round1(duration_ms),
        })
    }
}

/// Run scripts one after another.
///
/// Serial on purpose: one batch shares a test environment, and running in
/// parallel lets one failure's现场 contaminate the next — which destroys exactly
/// the attribution the agent needs from the log.
pub fn run_scripts(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    scripts: &[Value],
    timeout_s: f64,
) -> ApiResult<Value> {
    let timeout = Duration::from_secs_f64(timeout_s.max(0.1));
    let mut results: Vec<Value> = Vec::new();
    let mut tally = Tally::default();
    let mut started = 0.0f64;

    for script in scripts.iter().take(MAX_RESULTS) {
        let response = exec::execute_script(state, db_path, project_id, script, timeout)?;
        let status = response
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("error")
            .to_string();
        let counts = response.get("counts").cloned().unwrap_or_else(|| json!({}));
        tally.record(&status, &counts);
        // The row reports the bucket the fold used, so the per-row status and the
        // columns can never disagree.
        let status = Outcome::parse(&status).as_str();

        let duration = response
            .get("duration_ms")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        started += duration;
        results.push(json!({
            "script_id": script.get("id").and_then(Value::as_str).unwrap_or(""),
            "script_name": script.get("name").and_then(Value::as_str).unwrap_or(""),
            "case_id": script.get("case_id").and_then(Value::as_str).unwrap_or(""),
            "execution_id": response.get("execution_id").cloned().unwrap_or(Value::Null),
            "status": status,
            "success": response.get("success").and_then(Value::as_bool).unwrap_or(false),
            // `false` means the host could not run the script at all (no
            // interpreter, or no pytest). The status is then `unavailable`, not a
            // verdict, and the reason travels with it.
            "runnable": response
                .get("runnable")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            "unavailable_reason": response
                .get("unavailable_reason")
                .cloned()
                .unwrap_or(Value::Null),
            // `false` means this script ran with third-party pytest plugins turned
            // off (the fallback the doctor takes when a plugin cannot import). The
            // run happened, but it produced fewer artefacts, and that has to be
            // visible rather than inferred from missing files.
            "plugin_autoload": response
                .get("plugin_autoload")
                .and_then(Value::as_bool)
                .unwrap_or(true),
            "duration_ms": round1(duration),
            "failure": tail(response.get("failure").and_then(Value::as_str).unwrap_or("")),
            "stdout_tail": tail(response.get("stdout").and_then(Value::as_str).unwrap_or("")),
            "stderr_tail": tail(response.get("stderr").and_then(Value::as_str).unwrap_or("")),
        }));
    }

    Ok(json!({
        "results": results,
        "stats": tally.stats(started),
        // The batch ran only if every script had an interpreter to run in. `false`
        // is the diagnostic that tells "nothing failed" apart from "nothing ran".
        "runnable": tally.unavailable == 0,
    }))
}

pub fn failed_results(payload: &Value) -> Vec<Value> {
    // One definition, in `autotest-db`: the host answers the run status with
    // the same projection (ADR 0413 step B).
    autotest_db::run_status::failed_results(payload)
}
