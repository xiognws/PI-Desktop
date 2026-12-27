// ---------------------------------------------------------------------------
// e2e channel (Node runner over NDJSON)
//
// `services/autotest/runner/run.mjs` is spawned with a spec file. It emits
// step.start / step.end / artifact on stdout, one JSON object per line.
// case.* and run.* stay with this dispatcher, exactly like the other channels;
// a runner cannot forge run or case ids because identity is overwritten here.
// A missing runner or e2e runtime is an `unavailable` host, never a verdict.
// ---------------------------------------------------------------------------

use super::*;

const E2E_ALLOWED_EVENTS: &[&str] = &["step.start", "step.end", "artifact"];

/// (node executable, runner script, e2e home) — all three must be usable.
fn resolve_e2e_runtime() -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let node = PathBuf::from(
        std::env::var("AUTOTEST_E2E_NODE")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| "node".to_string()),
    );
    let root = service_root();
    let repo_root = root
        .parent()
        .and_then(|parent| parent.parent())
        .and_then(|parent| parent.parent())
        .map(Path::to_path_buf);
    let runner = std::env::var("AUTOTEST_E2E_RUNNER")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            let bundled = root.join("runner").join("run.mjs");
            if bundled.is_file() {
                Some(bundled)
            } else {
                None
            }
        })
        .or_else(|| {
            repo_root.as_ref().map(|repo| {
                repo.join("services")
                    .join("autotest")
                    .join("runner")
                    .join("run.mjs")
            })
        })
        .ok_or_else(|| {
            "缺少 e2e runner：AUTOTEST_E2E_RUNNER 未设置，打包与开发位置都没有 run.mjs".to_string()
        })?;
    if !runner.is_file() {
        return Err(format!("缺少 e2e runner：{} 不存在", runner.display()));
    }
    let home = std::env::var("AUTOTEST_E2E_HOME")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            runner
                .parent()
                .and_then(|parent| parent.parent())
                .map(Path::to_path_buf)
        })
        .unwrap_or_else(|| PathBuf::from("."));
    if !home
        .join("node_modules")
        .join("e2e")
        .join("package.json")
        .is_file()
    {
        return Err(format!(
            "e2e 运行时未就绪：{} 下没有 node_modules/e2e（设置 AUTOTEST_E2E_HOME）",
            home.display()
        ));
    }
    Ok((node, runner, home))
}

fn e2e_target(script_path: &Path) -> String {
    std::fs::read_to_string(script_path)
        .ok()
        .and_then(|text| text.lines().next().map(str::to_string))
        .and_then(|first| {
            first
                .strip_prefix("// @target")
                .map(|rest| rest.trim().to_string())
        })
        .unwrap_or_default()
}

/// Only step/artifact events cross the runner→dispatcher boundary. Identity is
/// always overwritten so a runner cannot forge case or run ids.
fn translate_e2e_event(value: &Value, run_id: &str, case_id: &str) -> Option<Value> {
    let object = value.as_object()?;
    let event_type = object.get("type")?.as_str()?;
    if !E2E_ALLOWED_EVENTS.contains(&event_type) {
        return None;
    }
    let mut map = object.clone();
    map.insert("runId".to_string(), Value::from(run_id));
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("schemaVersion".to_string(), Value::from(SCHEMA_VERSION));
    Some(Value::Object(map))
}

struct E2eRun {
    events: Vec<Value>,
    stdout: String,
    stderr: String,
    returncode: i32,
    timed_out: bool,
    cancelled: bool,
}

/// Spawn the Node runner and read its NDJSON stdout. Same 0.1 s cancel/timeout
/// poll as the other channels, so stop and timeout feel identical.
fn run_e2e_child(
    node: &Path,
    runner: &Path,
    home: &Path,
    spec_path: &Path,
    run_id: &str,
    case_id: &str,
    timeout: Duration,
    cancel: &CancelFlag,
    cdp_endpoint: &str,
) -> E2eRun {
    let mut command = Command::new(node);
    command.arg(runner).arg("--spec").arg(spec_path);
    command.current_dir(home);
    command.env("AUTOTEST_E2E_HOME", home);
    // Both modes stay supported: empty endpoint launches a local Playwright
    // browser, a URL attaches the web engine to an external one via CDP.
    if !cdp_endpoint.is_empty() {
        command.env("AUTOTEST_E2E_CDP", cdp_endpoint);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return E2eRun {
                events: Vec::new(),
                stdout: String::new(),
                stderr: error.to_string(),
                returncode: -1,
                timed_out: false,
                cancelled: false,
            }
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
    let returncode = child
        .wait()
        .ok()
        .and_then(|status| status.code())
        .unwrap_or(-1);

    let mut events = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            if let Some(event) = translate_e2e_event(&value, run_id, case_id) {
                events.push(event);
            }
        }
    }

    E2eRun {
        events,
        stdout,
        stderr,
        returncode,
        timed_out,
        cancelled,
    }
}

