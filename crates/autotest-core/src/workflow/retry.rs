//! Re-running a failing script a bounded number of times, and recording which
//! attempt each execution was.
//!
//! Before this the run row had no notion of attempts (`exec/events.rs` wrote a
//! literal `1` into every `case.start`), so "it failed, then it passed" lived
//! only in a person's memory. The loop here is deliberately tiny: a pass, a
//! skip or a host that cannot run the script stops it — retrying an `unavailable`
//! host would just produce the same verdict N times — and each execution row
//! keeps its own `attempt`, so the flaky verdict has real history to read.

use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::exec;
use crate::state::AppState;

/// A retry budget is a knob, not a licence to loop: five attempts of a failing
/// hardware case already costs minutes.
pub const MAX_ATTEMPTS_CEILING: u32 = autotest_db::attempts::MAX_ATTEMPTS_CEILING;

fn stamp_attempt(db_path: &Path, execution_id: i64, attempt: i64) -> ApiResult<()> {
    let conn = crate::db::open(db_path)?;
    autotest_db::attempts::stamp(&conn, execution_id, attempt)?;
    Ok(())
}

/// Run one script up to `max_attempts` times. The response keeps the shape of a
/// single run under `result`, and adds the attempt ledger next to it.
pub fn run_with_attempts(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    script: &Value,
    timeout: Duration,
    max_attempts: u32,
) -> ApiResult<Value> {
    let budget = max_attempts.clamp(1, MAX_ATTEMPTS_CEILING);
    let mut attempts: Vec<Value> = Vec::new();
    let mut statuses: Vec<String> = Vec::new();
    let mut last: Option<Value> = None;
    for attempt in 1..=budget {
        let mut result = exec::execute_script(state, db_path, project_id, script, timeout)?;
        let execution_id = result
            .get("execution_id")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let status = result
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if execution_id > 0 {
            stamp_attempt(db_path, execution_id, attempt as i64)?;
        }
        if let Value::Object(ref mut map) = result {
            map.insert("attempt".to_string(), json!(attempt));
        }
        attempts.push(json!({
            "attempt": attempt,
            "execution_id": execution_id,
            "status": status,
            "failure": result.get("failure").cloned().unwrap_or(Value::Null),
        }));
        statuses.push(status.clone());
        last = Some(result);
        if !autotest_db::attempts::should_retry(
            statuses.last().map(String::as_str).unwrap_or(""),
            attempt,
            budget,
        ) {
            break;
        }
    }
    let final_status = statuses.last().cloned().unwrap_or_default();
    let saw_fail = statuses
        .iter()
        .any(|status| status == "fail" || status == "error");
    let saw_pass = statuses.iter().any(|status| status == "pass");
    Ok(json!({
        "max_attempts": budget,
        "attempts_used": attempts.len(),
        "final_status": final_status,
        // A run that failed and then passed inside one fire is flaky on sight;
        // the cross-run verdict in `workflow::flaky` is the same rule over runs.
        "flaky_within_run": saw_fail && saw_pass,
        "attempts": attempts,
        "result": last,
    }))
}
