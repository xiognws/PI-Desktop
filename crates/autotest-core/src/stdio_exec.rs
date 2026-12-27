//! `--stdio-exec`: run one script as a pure executor child (ADR 0413 step D5).
//!
//! One task in on stdin, one NDJSON line per RunEvent out on stdout, and a
//! final `exec.done` line carrying the verdict the host writes. The child opens
//! **no** database connection for writing: `Recorder` switches to its stdio
//! backend, the execution row, its events, the result columns and the bench
//! leases all belong to the host that spawned this process. Cancellation is the
//! host terminating this process; the timeout still applies inside the child.
//!
//! Task line: `{"executionId":12,"projectId":"p","dbPath":"…/data.db",
//!              "script":{…scripts row…},"timeoutS":60}`
//! Exit: 0 when the run finished (any verdict), non-zero when it could not run.

use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};

use crate::state::AppState;

pub async fn serve(state: &AppState) -> anyhow::Result<()> {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let task: Value = serde_json::from_str(input.trim())
        .map_err(|error| anyhow::anyhow!("stdio-exec 请求不是 JSON: {error}"))?;
    let execution_id =
        task.get("executionId")
            .and_then(Value::as_u64)
            .filter(|id| *id > 0)
            .ok_or_else(|| anyhow::anyhow!("stdio-exec 缺少 executionId"))? as u32;
    let project_id = task
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("stdio-exec 缺少 projectId"))?
        .to_string();
    let db_path = PathBuf::from(
        task.get("dbPath")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| anyhow::anyhow!("stdio-exec 缺少 dbPath"))?,
    );
    let script = task
        .get("script")
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("stdio-exec 缺少 script"))?;
    let timeout_s = task
        .get("timeoutS")
        .and_then(Value::as_u64)
        .unwrap_or(60)
        .clamp(1, 3600);

    crate::exec::set_stdio_exec(execution_id);
    let outcome = crate::exec::execute_script(
        state,
        &db_path,
        &project_id,
        &script,
        Duration::from_secs(timeout_s),
    );
    match outcome {
        Ok(_) => Ok(()),
        Err(error) => {
            let line = json!({
                "type": "exec.error",
                "executionId": execution_id,
                "error": error.detail,
            });
            let stdout = std::io::stdout();
            let mut handle = stdout.lock();
            let _ = writeln!(handle, "{line}");
            let _ = handle.flush();
            Err(anyhow::anyhow!("{}", error.detail))
        }
    }
}