/// The whole e2e run, with the same run envelope shape execute_script uses.
#[allow(clippy::too_many_arguments)]
pub(super) fn execute_e2e(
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
    let started = Instant::now();
    rec.append(run_start(&run_id, project_id, &case_id, channel))?;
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

    macro_rules! fail_e2e {
        ($final:expr, $case:expr, $runnable:expr, $reason:expr) => {{
            let reason: String = $reason;
            ctx.rec
                .append(ab_step_start(&ctx.run_id, &ctx.case_id, 0, "driver", "e2e"))?;
            ctx.rec.append(ab_step_end(
                &ctx.run_id,
                &ctx.case_id,
                0,
                "fail",
                0.0,
                json!({"reason": reason, "spawned": false}),
            ))?;
            return ctx.finalize(
                $final,
                $case,
                Some(reason.clone()),
                String::new(),
                String::new(),
                Value::Null,
                Counts::default(),
                $runnable,
                Some(reason.clone()),
            );
        }};
    }

    let (node, runner, home) = match resolve_e2e_runtime() {
        Ok(runtime) => runtime,
        Err(reason) => fail_e2e!("unavailable", "unavailable", false, reason),
    };
    let target = e2e_target(script_path);
    if target.is_empty() {
        fail_e2e!(
            "fail",
            "fail",
            true,
            "e2e 脚本首行缺少 `// @target <url>`".to_string()
        );
    }

    let spec_dir = db_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join("runtime")
        .join("e2e-specs");
    if let Err(error) = std::fs::create_dir_all(&spec_dir) {
        fail_e2e!(
            "error",
            "error",
            true,
            format!("无法创建 e2e spec 目录 {}：{}", spec_dir.display(), error)
        );
    }
    let spec_path = spec_dir.join(format!("{}-{}.json", ctx.run_id, std::process::id()));
    let spec = json!({
        "schemaVersion": SCHEMA_VERSION,
        "runId": ctx.run_id,
        "caseId": ctx.case_id,
        "projectId": project_id,
        "scriptPath": script_path.to_string_lossy(),
        "caseName": script_name,
        "timeoutMs": timeout.as_millis(),
        "target": { "url": target },
        "artifactsDir": spec_dir.parent().unwrap_or(&spec_dir).to_string_lossy(),
    });
    if let Err(error) = std::fs::write(
        &spec_path,
        serde_json::to_string_pretty(&spec).unwrap_or_default(),
    ) {
        fail_e2e!(
            "error",
            "error",
            true,
            format!("写入 e2e spec 失败：{}", error)
        );
    }

    // env wins (dev/test path); otherwise the saved setting; empty keeps the
    // local Playwright launch. The runner sees the value as AUTOTEST_E2E_CDP.
    let cdp_endpoint = std::env::var("AUTOTEST_E2E_CDP")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            crate::config::read_platform_settings(&state.paths().settings_file).e2e_cdp_endpoint
        });
    let run = run_e2e_child(
        &node,
        &runner,
        &home,
        &spec_path,
        &ctx.run_id,
        &ctx.case_id,
        timeout,
        &cancel,
        &cdp_endpoint,
    );
    let _ = std::fs::remove_file(&spec_path);

    for event in run.events {
        ctx.rec.append(event)?;
    }

    let status = if run.cancelled {
        "cancelled"
    } else if run.timed_out {
        "fail"
    } else if run.returncode == 0 {
        "pass"
    } else {
        "fail"
    };
    let case_status = if status == "cancelled" {
        "skip"
    } else {
        status
    };
    let failure = if status == "pass" {
        None
    } else {
        let last = run
            .stderr
            .lines()
            .filter(|line| !line.trim().is_empty())
            .last()
            .unwrap_or("");
        Some(if last.is_empty() {
            format!("e2e 退出码 {}", run.returncode)
        } else {
            last.to_string()
        })
    };
    let counts = match status {
        "pass" => Counts {
            pass: 1,
            fail: 0,
            skip: 0,
        },
        "cancelled" => Counts {
            pass: 0,
            fail: 0,
            skip: 1,
        },
        _ => Counts {
            pass: 0,
            fail: 1,
            skip: 0,
        },
    };
    ctx.finalize(
        status,
        case_status,
        failure,
        tail(&run.stdout, OUTPUT_LIMIT),
        tail(&run.stderr, OUTPUT_LIMIT),
        json!(run.returncode),
        counts,
        true,
        None,
    )
}
