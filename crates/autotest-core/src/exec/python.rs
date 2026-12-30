//! Python script engine: spawn the interpreter, parse pytest output, and map
//! the measured counts onto the run summary.

use super::*;

/// Which execution channel a script language maps to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ChannelKind {
    Python,
    E2e,
    AgentBrowser,
    Command,
}

/// The channel table: `(executor, channel label, languages, kind)`.
///
/// Dispatch reads this instead of a chain of `if language == …`: a new channel is
/// a row here plus its module, and "which languages does the workbench run" has
/// one home (the old code scattered the same three strings over two branches).
const CHANNELS: &[(&str, &str, &[&str], ChannelKind)] = &[
    (
        "python-native",
        "ui",
        &["python", "py"],
        ChannelKind::Python,
    ),
    ("e2e-node", "ui", &["e2e"], ChannelKind::E2e),
    (
        "agent-browser",
        "ui",
        &["agent-browser"],
        ChannelKind::AgentBrowser,
    ),
    (
        "command",
        "cli",
        &["command", "shell", "cmd"],
        ChannelKind::Command,
    ),
];

/// `(executor, channel, kind)` for a language string. Anything unknown keeps the
/// python channel, the way the old `else` branch did.
fn channel_for(language: &str) -> (&'static str, &'static str, ChannelKind) {
    let wanting = language.trim();
    CHANNELS
        .iter()
        .find(|(_, _, languages, _)| languages.contains(&wanting))
        .map(|(executor, channel, _, kind)| (*executor, *channel, *kind))
        .unwrap_or(("python-native", "ui", ChannelKind::Python))
}

#[cfg(test)]
mod channel_tests {
    use super::*;

    #[test]
    fn every_language_has_exactly_one_channel() {
        assert_eq!(
            channel_for("python"),
            ("python-native", "ui", ChannelKind::Python)
        );
        assert_eq!(
            channel_for("py"),
            ("python-native", "ui", ChannelKind::Python)
        );
        assert_eq!(channel_for("e2e"), ("e2e-node", "ui", ChannelKind::E2e));
        assert_eq!(
            channel_for("agent-browser"),
            ("agent-browser", "ui", ChannelKind::AgentBrowser)
        );
        assert_eq!(
            channel_for("command"),
            ("command", "cli", ChannelKind::Command)
        );
        assert_eq!(channel_for("cmd"), ("command", "cli", ChannelKind::Command));
        // An unknown language keeps the historical python default rather than
        // failing to dispatch at all.
        assert_eq!(
            channel_for("ruby"),
            ("python-native", "ui", ChannelKind::Python)
        );
    }
}

fn pytest_case_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^def test_").expect("static pattern"))
}

fn pytest_summary_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(\d+) (passed|failed|error|errors|skipped|xfailed|xpassed|deselected)")
            .expect("static pattern")
    })
}

fn failures_header_regex() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?m)^=+ FAILURES =+$").expect("static pattern"))
}

/// A file declaring `def test_…` is driven through pytest: running it as a
/// script never calls those functions, so every generated case would exit 0 and
/// be recorded as a pass.
fn looks_like_pytest_module(script_path: &Path) -> bool {
    std::fs::read(script_path)
        .map(|bytes| pytest_case_regex().is_match(&String::from_utf8_lossy(&bytes)))
        .unwrap_or(false)
}

/// pytest's `-q` summary line into counts. Only the trailing block is scanned:
/// a test's own output can print numbers before these words.
fn parse_pytest_counts(stdout: &str) -> std::collections::BTreeMap<String, i64> {
    let mut counts = std::collections::BTreeMap::new();
    for line in stdout.trim().lines().rev() {
        let found: Vec<(String, String)> = pytest_summary_regex()
            .captures_iter(line)
            .filter_map(|caps| {
                Some((
                    caps.get(1)?.as_str().to_string(),
                    caps.get(2)?.as_str().to_string(),
                ))
            })
            .collect();
        if found.is_empty() {
            continue;
        }
        for (number, label) in found {
            if let Ok(parsed) = number.parse::<i64>() {
                *counts.entry(label).or_insert(0) += parsed;
            }
        }
        break;
    }
    counts
}

