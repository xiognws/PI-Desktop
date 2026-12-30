//! The `command` channel: run an arbitrary shell command and judge it by exit code.
//!
//! This channel exists because the workbench is a *test* platform, not only a
//! pytest front-end: a flash script, a `curl` probe, a vendor CLI or a bench
//! reset command is a perfectly good test case. The command text is the script
//! file's content and runs through the platform shell — `cmd /C` on Windows,
//! `sh -c` elsewhere — with the same envelope every other channel emits:
//!
//! * exit 0 → `pass`; any other exit → `fail` with the stderr tail;
//! * a shell that cannot be spawned is `unavailable` (host problem, not a verdict);
//! * timeout or cancel kills the child and reports `fail` / `cancelled`.
//!
//! Unlike every other channel this one runs arbitrary code by design: it is
//! opt-in per script (`language = command`), never a fallback.

use super::*;

fn shell_command(command_text: &str) -> Command {
    if cfg!(windows) {
        let mut command = Command::new("cmd");
        command.arg("/C").arg(command_text);
        command
    } else {
        let mut command = Command::new("sh");
        command.arg("-c").arg(command_text);
        command
    }
}

fn read_pipe(handle: Option<impl Read + Send + 'static>) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut text = String::new();
        if let Some(mut handle) = handle {
            let mut bytes = Vec::new();
            let _ = handle.read_to_end(&mut bytes);
            text = String::from_utf8_lossy(&bytes).into_owned();
        }
        text
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn execute_command(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    script: &Value,
    script_id: &str,
    script_name: &str,
    script_path: &Path,
    timeout: Duration,
    executor_name: &str,
    channel: &str,
) -> ApiResult<Value> {
    let mut rec = Recorder::open_db(
        state,
        db_path,
        project_id,
        script_name,
        executor_name,
        channel,
    )?;
    let execution_id = rec.execution_id();

    let run_id = format!("run_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let case_id = script
        .get("case_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(script_id)
        .to_string();

    let cancel = rec.cancel();
    rec.append(run_start(&run_id, project_id, &case_id, channel))?;
    rec.append(case_start(&run_id, &case_id))?;

    let command_text = std::fs::read(script_path)
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .unwrap_or_default()
        .trim()
        .to_string();
    let label = format!("command {script_name}");
    rec.append(step_start(&run_id, &case_id, &label, "act"))?;

    let step_started = Instant::now();
    let failure_and_status: (&str, Option<String>, String, String, Option<i32>) =
        if command_text.is_empty() {
            (
                "fail",
                Some("命令内容为空".to_string()),
                String::new(),
                String::new(),
                None,
            )
        } else {
            let mut command = shell_command(&command_text);
            if let Some(dir) = script_path.parent() {
                command.current_dir(dir);
            }
            command.stdout(Stdio::piped()).stderr(Stdio::piped());
            match command.spawn() {
                Err(error) => (
                    "unavailable",
                    Some(format!("无法启动命令解释器：{error}")),
                    String::new(),
                    error.to_string(),
                    None,
                ),
                Ok(mut child) => {
                    let out = read_pipe(child.stdout.take());
                    let err = read_pipe(child.stderr.take());
                    let mut status_code: Option<i32> = None;
                    let mut timed_out = false;
                    loop {
                        match child.try_wait() {
                            Ok(Some(status)) => {
                                status_code = status.code();
                                break;
                            }
                            Ok(None) => {}
                            Err(error) => {
                                let _ = child.kill();
                                let _ = error;
                                break;
                            }
                        }
                        if cancel.is_cancelled() {
                            let _ = child.kill();
                            break;
                        }
                        if step_started.elapsed() > timeout {
                            timed_out = true;
                            let _ = child.kill();
                            break;
                        }
                        std::thread::sleep(POLL_INTERVAL);
                    }
                    let stdout = out.join().unwrap_or_default().replace("\r\n", "\n");
                    let stderr = err.join().unwrap_or_default().replace("\r\n", "\n");
                    let code = status_code.unwrap_or(-1);
                    let cancelled = cancel.is_cancelled();
                    let status = if cancelled {
                        "skip"
                    } else if timed_out || code != 0 {
                        "fail"
                    } else {
                        "pass"
                    };
                    let failure = if status == "pass" {
                        None
                    } else if cancelled {
                        Some(format!("已取消（{}）", cancel.reason()))
                    } else if timed_out {
                        Some(format!("命令超时（{} 秒）", timeout.as_secs()))
                    } else if !stderr.trim().is_empty() {
                        Some(stderr.trim().to_string())
                    } else {
                        Some(format!("命令退出码 {code}"))
                    };
                    (status, failure, stdout, stderr, Some(code))
                }
            }
        };

    let total_ms = step_started.elapsed().as_secs_f64() * 1000.0;
    let (status, failure, stdout, stderr, returncode) = failure_and_status;
    let counts = match status {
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
        status,
        total_ms,
        json!({
            "stdout": tail(&stdout, OUTPUT_LIMIT),
            "stderr": tail(&stderr, OUTPUT_LIMIT),
            "returncode": returncode,
            "command": command_text,
        }),
    ))?;
    rec.append(case_end(
        &run_id,
        &case_id,
        status,
        total_ms,
        failure.as_deref(),
    ))?;
    rec.append(run_end(&run_id, status, &counts, total_ms))?;

    let status_label = match status {
        "pass" => "已完成",
        "skip" => "已取消",
        "unavailable" => "无法执行",
        _ => "失败",
    };
    let case_result_text = match status {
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
        status,
        counts,
        failure: failure.clone(),
        duration_ms: total_ms,
        write_case_row: true,
        run_listeners: true,
    })?;

    let stored_events = rec.replay()?;
    Ok(json!({
        "stdout": stdout,
        "stderr": stderr,
        "returncode": returncode,
        "success": status == "pass",
        "runnable": status != "unavailable",
        "unavailable_reason": if status == "unavailable" { failure.clone() } else { None },
        "executor": executor_name,
        "channel": channel,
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
