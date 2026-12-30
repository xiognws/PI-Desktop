//! Running one script through a project's `exec` stage adapter.
//!
//! The recording half is the same as every other channel: one `executions` row,
//! the six-step event stream, an `execution_cases` row, the four counters and
//! the post-run listeners. Only the part that used to spawn pytest/e2e/shell is
//! replaced — by a verdict the project supplied (`manual`) or one its command
//! printed (`command`).
//!
//! A step whose adapter gives no usable verdict is `unavailable` with the reason
//! attached: inventing a pass (or a fail) from a broken adapter would be worse
//! than saying the step could not be judged.

use super::*;
use crate::workflow::adapters::{self, Kind, Spec};

#[allow(clippy::too_many_arguments)]
pub(super) fn execute_stage_adapter(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    script: &Value,
    script_id: &str,
    script_name: &str,
    script_path: &Path,
    timeout: Duration,
    spec: &Spec,
) -> ApiResult<Value> {
    let executor_name = "stage-adapter";
    let channel = "adapter";
    let mut rec = Recorder::open_db(
        state,
        db_path,
        project_id,
        script_name,
        executor_name,
        channel,
    )?;
    let execution_id = rec.execution_id();
    // Reads configuration only (the manual verdict); every write goes through
    // the recorder, which under `--stdio-exec` is stdout instead of a table.
    let conn = config_conn(db_path)?;

    let run_id = format!("run_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let case_id = script
        .get("case_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(script_id)
        .to_string();
    let language = script
        .get("language")
        .and_then(Value::as_str)
        .unwrap_or("python")
        .to_string();

    rec.append(run_start(&run_id, project_id, &case_id, channel))?;
    rec.append(case_start(&run_id, &case_id))?;
    let label = format!("stage adapter {}", spec.kind.as_str());
    rec.append(step_start(&run_id, &case_id, &label, "act"))?;

    let started = Instant::now();
    let project_dir = db_path.parent().map(Path::to_path_buf).unwrap_or_default();
    let outcome: (String, Option<String>) = match spec.kind {
        Kind::Manual => match adapters::manual(&conn, "exec")? {
            Some(payload) => match adapters::manual_verdict(&payload, script_id) {
                Ok((status, message)) => (status, message),
                Err(reason) => ("unavailable".to_string(), Some(reason)),
            },
            None => (
                "unavailable".to_string(),
                Some("exec 阶段由手工接管，但还没有填写手工结果".to_string()),
            ),
        },
        Kind::Command | Kind::Http | Kind::Mcp => {
            let content = std::fs::read(script_path)
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default();
            let input = json!({
                "stage": "exec",
                "project_id": project_id,
                "execution_id": execution_id,
                "case_id": case_id,
                "script": {
                    "id": script_id,
                    "name": script_name,
                    "language": language,
                    "path": script_path.to_string_lossy(),
                    "content": content.chars().take(20_000).collect::<String>(),
                },
                "timeout_s": timeout.as_secs_f64(),
            });
            match adapters::run_adapter(spec, &project_dir, &input) {
                Ok(verdict) => {
                    let status = verdict
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if matches!(status.as_str(), "pass" | "fail" | "skip" | "unavailable") {
                        let message = verdict
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        (status, message)
                    } else {
                        (
                            "unavailable".to_string(),
                            Some(format!("exec 适配器没有给出合法 status（收到 {status:?}）")),
                        )
                    }
                }
                Err(error) => (
                    "unavailable".to_string(),
                    Some(format!("exec 适配器未给出判定：{error}")),
                ),
            }
        }
        Kind::Builtin => (
            // Never reached: the caller only enters when the adapter is not builtin.
            "unavailable".to_string(),
            Some("exec 适配器记录异常（builtin）".to_string()),
        ),
    };

    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    let (status, failure) = outcome;
    let counts = match status.as_str() {
        "pass" => Counts {
            pass: 1,
            fail: 0,
            skip: 0,
        },
        "skip" => Counts {
            pass: 0,
            fail: 0,
            skip: 1,
        },
        "unavailable" => Counts::default(),
        _ => Counts {
            pass: 0,
            fail: 1,
            skip: 0,
        },
    };
    rec.append(step_end(
        &run_id,
        &case_id,
        &status,
        total_ms,
        json!({
            "adapter": spec.to_json(),
            "message": failure,
        }),
    ))?;
    // 通过时适配器给的 message 只是说明（「http 适配器看到脚本 …」），不是失败原因。
    // 写进 case.end.failure 会让详情页在绿灯的执行上画一条红色「失败原因」；
    // 说明文字仍留在 step.end 的 detail.message 里。
    let event_failure = if status == "pass" {
        None
    } else {
        failure.as_deref()
    };
    rec.append(case_end(
        &run_id,
        &case_id,
        &status,
        total_ms,
        event_failure,
    ))?;
    rec.append(run_end(&run_id, &status, &counts, total_ms))?;

    let status_label = match status.as_str() {
        "pass" => "已完成",
        "skip" => "已取消",
        "unavailable" => "无法执行",
        _ => "失败",
    };
    let case_result_text = match status.as_str() {
        "pass" => "通过",
        "skip" => "跳过",
        "unavailable" => "未执行",
        _ => "失败",
    };
    let listener_warnings = rec.finish(Finish {
        script_id,
        case_id: &case_id,
        status_label,
        case_result: case_result_text,
        status: &status,
        counts,
        failure: failure.clone(),
        duration_ms: total_ms,
        write_case_row: true,
        run_listeners: true,
    })?;

    let stored_events = rec.replay()?;
    Ok(json!({
        "stdout": "",
        "stderr": "",
        "returncode": None::<i32>,
        "success": status == "pass",
        "runnable": status != "unavailable",
        "unavailable_reason": if status == "unavailable" { failure.clone() } else { None },
        "executor": executor_name,
        "channel": channel,
        "adapter": spec.to_json(),
        "execution_id": execution_id,
        "run_id": run_id,
        "status": status,
        "counts": { "pass": counts.pass, "fail": counts.fail, "skip": counts.skip },
        "total": counts.total(),
        "status_label": case_result_text,
        "failure": failure,
        "duration_ms": round1(total_ms),
        "events": stored_events,
        "listeners": { "warnings": listener_warnings },
    }))
}