/// Keep the readable traceback: without it the failure message is a bare count.
fn pytest_failure_excerpt(stdout: &str) -> String {
    let start = failures_header_regex()
        .find(stdout)
        .map(|found| found.end())
        .unwrap_or(0);
    let mut block = &stdout[start..];
    if let Some(stop) = block.find("===== short test summary") {
        block = &block[..stop];
    }
    let block = block.trim();
    if block.chars().count() > 1500 {
        block.chars().skip(block.chars().count() - 1500).collect()
    } else {
        block.to_string()
    }
}

fn pytest_case_status(
    counts: &std::collections::BTreeMap<String, i64>,
    returncode: i32,
) -> (&'static str, Option<String>) {
    let failed = counts.get("failed").copied().unwrap_or(0)
        + counts.get("error").copied().unwrap_or(0)
        + counts.get("errors").copied().unwrap_or(0);
    let passed =
        counts.get("passed").copied().unwrap_or(0) + counts.get("xpassed").copied().unwrap_or(0);
    let skipped =
        counts.get("skipped").copied().unwrap_or(0) + counts.get("xfailed").copied().unwrap_or(0);
    if failed > 0 {
        return ("fail", Some(format!("{failed} 条用例失败")));
    }
    if passed > 0 {
        return ("pass", None);
    }
    if skipped > 0 {
        return ("skip", None);
    }
    if returncode == 5 {
        return (
            "fail",
            Some("pytest 没有收集到任何用例（文件里没有 test_ 开头的函数）".to_string()),
        );
    }
    if returncode == 0 {
        ("pass", None)
    } else {
        ("fail", Some(format!("pytest 退出码 {returncode}")))
    }
}

