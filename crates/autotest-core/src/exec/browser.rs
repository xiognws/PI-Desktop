// ---------------------------------------------------------------------------
// agent-browser channel
//
// A small, fixed adapter over the vendored `agent-browser` CLI. The script is a
// JSON object with `target` and an ordered `steps` array; only the actions in
// `AGENT_BROWSER_ACTIONS` are accepted, and each one is passed to the CLI as
// discrete `Command::arg` values — no action string ever reaches a shell.
// `assert*` steps are judged here against the most recent CLI output and never
// spawn. The run envelope stays with `execute_script`; this channel only adds
// case/step/artifact events, exactly like the python executor.
// ---------------------------------------------------------------------------

use super::*;

const AGENT_BROWSER_ACTIONS: &[&str] = &[
    "open",
    "snapshot",
    "click",
    "fill",
    "getUrl",
    "assertText",
    "assertNotText",
    "assertUrl",
    "screenshot",
];

/// Host-provided CLI first, then the copy staged next to the service resources.
/// A missing CLI is an `unavailable` host, never a case verdict, and the reason
/// names the path that was checked.
fn resolve_agent_browser() -> Result<PathBuf, String> {
    let fallback = service_root()
        .parent()
        .map(|parent| parent.join("agent-browser").join("agent-browser.exe"));
    if let Ok(explicit) = std::env::var("AUTOTEST_AGENT_BROWSER") {
        if !explicit.trim().is_empty() {
            let path = PathBuf::from(explicit.trim());
            if path.is_file() {
                return Ok(path);
            }
            let mut reason = format!(
                "env AUTOTEST_AGENT_BROWSER 指向的 agent-browser CLI 不存在：{}",
                path.display()
            );
            if let Some(default) = &fallback {
                reason.push_str(&format!("；默认位置 {} 也不存在", default.display()));
            }
            return Err(reason);
        }
    }
    match fallback {
        Some(path) if path.is_file() => Ok(path),
        Some(path) => Err(format!(
            "缺少 agent-browser CLI：env AUTOTEST_AGENT_BROWSER 未设置，默认位置 {} 不存在",
            path.display()
        )),
        None => Err(
            "缺少 agent-browser CLI：env AUTOTEST_AGENT_BROWSER 未设置，且无法确定默认位置"
                .to_string(),
        ),
    }
}