/// Run one script row. Returns the legacy response shape (`stdout`/`stderr`/
/// `returncode`/`success`) plus the run identity, counts and stored events.
fn execute_script_inner(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    script: &Value,
    timeout: Duration,
) -> ApiResult<Value> {
    let script_id = script
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let script_name = script
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let filepath = script
        .get("filepath")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let script_path = PathBuf::from(&filepath);
    if !script_path.is_file() {
        return Err(ApiError::not_found("脚本文件不存在"));
    }
    let language = script
        .get("language")
        .and_then(Value::as_str)
        .unwrap_or("python")
        .to_lowercase();
    // One table, one home for "which language runs through which channel".
    // Dispatch used to be a chain of `if language == …`; a new channel is a row
    // here plus its module, and an unknown language keeps the old python default.
    let (executor_name, channel, kind) = channel_for(&language);
    // A project can take the exec step over with its own adapter. Checked before
    // any channel: the adapter replaces the running and judging, so it applies to
    // every language, and `builtin` (no row) leaves this path exactly as it was.
    let stage = crate::workflow::adapters::exec_spec(db_path)?;
    if stage.kind != crate::workflow::adapters::Kind::Builtin {
        return super::adapter::execute_stage_adapter(
            state,
            db_path,
            project_id,
            script,
            &script_id,
            &script_name,
            &script_path,
            timeout,
            &stage,
        );
    }
    // A separate execution channel. Nothing below this early return changes for
    // python: only `agent-browser`, `e2e` and `command` ever reach their own
    // channels.
    if language == "agent-browser" {
        return execute_agent_browser(
            state,
            db_path,
            project_id,
            script,
            &script_id,
            &script_name,
            &script_path,
            timeout,
            executor_name,
            channel,
        );
    }
    if language == "e2e" {
        return execute_e2e(
            state,
            db_path,
            project_id,
            script,
            &script_id,
            &script_name,
            &script_path,
            timeout,
            executor_name,
            channel,
        );
    }
    if kind == ChannelKind::Command {
        return execute_command(
            state,
            db_path,
            project_id,
            script,
            &script_id,
            &script_name,
            &script_path,
            timeout,
            executor_name,
            channel,
        );
    }

    let mut rec = Recorder::open_db(
        state,
        db_path,
        project_id,
        &script_name,
        executor_name,
        channel,
    )?;
    let execution_id = rec.execution_id();

    let run_id = format!("run_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let case_id = script
        .get("case_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(&script_id)
        .to_string();

    let cancel = rec.cancel();

    let started = Instant::now();
    rec.append(run_start(&run_id, project_id, &case_id, channel))?;
    let first_seq = rec.next_seq();
    rec.append(case_start(&run_id, &case_id))?;

    let pytest_mode = looks_like_pytest_module(&script_path);
    let label = format!(
        "{} {}",
        if pytest_mode { "pytest" } else { "python" },
        script_name
    );
    rec.append(step_start(
        &run_id,
        &case_id,
        &label,
        if pytest_mode { "driver" } else { "act" },
    ))?;

    let step_started = Instant::now();
    let python = python_executable(&script_path);
    let doctor = doctor(&python);
    if !doctor.runnable {
        // A host that cannot run the script cannot say anything about the DUT.
        // Report it as such: folding it into `fail`/`pass` would put a verdict on a
        // test that never ran, and a skip would be counted as a case somebody chose
        // to defer. A `.deps` tree built for another interpreter lands here too,
        // with both versions in the reason.
        let duration_ms = step_started.elapsed().as_secs_f64() * 1000.0;
        let detail = json!({
            "runnable": false,
            "interpreter": doctor.interpreter,
            "version": doctor.version,
            "python_tag": doctor.python_tag,
            "deps_dir": doctor.deps_dir,
            "deps_tag": doctor.deps_tag,
            "detail": doctor.detail,
            "driver": if pytest_mode { "pytest" } else { "script" },
        });
        rec.append(step_end(
            &run_id,
            &case_id,
            "unavailable",
            duration_ms,
            detail.clone(),
        ))?;
        rec.append(case_end(
            &run_id,
            &case_id,
            "unavailable",
            duration_ms,
            Some(doctor.detail.as_str()),
        ))?;
        let zero = Counts::default();
        rec.append(run_end(&run_id, "unavailable", &zero, duration_ms))?;
        rec.finish(Finish {
            script_id: &script_id,
            case_id: &case_id,
            status_label: "无法执行",
            case_result: "未执行",
            status: "unavailable",
            counts: zero,
            failure: Some(doctor.detail.clone()),
            duration_ms,
            write_case_row: false,
            run_listeners: false,
        })?;
        let events = rec.replay()?;
        return Ok(json!({
            "stdout": "",
            "stderr": doctor.detail,
            "returncode": Value::Null,
            "success": false,
            "runnable": false,
            "unavailable_reason": doctor.detail,
            "executor": executor_name,
            "channel": channel,
            "execution_id": execution_id,
            "run_id": run_id,
            "status": "unavailable",
            "counts": { "pass": 0, "fail": 0, "skip": 0 },
            "total": 0,
            "status_label": "无法执行",
            "failure": doctor.detail,
            "interpreter": doctor.interpreter,
            "interpreter_version": doctor.version,
            "deps_tag": doctor.deps_tag,
            "plugin_autoload": doctor.plugin_autoload,
            "duration_ms": round1(duration_ms),
            "events": events,
        }));
    }
    let outcome = run_child(
        &script_path,
        &python,
        pytest_mode,
        doctor.plugin_autoload,
        timeout,
        &cancel,
    );
    let duration_ms = step_started.elapsed().as_secs_f64() * 1000.0;

    let mut counts = Counts::default();
    let (status, failure): (&str, Option<String>) =
        if pytest_mode && !outcome.timed_out && !outcome.cancelled {
            let pytest_counts = parse_pytest_counts(&outcome.stdout);
            let (status, failure) = pytest_case_status(&pytest_counts, outcome.returncode);
            if status == "fail" {
                let excerpt = pytest_failure_excerpt(&outcome.stdout);
                let text = if excerpt.is_empty() {
                    if outcome.stderr.trim().is_empty() {
                        failure
                    } else {
                        Some(outcome.stderr.trim().to_string())
                    }
                } else {
                    Some(excerpt)
                };
                (status, text)
            } else {
                (status, failure)
            }
        } else {
            let passed = outcome.returncode == 0 && !outcome.timed_out && !outcome.cancelled;
            let status = if passed {
                "pass"
            } else if outcome.cancelled {
                "skip"
            } else {
                "fail"
            };
            let failure = if passed {
                None
            } else if !outcome.stderr.trim().is_empty() {
                Some(outcome.stderr.trim().to_string())
            } else {
                Some(format!("exit code {}", outcome.returncode))
            };
            (status, failure)
        };

    rec.append(step_end(
        &run_id,
        &case_id,
        status,
        duration_ms,
        json!({
            "returncode": outcome.returncode,
            "stdout": tail(&outcome.stdout, OUTPUT_LIMIT),
            "stderr": tail(&outcome.stderr, OUTPUT_LIMIT),
            "timedOut": outcome.timed_out,
            "cancelled": outcome.cancelled,
            "driver": if pytest_mode { "pytest" } else { "script" },
            "counts": if pytest_mode && !outcome.timed_out && !outcome.cancelled {
                json!(parse_pytest_counts(&outcome.stdout))
            } else {
                json!({})
            },
        }),
    ))?;
    rec.append(case_end(
        &run_id,
        &case_id,
        status,
        duration_ms,
        failure.as_deref(),
    ))?;

    // Measured counts win when pytest actually counted cases; a plain script run
    // stays "one script = one result".
    if pytest_mode && !outcome.timed_out && !outcome.cancelled {
        let measured = parse_pytest_counts(&outcome.stdout);
        let mapped = map_counts(&measured);
        if mapped.total() > 0 {
            counts = mapped;
        }
    }
    if counts.total() == 0 {
        counts = match status {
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
            _ => Counts {
                pass: 0,
                fail: 1,
                skip: 0,
            },
        };
    }

    let final_status = if outcome.cancelled {
        "cancelled"
    } else {
        status
    };
    let total_ms = started.elapsed().as_secs_f64() * 1000.0;
    rec.append(run_end(&run_id, final_status, &counts, total_ms))?;

    let stored_events = rec.replay()?;
    let first_index = first_seq as usize;
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut returncode = -1i64;
    let mut success = false;
    for event in stored_events.iter().skip(first_index) {
        match event.get("type").and_then(Value::as_str) {
            Some("step.end") => {
                if let Some(detail) = event.get("detail") {
                    stdout = detail
                        .get("stdout")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    stderr = detail
                        .get("stderr")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    returncode = detail
                        .get("returncode")
                        .and_then(Value::as_i64)
                        .unwrap_or(-1);
                }
            }
            Some("case.end") => {
                success = event.get("status").and_then(Value::as_str) == Some("pass");
            }
            _ => {}
        }
    }
    if final_status == "cancelled" {
        success = false;
    }

    let finished_status = match final_status {
        "pass" => "已完成",
        "fail" => "失败",
        "error" => "异常",
        "cancelled" => "已取消",
        _ => "已完成",
    };
    let case_result_text = match final_status {
        "pass" => "通过",
        "fail" => "失败",
        "error" => "异常",
        "cancelled" => "已取消",
        // A skipped skeleton is a deferral somebody chose, not a case that never
        // got a chance to run; the two read the same in a list otherwise.
        "skip" => "跳过",
        _ => "未执行",
    };

    let listener_warnings = rec.finish(Finish {
        script_id: &script_id,
        case_id: &case_id,
        status_label: finished_status,
        case_result: case_result_text,
        status: final_status,
        counts,
        failure: failure.clone(),
        duration_ms: total_ms,
        write_case_row: true,
        run_listeners: true,
    })?;

    Ok(json!({
        "stdout": stdout,
        "stderr": stderr,
        "returncode": returncode,
        "success": success,
        "executor": executor_name,
        "channel": channel,
        "execution_id": execution_id,
        "run_id": run_id,
        "status": final_status,
        "counts": { "pass": counts.pass, "fail": counts.fail, "skip": counts.skip },
        "total": counts.total(),
        "status_label": case_result_text,
        "failure": failure,
        "interpreter": doctor.interpreter,
        "interpreter_version": doctor.version,
        "deps_tag": doctor.deps_tag,
        "plugin_autoload": doctor.plugin_autoload,
        "duration_ms": round1(total_ms),
        "events": stored_events,
        "listeners": { "warnings": listener_warnings },
    }))
}

fn map_counts(measured: &std::collections::BTreeMap<String, i64>) -> Counts {
    Counts {
        pass: measured.get("pass").copied().unwrap_or(0)
            + measured.get("passed").copied().unwrap_or(0),
        fail: measured.get("fail").copied().unwrap_or(0)
            + measured.get("failed").copied().unwrap_or(0)
            + measured.get("error").copied().unwrap_or(0)
            + measured.get("errors").copied().unwrap_or(0),
        skip: measured.get("skip").copied().unwrap_or(0)
            + measured.get("skipped").copied().unwrap_or(0)
            + measured.get("xfailed").copied().unwrap_or(0),
    }
}

pub(super) fn tail(text: &str, limit: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    chars[chars.len() - limit..].iter().collect()
}

pub(super) struct ChildOutcome {
    pub(super) stdout: String,
    pub(super) stderr: String,
    pub(super) returncode: i32,
    pub(super) timed_out: bool,
    pub(super) cancelled: bool,
}

/// Spawn, then wait with the cancel flag and the timeout checked on a short
/// poll: the same 0.1 s granularity the Python executor used, so "stop" feels
/// the same and a runaway script cannot outlive the request.
fn run_child(
    script_path: &Path,
    python: &Path,
    pytest_mode: bool,
    plugin_autoload: bool,
    timeout: Duration,
    cancel: &CancelFlag,
) -> ChildOutcome {
    let mut command = Command::new(python);
    if pytest_mode {
        command
            .arg("-m")
            .arg("pytest")
            .arg(script_path)
            .arg("-q")
            .arg("--no-header")
            .arg("-p")
            .arg("no:cacheprovider");
        // Only on the fallback path the doctor decided on: `pytest-html` and the
        // rest stay loaded whenever they can be, and a run that has to drop them
        // says so in its response instead of quietly producing fewer artefacts.
        if !plugin_autoload {
            command.env("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1");
        }
    } else {
        command.arg(script_path);
    }
    if let Some(parent) = script_path.parent() {
        command.current_dir(parent);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return ChildOutcome {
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
    // Normalise line endings: the interpreter writes CRLF on Windows, and the
    // event stream (and every excerpt cut out of it) is read as LF text.
    stdout = stdout.replace("\r\n", "\n");
    stderr = stderr.replace("\r\n", "\n");
    let status = child.wait().ok();
    let mut returncode = status.and_then(|status| status.code()).unwrap_or(-1);

    if timed_out {
        stderr = format!("脚本执行超时（{}秒）", timeout.as_secs());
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

/// The interpreter that runs user scripts: the host-provided one when present,
/// else the copy shipped next to this binary.
fn python_executable(script_path: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTHON") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Some(found) = config::python_executable(&service_root()) {
        return found;
    }
    let _ = script_path;
    PathBuf::from("python")
}

/// Run one script, holding the benches the script declares for as long as it
/// runs.
///
/// The gate lives here rather than at each route so every way a script can be
/// started — `POST /scripts/{id}/run`, `POST /cases/{id}/run`, a workflow batch,
/// a plan fire — takes the same benches. A bench an enclosing plan fire already
/// holds is not taken twice (see `resources::acquire_for_run`); a bench held by
/// somebody else is a 409 naming the holder, before any execution row exists.
pub fn execute_script(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    script: &Value,
    timeout: Duration,
) -> ApiResult<Value> {
    let names = crate::workflow::resources::script_resources(script);
    // Under `--stdio-exec` the host holds the bench leases for this run and the
    // executor owns no tables; writing a lease row here would be a second writer.
    if names.is_empty() || super::is_stdio_exec() {
        return execute_script_inner(state, db_path, project_id, script, timeout);
    }
    let conn = db::open(db_path)?;
    let now = crate::workflow::plans::now_local();
    let ttl = timeout.as_secs() as i64 + 120;
    let taken = crate::workflow::resources::acquire_for_run(
        state,
        &conn,
        project_id,
        &names,
        "script_run",
        ttl,
        now,
    )?;
    let result = execute_script_inner(state, db_path, project_id, script, timeout);
    let release_conn = db::open(db_path).unwrap_or(conn);
    crate::workflow::resources::release_for_run(
        state,
        &release_conn,
        project_id,
        &taken,
        crate::workflow::plans::now_local(),
    );
    result
}