/// A step-specific id/index keeps one run's steps distinguishable in the event
/// stream (the python path's shared `run-script` id is left untouched).
pub(super) fn ab_step_start(
    run_id: &str,
    case_id: &str,
    index: usize,
    kind: &str,
    label: &str,
) -> Value {
    let mut map = event_base("step.start", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert(
        "stepId".to_string(),
        Value::from(format!("ab-step-{index}")),
    );
    map.insert("index".to_string(), json!(index));
    map.insert("kind".to_string(), Value::from(kind));
    map.insert("label".to_string(), Value::from(label));
    Value::Object(map)
}

pub(super) fn ab_step_end(
    run_id: &str,
    case_id: &str,
    index: usize,
    status: &str,
    duration_ms: f64,
    detail: Value,
) -> Value {
    let mut map = event_base("step.end", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert(
        "stepId".to_string(),
        Value::from(format!("ab-step-{index}")),
    );
    map.insert("status".to_string(), Value::from(status));
    map.insert("durationMs".to_string(), json!(round1(duration_ms)));
    map.insert("replayHit".to_string(), Value::from(false));
    map.insert("detail".to_string(), detail);
    Value::Object(map)
}

fn ab_artifact(run_id: &str, case_id: &str, path: &Path) -> Value {
    let mut map = event_base("artifact", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("kind".to_string(), Value::from("screenshot"));
    map.insert(
        "path".to_string(),
        Value::from(path.to_string_lossy().to_string()),
    );
    Value::Object(map)
}

pub(super) struct AbCtx<'a> {
    pub(super) rec: Recorder<'a>,
    pub(super) project_id: &'a str,
    pub(super) execution_id: u32,
    pub(super) run_id: String,
    pub(super) case_id: String,
    pub(super) script_id: String,
    pub(super) started: Instant,
    pub(super) executor_name: &'a str,
    pub(super) channel: &'a str,
}

impl AbCtx<'_> {
    /// Emit case.end + run.end, hand the finished row to the recorder (which
    /// persists the same columns the python path writes, or prints the `done`
    /// line under `--stdio-exec`), and build the same legacy response shape the
    /// panel already reads.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn finalize(
        &mut self,
        final_status: &str,
        case_status: &str,
        failure: Option<String>,
        stdout: String,
        stderr: String,
        returncode: Value,
        counts: Counts,
        runnable: bool,
        unavailable_reason: Option<String>,
    ) -> ApiResult<Value> {
        let total_ms = self.started.elapsed().as_secs_f64() * 1000.0;
        self.rec.append(case_end(
            &self.run_id,
            &self.case_id,
            case_status,
            total_ms,
            failure.as_deref(),
        ))?;
        self.rec
            .append(run_end(&self.run_id, final_status, &counts, total_ms))?;

        let status_label = match final_status {
            "pass" => "已完成",
            "fail" => "失败",
            "error" => "异常",
            "cancelled" => "已取消",
            "unavailable" => "无法执行",
            _ => "已完成",
        };
        let result_text = match final_status {
            "pass" => "通过",
            "fail" => "失败",
            "error" => "异常",
            "cancelled" => "已取消",
            "skip" => "跳过",
            "unavailable" => "未执行",
            _ => "未执行",
        };
        let listener_warnings = self.rec.finish(Finish {
            script_id: &self.script_id,
            case_id: &self.case_id,
            status_label,
            case_result: result_text,
            status: final_status,
            counts,
            failure: failure.clone(),
            duration_ms: total_ms,
            write_case_row: true,
            run_listeners: true,
        })?;
        let events = self.rec.replay()?;
        Ok(json!({
            "stdout": stdout,
            "stderr": stderr,
            "returncode": returncode,
            "success": final_status == "pass",
            "executor": self.executor_name,
            "channel": self.channel,
            "execution_id": self.execution_id,
            "run_id": self.run_id,
            "status": final_status,
            "counts": { "pass": counts.pass, "fail": counts.fail, "skip": counts.skip },
            "total": counts.total(),
            "status_label": result_text,
            "failure": failure,
            "runnable": runnable,
            "unavailable_reason": unavailable_reason,
            "duration_ms": round1(total_ms),
            "events": events,
            "listeners": { "warnings": listener_warnings },
        }))
    }
}

/// One CLI invocation with the same 0.1 s cancel/timeout poll as the python
/// runner. Arguments are already fixed by the whitelist above.
fn run_browser_cli(
    cli: &Path,
    args: &[String],
    timeout: Duration,
    cancel: &CancelFlag,
) -> ChildOutcome {
    let mut command = Command::new(cli);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return ChildOutcome {
                stdout: String::new(),
                stderr: error.to_string(),
                returncode: -1,
                timed_out: false,
                cancelled: false,
            };
        }
    };
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut cancelled = false;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(_) => break,
        }
        if cancel.is_cancelled() {
            let _ = child.kill();
            cancelled = true;
            break;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            timed_out = true;
            break;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        let mut buffer = Vec::new();
        let _ = out.read_to_end(&mut buffer);
        stdout = String::from_utf8_lossy(&buffer).into_owned();
    }
    if let Some(mut err) = child.stderr.take() {
        let mut buffer = Vec::new();
        let _ = err.read_to_end(&mut buffer);
        stderr = String::from_utf8_lossy(&buffer).into_owned();
    }
    stdout = stdout.replace("\r\n", "\n");
    stderr = stderr.replace("\r\n", "\n");
    let mut returncode = child
        .wait()
        .ok()
        .and_then(|status| status.code())
        .unwrap_or(-1);
    if timed_out {
        stderr = format!("agent-browser 命令超时（{}秒）", timeout.as_secs());
        returncode = -1;
    } else if cancelled {
        stderr = format!("已取消：{}", cancel.reason());
        returncode = -1;
    }
    ChildOutcome {
        stdout,
        stderr,
        returncode,
        timed_out,
        cancelled,
    }
}

/// The whole agent-browser run, including its own run envelope — the same shape
/// `execute_script` writes for python, reached through this early branch.
pub(super) fn execute_agent_browser(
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
    rec.ensure_locator_table()?;
    let execution_id = rec.execution_id();
    let run_id = format!("run_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let case_id = script
        .get("case_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(script_id)
        .to_string();
    let cancel = rec.cancel();
    let started = Instant::now();
    rec.append(run_start(&run_id, project_id, &case_id, channel))?;
    let _first_seq = rec.next_seq();
    rec.append(case_start(&run_id, &case_id))?;

    let mut ctx = AbCtx {
        rec,
        project_id,
        execution_id,
        run_id,
        case_id,
        script_id: script_id.to_string(),
        started,
        executor_name,
        channel,
    };

    macro_rules! fail_fast {
        ($reason:expr) => {{
            let reason: String = $reason;
            ctx.rec.append(ab_step_start(
                &ctx.run_id,
                &ctx.case_id,
                0,
                "driver",
                "agent-browser",
            ))?;
            ctx.rec.append(ab_step_end(
                &ctx.run_id,
                &ctx.case_id,
                0,
                "fail",
                0.0,
                json!({"reason": reason, "spawned": false}),
            ))?;
            return ctx.finalize(
                "fail",
                "fail",
                Some(reason.clone()),
                String::new(),
                reason,
                json!(-1),
                Counts {
                    pass: 0,
                    fail: 1,
                    skip: 0,
                },
                true,
                None,
            );
        }};
    }

    // Host-side readiness: a missing CLI is `unavailable`, never a verdict.
    let cli = match resolve_agent_browser() {
        Ok(path) => path,
        Err(reason) => {
            ctx.rec.append(ab_step_start(
                &ctx.run_id,
                &ctx.case_id,
                0,
                "driver",
                "agent-browser",
            ))?;
            ctx.rec.append(ab_step_end(
                &ctx.run_id,
                &ctx.case_id,
                0,
                "unavailable",
                0.0,
                json!({"runnable": false, "reason": reason, "driver": "agent-browser"}),
            ))?;
            return ctx.finalize(
                "unavailable",
                "unavailable",
                Some(reason.clone()),
                String::new(),
                reason.clone(),
                Value::Null,
                Counts::default(),
                false,
                Some(reason),
            );
        }
    };

    let raw = match std::fs::read(script_path) {
        Ok(bytes) => bytes,
        Err(error) => fail_fast!(format!("agent-browser 脚本读取失败：{}", error)),
    };
    let spec: Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(error) => fail_fast!(format!("agent-browser 脚本不是合法 JSON：{}", error)),
    };
    let Some(steps) = spec.get("steps").and_then(Value::as_array) else {
        fail_fast!("agent-browser 脚本缺少 steps 数组".to_string());
    };
    if steps.is_empty() {
        fail_fast!("agent-browser 脚本 steps 不能为空".to_string());
    }
    // The target is the stable page identity for the locator library. It comes
    // from the script header, falling back to the first `open` step's value.
    let target = spec
        .get("target")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
        .or_else(|| {
            steps.iter().find_map(|step| {
                if step.get("action").and_then(Value::as_str) == Some("open") {
                    step.get("value")
                        .and_then(Value::as_str)
                        .filter(|value| !value.trim().is_empty())
                        .map(str::to_string)
                } else {
                    None
                }
            })
        })
        .unwrap_or_default();
    // ref → accessible name, harvested from the last successful snapshot. Kept
    // across steps so a `click @e7` can be stored under the human label "Login"
    // instead of the volatile ref.
    let mut snapshot_names: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();

    let runtime_dir = db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("runtime")
        .join("agent-browser");

    let mut last_output = String::new();
    let mut stdout_all = String::new();
    let mut stderr_all = String::new();
    let mut saw_fail = false;
    let mut cancelled_flag = false;
    let mut first_failure: Option<String> = None;

    for (index, step) in steps.iter().enumerate() {
        let action = step
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let value = step
            .get("value")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let selector = step
            .get("ref")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        // Optional stable label for this control. When absent, a successful
        // snapshot's accessible name for the same ref is used instead.
        let explicit_intent = step
            .get("intent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let is_assert = action.starts_with("assert");
        let label = if action.is_empty() {
            format!("step {}", index + 1)
        } else {
            action.clone()
        };
        let step_started = Instant::now();
        ctx.rec.append(ab_step_start(
            &ctx.run_id,
            &ctx.case_id,
            index,
            if is_assert { "assert" } else { "act" },
            &label,
        ))?;

        let mut status = "pass";
        let mut detail = json!({"action": action, "index": index, "spawned": false});

        if is_assert {
            let (ok, expected) = match action.as_str() {
                "assertText" => (
                    last_output.contains(&value),
                    format!("最近一次输出包含文本：{}", value),
                ),
                "assertNotText" => (
                    !last_output.contains(&value),
                    format!("最近一次输出不包含文本：{}", value),
                ),
                "assertUrl" => (
                    last_output.contains(&value),
                    format!("最近一次输出包含 URL：{}", value),
                ),
                _ => (false, format!("不支持的断言动作：{}", action)),
            };
            detail = json!({
                "action": action,
                "index": index,
                "expected": expected,
                "output": tail(&last_output, OUTPUT_LIMIT),
                "command": serde_json::Value::Null,
                "spawned": false,
            });
            if !ok {
                status = "fail";
                saw_fail = true;
                if first_failure.is_none() {
                    first_failure = Some(expected.clone());
                }
            }
        } else if !AGENT_BROWSER_ACTIONS.contains(&action.as_str()) {
            let reason = format!("step action `{}` 不在白名单内", action);
            status = "fail";
            saw_fail = true;
            if first_failure.is_none() {
                first_failure = Some(reason.clone());
            }
            detail = json!({
                "action": action, "index": index, "spawned": false,
                "reason": reason, "allowed": AGENT_BROWSER_ACTIONS,
                "command": serde_json::Value::Null,
                "output": tail(&last_output, OUTPUT_LIMIT),
            });
        } else {
            let mut args: Vec<String> = vec!["--session".to_string(), ctx.run_id.clone()];
            let mut bad_input: Option<String> = None;
            match action.as_str() {
                "open" => {
                    if value.is_empty() {
                        bad_input = Some("open 缺少 value（目标 URL）".to_string());
                    } else {
                        args.extend(["open".into(), "--".into(), value.clone()]);
                    }
                }
                "snapshot" => args.push("snapshot".into()),
                "click" => {
                    if selector.is_empty() {
                        bad_input = Some("click 缺少 ref".to_string());
                    } else {
                        args.extend(["click".into(), "--".into(), selector.clone()]);
                    }
                }
                "fill" => {
                    if selector.is_empty() || value.is_empty() {
                        bad_input = Some("fill 需要 ref 和 value".to_string());
                    } else {
                        args.extend(["fill".into(), "--".into(), selector.clone(), value.clone()]);
                    }
                }
                "getUrl" => args.extend(["get".into(), "url".into()]),
                "screenshot" => match std::fs::create_dir_all(&runtime_dir) {
                    Ok(()) => {
                        let path =
                            runtime_dir.join(format!("screenshot_{:03}_{}.png", index, ctx.run_id));
                        args.extend([
                            "screenshot".into(),
                            "--".into(),
                            path.to_string_lossy().to_string(),
                        ]);
                    }
                    Err(error) => {
                        bad_input = Some(format!(
                            "无法创建截图目录 {}：{}",
                            runtime_dir.display(),
                            error
                        ));
                    }
                },
                _ => bad_input = Some(format!("不支持的动作：{}", action)),
            }
            if let Some(reason) = bad_input {
                status = "fail";
                saw_fail = true;
                if first_failure.is_none() {
                    first_failure = Some(reason.clone());
                }
                detail = json!({
                    "action": action, "index": index, "spawned": false, "reason": reason,
                    "command": serde_json::Value::Null,
                    "output": tail(&last_output, OUTPUT_LIMIT),
                });
            } else {
                let command_line = format!("{} {}", cli.display(), args.join(" "));
                let outcome = run_browser_cli(&cli, &args, timeout, &cancel);
                stdout_all.push_str(&outcome.stdout);
                stderr_all.push_str(&outcome.stderr);
                last_output = if outcome.stdout.trim().is_empty() {
                    outcome.stderr.clone()
                } else {
                    outcome.stdout.clone()
                };
                if outcome.cancelled {
                    status = "skip";
                    cancelled_flag = true;
                    detail = json!({
                        "action": action, "index": index, "spawned": true,
                        "command": command_line, "cancelled": true,
                        "output": tail(&last_output, OUTPUT_LIMIT),
                    });
                } else if outcome.timed_out {
                    status = "fail";
                    saw_fail = true;
                    let reason = format!("命令超时：{}", command_line);
                    if first_failure.is_none() {
                        first_failure = Some(reason.clone());
                    }
                    detail = json!({
                        "action": action, "index": index, "spawned": true,
                        "command": command_line, "timedOut": true, "reason": reason,
                        "output": tail(&last_output, OUTPUT_LIMIT),
                    });
                } else if outcome.returncode != 0 {
                    status = "fail";
                    saw_fail = true;
                    let reason = format!("{} 退出码 {}", action, outcome.returncode);
                    if first_failure.is_none() {
                        first_failure = Some(reason.clone());
                    }
                    detail = json!({
                        "action": action, "index": index, "spawned": true,
                        "command": command_line, "returncode": outcome.returncode,
                        "output": tail(&outcome.stdout, OUTPUT_LIMIT),
                        "stderr": tail(&outcome.stderr, OUTPUT_LIMIT),
                    });
                } else {
                    detail = json!({
                        "action": action, "index": index, "spawned": true,
                        "command": command_line, "returncode": 0,
                        "output": tail(&outcome.stdout, OUTPUT_LIMIT),
                    });
                    // Verified-locator capture. A snapshot refreshes the ref →
                    // accessible-name map; a successful click/fill persists the
                    // locator under a stable intent. Nothing is written for a
                    // failed step, and a ref with no known label is skipped —
                    // "verified" must mean a real run acted on a named control.
                    if action == "snapshot" {
                        snapshot_names = crate::knowledge::recipe_locators::parse_snapshot_names(
                            &outcome.stdout,
                        );
                    } else if (action == "click" || action == "fill") && !selector.is_empty() {
                        let intent = explicit_intent
                            .clone()
                            .or_else(|| snapshot_names.get(&selector).cloned());
                        // Locator learning writes the knowledge tables. Under
                        // `--stdio-exec` the executor owns no connection, so
                        // that one side effect waits for the host to take it
                        // over (ADR 0413 D5); everything else in the run is
                        // recorded as usual.
                        if let Some(intent) = intent.clone() {
                            if let Some(conn) = ctx.rec.db_conn() {
                                if let Err(error) =
                                    crate::knowledge::recipe_locators::record_verified(
                                        conn,
                                        ctx.project_id,
                                        &target,
                                        &intent,
                                        &action,
                                        &selector,
                                    )
                                {
                                    // A library write must never turn a passing UI
                                    // step into a failure; surface it as a detail
                                    // note instead.
                                    if let Some(map) = detail.as_object_mut() {
                                        map.insert("locator_note".to_string(), json!(error.detail));
                                    }
                                }
                            }
                        }
                    }
                }
                if action == "screenshot" && status == "pass" {
                    let path =
                        runtime_dir.join(format!("screenshot_{:03}_{}.png", index, ctx.run_id));
                    ctx.rec
                        .append(ab_artifact(&ctx.run_id, &ctx.case_id, &path))?;
                }
            }
        }

        let duration = step_started.elapsed().as_secs_f64() * 1000.0;
        ctx.rec.append(ab_step_end(
            &ctx.run_id,
            &ctx.case_id,
            index,
            status,
            duration,
            detail,
        ))?;
        if cancelled_flag {
            break;
        }
    }

    let case_status = if cancelled_flag {
        "skip"
    } else if saw_fail {
        "fail"
    } else {
        "pass"
    };
    let final_status = if cancelled_flag {
        "cancelled"
    } else {
        case_status
    };
    let failure = if cancelled_flag {
        Some(format!("已取消：{}", cancel.reason()))
    } else {
        first_failure
    };
    let counts = if cancelled_flag {
        Counts {
            pass: 0,
            fail: 0,
            skip: 1,
        }
    } else if saw_fail {
        Counts {
            pass: 0,
            fail: 1,
            skip: 0,
        }
    } else {
        Counts {
            pass: 1,
            fail: 0,
            skip: 0,
        }
    };
    let returncode = if cancelled_flag || saw_fail {
        json!(-1)
    } else {
        json!(0)
    };
    ctx.finalize(
        final_status,
        case_status,
        failure,
        tail(&stdout_all, OUTPUT_LIMIT),
        tail(&stderr_all, OUTPUT_LIMIT),
        returncode,
        counts,
        true,
        None,
    )
}
