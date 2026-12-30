//! Running a script through the engine's executor child (ADR 0413 step D5).
//!
//! The host owns every row; the child owns only the running. `run_script`
//! allocates the `executions` row, spawns `pi-autotest --stdio-exec` with the
//! task on stdin, turns each NDJSON line the child prints into the table it
//! belongs to (`exec.event` → `execution_events`, `exec.done` → the four
//! columns plus the case row and the test case's status) and, when the child
//! disappears without a `done` line, writes the `unavailable` ending instead of
//! pretending a verdict. The child never opens the database for writing.
//!
//! Cancellation is the host stopping the process: the row is already in
//! `执行中`, `cancel` flips the flag and kills the child tree, and the waiting
//! thread finishes the run as `已取消` with a skip (the engine's own cancelled
//! vocabulary: `skip` counts, label `已取消`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};

use super::paths;
use super::read::{open_project, ReadError};

#[cfg(windows)]
const ENGINE_NAME: &str = "pi-autotest.exe";
#[cfg(not(windows))]
const ENGINE_NAME: &str = "pi-autotest";

/// One live child: the row it writes into and how to stop it.
struct Running {
    pid: u32,
    cancelled: Arc<AtomicBool>,
}

fn running() -> &'static Mutex<HashMap<String, Running>> {
    static RUNNING: OnceLock<Mutex<HashMap<String, Running>>> = OnceLock::new();
    RUNNING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn run_key(project_id: &str, execution_id: i64) -> String {
    format!("{project_id}:{execution_id}")
}

fn engine_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("PI_AUTOTEST_ENGINE") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let sibling = dir.join(ENGINE_NAME);
    if sibling.is_file() {
        return Some(sibling);
    }
    let packaged = dir.parent()?.join("autotest").join(ENGINE_NAME);
    if packaged.is_file() {
        return Some(packaged);
    }
    None
}

/// Stop a child tree. Windows needs `taskkill /T` because a pytest run is a
/// grandchild of the executor; elsewhere a plain SIGKILL on the pid is enough.
fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
    }
}

/// The final write a run ends with. `done` carries what the engine decided;
/// the two host-made endings (cancelled, unavailable) reuse the engine's own
/// vocabulary so the pages print the same words they always did.
struct Ending {
    execution_id: i64,
    script_id: String,
    case_id: String,
    status_label: String,
    case_result: String,
    status: String,
    counts: (i64, i64, i64),
    failure: Option<String>,
    write_case_row: bool,
}

fn finish(conn: &rusqlite::Connection, ending: &Ending) -> Result<(), ReadError> {
    let (pass, fail, skip) = ending.counts;
    if ending.write_case_row
        && !ending.case_id.is_empty()
        && ending.case_id != ending.script_id.as_str()
    {
        conn.execute(
            "INSERT INTO execution_cases (execution_id, case_id, result, duration_ms, error_message) \
             VALUES (?1, ?2, ?3, ?4, ?5)",
            rusqlite::params![
                ending.execution_id,
                ending.case_id,
                ending.case_result,
                rusqlite::types::Null,
                ending.failure
            ],
        )
        .map_err(|error| ReadError::Internal(format!("execution_cases: {error}")))?;
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM test_cases WHERE id = ?1",
                [ending.case_id.as_str()],
                |row| row.get(0),
            )
            .unwrap_or(0);
        if exists > 0 {
            conn.execute(
                "UPDATE test_cases SET status = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2",
                rusqlite::params![ending.case_result, ending.case_id],
            )
            .map_err(|error| ReadError::Internal(format!("test_cases: {error}")))?;
        }
    }
    conn.execute(
        "UPDATE executions SET status = ?1, finished_at = CURRENT_TIMESTAMP, total = ?2, \
         passed = ?3, failed = ?4, skipped = ?5, running = 0 WHERE id = ?6",
        rusqlite::params![
            ending.status_label,
            pass + fail + skip,
            pass,
            fail,
            skip,
            ending.execution_id
        ],
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
    Ok(())
}

fn append_event(
    conn: &rusqlite::Connection,
    execution_id: i64,
    event: &Value,
) -> Result<(), ReadError> {
    let seq = event.get("seq").and_then(Value::as_i64).unwrap_or(0);
    let kind = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    conn.execute(
        "INSERT INTO execution_events (execution_id, seq, type, payload) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![execution_id, seq, kind, event.to_string()],
    )
    .map_err(|error| ReadError::Internal(format!("execution_events: {error}")))?;
    Ok(())
}

/// Everything the host knows about the run after the child's stdout closed.
struct RunState {
    script_name: String,
    case_id: String,
    executor: String,
    channel: String,
    last_event: Value,
    done: Option<Value>,
    error: Option<String>,
}

/// Turn the child's NDJSON stream into rows.
fn drain(
    conn: &rusqlite::Connection,
    execution_id: i64,
    stdout: Option<Box<dyn std::io::Read>>,
    stderr: Option<Box<dyn std::io::Read>>,
    script_id: &str,
    state: &mut RunState,
) -> Result<(), ReadError> {
    use std::io::BufRead;
    let mut seq: i64 = 0;
    let stdout: Box<dyn std::io::Read> = stdout.unwrap_or_else(|| Box::new(std::io::empty()));
    let stderr: Box<dyn std::io::Read> = stderr.unwrap_or_else(|| Box::new(std::io::empty()));
    for line in std::io::BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = message
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match kind.as_str() {
            "exec.header" => {
                if let Some(value) = message.get("executor").and_then(Value::as_str) {
                    state.executor = value.to_string();
                }
                if let Some(value) = message.get("channel").and_then(Value::as_str) {
                    state.channel = value.to_string();
                }
                if let Some(value) = message.get("scriptName").and_then(Value::as_str) {
                    state.script_name = value.to_string();
                }
                conn.execute(
                    "UPDATE executions SET executor = ?1, channel = ?2, name = ?3 WHERE id = ?4",
                    rusqlite::params![
                        state.executor,
                        state.channel,
                        if state.script_name.is_empty() {
                            script_id.to_string()
                        } else {
                            state.script_name.clone()
                        },
                        execution_id
                    ],
                )
                .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
            }
            "exec.event" => {
                if let Some(event) = message.get("event") {
                    let mut event = event.clone();
                    if let Value::Object(ref mut map) = event {
                        map.insert("seq".to_string(), Value::from(seq));
                    }
                    append_event(conn, execution_id, &event)?;
                    state.last_event = event;
                    seq += 1;
                }
            }
            "exec.done" => {
                state.done = Some(message);
            }
            "exec.error" => {
                state.error = message
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            _ => {}
        }
    }
    let mut stderr_text = String::new();
    let _ = std::io::Read::read_to_string(&mut { stderr }, &mut stderr_text);
    if state.error.is_none() && state.done.is_none() {
        let tail = stderr_text
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or("")
            .to_string();
        if !tail.is_empty() {
            state.error = Some(tail);
        }
    }
    Ok(())
}

/// `autotest.executions.run` / `autotest.scripts.run`: run one script row
/// through the executor child, synchronously. Returns the legacy envelope the
/// panel reads (`status`, `status_label`, `counts`, `execution_id`, …).
pub fn run_script(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
    timeout_s: u64,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let script =
        autotest_db::rows::query_one(&conn, "SELECT * FROM scripts WHERE id = ?1", [script_id])
            .map_err(|error| ReadError::Internal(format!("scripts: {error}")))?
            .ok_or_else(|| ReadError::NotFound("脚本不存在".to_string()))?;
    let filepath = script.get("filepath").and_then(Value::as_str).unwrap_or("");
    if filepath.is_empty() || !Path::new(filepath).is_file() {
        return Err(ReadError::NotFound("脚本文件不存在".to_string()));
    }
    let script_name = script.get("name").and_then(Value::as_str).unwrap_or("");
    let case_id = script
        .get("case_id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or(script_id)
        .to_string();
    let Some(binary) = engine_binary() else {
        return Err(ReadError::Internal(
            "autotest 引擎可执行文件不存在".to_string(),
        ));
    };
    let db_path = paths::project_db(data_dir, project_id)
        .ok_or_else(|| ReadError::Invalid("项目 id 不合法".to_string()))?;
    // Bench leases first: a bench held by somebody else is a conflict naming
    // the holder *before* any execution row exists, exactly as the engine's
    // gate did. The child skips its own gate under `--stdio-exec`.
    let lease_names = super::leases::script_resources(&script);
    let taken = if lease_names.is_empty() {
        Vec::new()
    } else {
        super::leases::acquire_for_run(
            &conn,
            project_id,
            &lease_names,
            "script_run",
            timeout_s as i64 + 120,
            super::leases::now_local(),
        )?
    };

    conn.execute(
        "INSERT INTO executions (name, status, total, executor, channel) VALUES (?1, ?2, 1, ?3, ?4)",
        rusqlite::params![script_name, "执行中", "", ""],
    )
    .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
    let execution_id = conn.last_insert_rowid();
    let mut state = RunState {
        script_name: script_name.to_string(),
        case_id: case_id.clone(),
        executor: String::new(),
        channel: String::new(),
        last_event: Value::Null,
        done: None,
        error: None,
    };

    let task = json!({
        "executionId": execution_id,
        "projectId": project_id,
        "dbPath": db_path,
        "script": script,
        "timeoutS": timeout_s,
    });
    let mut child = match Command::new(&binary)
        .arg("--stdio-exec")
        .current_dir(binary.parent().unwrap_or_else(|| Path::new(".")))
        .env("AUTOTEST_DATA_DIR", data_dir)
        .env("AUTOTEST_REPO_DIR", paths::repo_dir(data_dir))
        .env(
            "AUTOTEST_SETTINGS_FILE",
            data_dir.join("autotest").join("platform-settings.json"),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let ending = Ending {
                execution_id,
                script_id: script_id.to_string(),
                case_id: case_id.clone(),
                status_label: "无法执行".to_string(),
                case_result: "未执行".to_string(),
                status: "unavailable".to_string(),
                counts: (0, 0, 0),
                failure: Some(format!("启动执行器失败：{error}")),
                write_case_row: true,
            };
            finish(&conn, &ending)?;
            super::leases::release(&conn, &taken, super::leases::now_local());
            let warnings = write_junit_artifact(&conn, &db_path, execution_id);
            let mut answer = summary(&conn, execution_id, script_id, &case_id, &state, &ending);
            answer["listeners"] = json!({ "warnings": warnings });
            return Ok(answer);
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = stdin.write_all(task.to_string().as_bytes());
    }
    let pid = child.id();
    let cancelled = Arc::new(AtomicBool::new(false));
    running().lock().expect("running lock").insert(
        run_key(project_id, execution_id),
        Running {
            pid,
            cancelled: Arc::clone(&cancelled),
        },
    );

    let stdout = child
        .stdout
        .take()
        .map(|handle| Box::new(handle) as Box<dyn std::io::Read>);
    let stderr = child
        .stderr
        .take()
        .map(|handle| Box::new(handle) as Box<dyn std::io::Read>);
    let drained = {
        let conn = &conn;
        let mut sink = StdioSink { conn, execution_id };
        sink.read(stdout, stderr, script_id, &mut state)
    };
    let status = child.wait().ok();
    running()
        .lock()
        .expect("running lock")
        .remove(&run_key(project_id, execution_id));
    drained?;

    let ended = if cancelled.load(Ordering::SeqCst) {
        let reason = "已取消：cancelled by user".to_string();
        let mut next = state
            .last_event
            .get("seq")
            .and_then(Value::as_i64)
            .unwrap_or(-1)
            + 1;
        let event = json!({
            "schemaVersion": 1, "type": "case.end", "runId": "",
            "caseId": case_id, "status": "skip", "durationMs": 0.0,
            "failure": reason, "seq": next,
        });
        append_event(&conn, execution_id, &event)?;
        next += 1;
        let event = json!({
            "schemaVersion": 1, "type": "run.end", "runId": "", "status": "cancelled",
            "counts": { "pass": 0, "fail": 0, "skip": 1 },
            "durationMs": 0.0, "replayHits": 0, "modelCalls": 0, "seq": next,
        });
        append_event(&conn, execution_id, &event)?;
        Ending {
            execution_id,
            script_id: script_id.to_string(),
            case_id: case_id.clone(),
            status_label: "已取消".to_string(),
            case_result: "已取消".to_string(),
            status: "cancelled".to_string(),
            counts: (0, 0, 1),
            failure: Some(reason),
            write_case_row: true,
        }
    } else {
        match state.done.clone() {
            Some(done) => {
                let count = |name: &str| {
                    done.get("counts")
                        .and_then(|value| value.get(name))
                        .and_then(Value::as_i64)
                        .unwrap_or(0)
                };
                let failure = done
                    .get("failure")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                Ending {
                    execution_id,
                    script_id: script_id.to_string(),
                    case_id: case_id.clone(),
                    status_label: done
                        .get("statusLabel")
                        .and_then(Value::as_str)
                        .unwrap_or("已完成")
                        .to_string(),
                    case_result: done
                        .get("caseResult")
                        .and_then(Value::as_str)
                        .unwrap_or("通过")
                        .to_string(),
                    status: done
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("pass")
                        .to_string(),
                    counts: (count("pass"), count("fail"), count("skip")),
                    failure,
                    write_case_row: done
                        .get("writeCaseRow")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                }
            }
            None => {
                let reason = state.error.clone().unwrap_or_else(|| {
                    format!(
                        "执行器异常退出（退出码 {:?}）",
                        status.and_then(|status| status.code())
                    )
                });
                let mut next = state
                    .last_event
                    .get("seq")
                    .and_then(Value::as_i64)
                    .unwrap_or(-1)
                    + 1;
                let event = json!({
                    "schemaVersion": 1, "type": "case.end", "runId": "",
                    "caseId": case_id, "status": "unavailable", "durationMs": 0.0,
                    "failure": reason, "seq": next,
                });
                append_event(&conn, execution_id, &event)?;
                next += 1;
                let event = json!({
                    "schemaVersion": 1, "type": "run.end", "runId": "", "status": "unavailable",
                    "counts": { "pass": 0, "fail": 0, "skip": 0 },
                    "durationMs": 0.0, "replayHits": 0, "modelCalls": 0, "seq": next,
                });
                append_event(&conn, execution_id, &event)?;
                Ending {
                    execution_id,
                    script_id: script_id.to_string(),
                    case_id: case_id.clone(),
                    status_label: "无法执行".to_string(),
                    case_result: "未执行".to_string(),
                    status: "unavailable".to_string(),
                    counts: (0, 0, 0),
                    failure: Some(reason),
                    write_case_row: true,
                }
            }
        }
    };
    finish(&conn, &ended)?;
    super::leases::release(&conn, &taken, super::leases::now_local());
    if state.executor == "agent-browser" {
        // Locator learning is a side effect of a real browser run, never a
        // verdict: a write-back problem is logged, not reported as a failure.
        if let Err(error) = record_browser_locators(&conn, project_id, execution_id, &filepath) {
            tracing::warn!(%error, "agent-browser locator write-back skipped");
        }
    }
    let warnings = write_junit_artifact(&conn, &db_path, execution_id);
    let mut answer = summary(&conn, execution_id, script_id, &case_id, &state, &ended);
    answer["listeners"] = json!({ "warnings": warnings });
    Ok(answer)
}

/// The result listener the in-process engine runs after a finished row, reduced
/// to the part that applies to a host-owned run: the JUnit artifact next to the
/// run (`reports/executions/<id>.junit.xml`). A listener problem is a warning on
/// the answer, never a different verdict.
fn write_junit_artifact(
    conn: &rusqlite::Connection,
    db_path: &Path,
    execution_id: i64,
) -> Vec<Value> {
    let mut warnings = Vec::new();
    match autotest_db::junit::document(conn, execution_id) {
        Ok(Some(xml)) => {
            let dir = db_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("reports")
                .join("executions");
            let written = std::fs::create_dir_all(&dir)
                .and_then(|_| std::fs::write(dir.join(format!("{execution_id}.junit.xml")), xml));
            if let Err(error) = written {
                warnings.push(json!({
                    "listener": "junit_artifact",
                    "error": error.to_string(),
                }));
            }
        }
        Ok(None) => {}
        Err(error) => warnings.push(json!({
            "listener": "junit_artifact",
            "error": error.to_string(),
        })),
    }
    warnings
}

/// The verified-locator write the browser channel does during a run used to
/// live inside the channel; under `--stdio-exec` the child owns no connection,
/// so the host replays it from what the stream already carries.
///
/// The script file says which steps are `click`/`fill` and under what intent;
/// a `step.end` for that step with status `pass` is the proof the CLI accepted
/// it; the last passing `snapshot`'s output maps refs to accessible names. A
/// row is written per verified action, under the same (page, intent, action)
/// key the engine used.
fn record_browser_locators(
    conn: &rusqlite::Connection,
    project_id: &str,
    execution_id: i64,
    script_path: &str,
) -> Result<(), ReadError> {
    let bytes = std::fs::read(script_path)
        .map_err(|error| ReadError::Internal(format!("script read: {error}")))?;
    let spec: Value = serde_json::from_slice(&bytes)
        .map_err(|error| ReadError::Invalid(format!("script json: {error}")))?;
    let Some(steps) = spec.get("steps").and_then(Value::as_array) else {
        return Ok(());
    };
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
    if target.trim().is_empty() {
        return Ok(());
    }
    // stepId → (status, detail) from the stream this run wrote.
    let rows = autotest_db::rows::query_rows(
        conn,
        "SELECT payload FROM execution_events WHERE execution_id = ?1 ORDER BY seq",
        [execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("execution_events: {error}")))?;
    let mut steps_by_id: std::collections::HashMap<String, (String, Value)> =
        std::collections::HashMap::new();
    for row in rows {
        let Some(payload) = row.get("payload").and_then(Value::as_str) else {
            continue;
        };
        let Ok(event) = serde_json::from_str::<Value>(payload) else {
            continue;
        };
        if event.get("type").and_then(Value::as_str) != Some("step.end") {
            continue;
        }
        let Some(step_id) = event.get("stepId").and_then(Value::as_str) else {
            continue;
        };
        if !step_id.starts_with("ab-step-") {
            continue;
        }
        steps_by_id.insert(
            step_id.to_string(),
            (
                event
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                event.get("detail").cloned().unwrap_or(Value::Null),
            ),
        );
    }
    if steps_by_id.is_empty() {
        return Ok(());
    }
    autotest_db::locators::ensure(conn)
        .map_err(|error| ReadError::Internal(format!("kb_locators: {error}")))?;
    let mut snapshot_names: std::collections::HashMap<String, String> =
        std::collections::HashMap::new();
    for (index, step) in steps.iter().enumerate() {
        let action = step
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let Some((status, detail)) = steps_by_id.get(&format!("ab-step-{index}")) else {
            continue;
        };
        if action == "snapshot" {
            if status == "pass" {
                let output = detail.get("output").and_then(Value::as_str).unwrap_or("");
                snapshot_names = autotest_db::locators::parse_snapshot_names(output);
            }
            continue;
        }
        if (action != "click" && action != "fill") || status != "pass" {
            continue;
        }
        if detail.get("spawned").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let selector = step.get("ref").and_then(Value::as_str).unwrap_or("");
        if selector.is_empty() {
            continue;
        }
        let intent = step
            .get("intent")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| snapshot_names.get(selector).cloned());
        let Some(intent) = intent else {
            continue;
        };
        // A single bad row must not stop the rest of the library update.
        let _ = autotest_db::locators::record_verified(
            conn, project_id, &target, &intent, &action, selector,
        );
    }
    Ok(())
}

/// `max_attempts` retry budget, same rules as the engine's `workflow::retry`:
/// a pass, a skip or an `unavailable` stops the loop; every attempt keeps its
/// own execution row with `execution_cases.attempt` stamped, so "failed then
/// passed" has a history to read.
pub const MAX_ATTEMPTS_CEILING: u32 = 5;

fn stamp_attempt(
    conn: &rusqlite::Connection,
    execution_id: i64,
    attempt: i64,
) -> Result<(), ReadError> {
    conn.execute(
        "UPDATE execution_cases SET attempt = ?1 WHERE execution_id = ?2",
        rusqlite::params![attempt, execution_id],
    )
    .map_err(|error| ReadError::Internal(format!("execution_cases: {error}")))?;
    Ok(())
}

/// Run one script up to `max_attempts` times; the answer keeps the single-run
/// shape under `result` plus the attempt ledger beside it.
pub fn run_with_attempts(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
    timeout_s: u64,
    max_attempts: u32,
) -> Result<Value, ReadError> {
    let budget = max_attempts.clamp(1, MAX_ATTEMPTS_CEILING);
    let mut attempts: Vec<Value> = Vec::new();
    let mut statuses: Vec<String> = Vec::new();
    let mut last: Option<Value> = None;
    for attempt in 1..=budget {
        let mut result = run_script(data_dir, project_id, script_id, timeout_s)?;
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
            if let Some(conn) = open_project(data_dir, project_id)? {
                stamp_attempt(&conn, execution_id, attempt as i64)?;
            }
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
        if status != "fail" && status != "error" {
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
        "flaky_within_run": saw_fail && saw_pass,
        "attempts": attempts,
        "result": last,
    }))
}

/// `autotest.cases.run`: run every script a case owns, one after the other, and
/// roll the per-run statuses up the way the engine's route did (`fail` if any
/// run is neither pass nor skip; `skip` when every run skipped or was
/// unavailable; otherwise `pass`).
pub fn run_case(
    data_dir: &Path,
    project_id: &str,
    case_id: &str,
    timeout_s: u64,
    max_attempts: u32,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM test_cases WHERE id = ?1",
            [case_id],
            |row| row.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        return Err(ReadError::NotFound("用例不存在".to_string()));
    }
    let scripts = autotest_db::rows::query_rows(
        &conn,
        "SELECT * FROM scripts WHERE case_id = ?1 ORDER BY created_at ASC",
        [case_id],
    )
    .map_err(|error| ReadError::Internal(format!("scripts: {error}")))?;
    if scripts.is_empty() {
        return Err(ReadError::Conflict("该用例还没有关联脚本".to_string()));
    }
    let budget = max_attempts.clamp(1, autotest_db::attempts::MAX_ATTEMPTS_CEILING);
    let mut runs = Vec::new();
    for script in &scripts {
        let Some(script_id) = script.get("id").and_then(Value::as_str) else {
            continue;
        };
        // Same rule as the engine's `workflow::retry`: only a real failure earns
        // another try, and the attempt is stamped in `execution_cases.attempt`
        // so both read paths report the same "第 N 次尝试".
        let mut attempt: u32 = 1;
        let mut last: Option<Value> = None;
        loop {
            let outcome = run_script(data_dir, project_id, script_id, timeout_s);
            let status = match &outcome {
                Ok(result) => result
                    .get("status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                Err(error) => {
                    last = Some(json!({ "status": "error", "failure": error.to_string() }));
                    "error".to_string()
                }
            };
            if let Ok(result) = outcome {
                if budget > 1 {
                    if let Some(execution_id) = result.get("execution_id").and_then(Value::as_i64) {
                        let stamp =
                            autotest_db::attempts::stamp(&conn, execution_id, attempt as i64)
                                .map_err(|error| {
                                    ReadError::Internal(format!("attempt stamp: {error}"))
                                });
                        stamp?;
                    }
                }
                let mut result = result;
                if let Some(object) = result.as_object_mut() {
                    if budget > 1 {
                        object.insert("attempt".to_string(), json!(attempt));
                        object.insert("max_attempts".to_string(), json!(budget));
                    }
                }
                last = Some(result);
            }
            if !autotest_db::attempts::should_retry(&status, attempt, budget) {
                break;
            }
            attempt += 1;
        }
        if let Some(result) = last {
            runs.push(result);
        }
    }
    drop(conn);
    let failed = runs.iter().any(|run| {
        !matches!(
            run.get("status").and_then(Value::as_str),
            Some("pass") | Some("skip")
        )
    });
    let all_skipped = !runs.is_empty()
        && runs.iter().all(|run| {
            matches!(
                run.get("status").and_then(Value::as_str),
                Some("skip") | Some("unavailable")
            )
        });
    Ok(json!({
        "case_id": case_id,
        "status": if failed { "fail" } else if all_skipped { "skip" } else { "pass" },
        "runs": runs,
        "max_attempts": budget,
    }))
}

/// Small adapter so `drain` can keep the connection and the run state apart.
struct StdioSink<'a> {
    conn: &'a rusqlite::Connection,
    execution_id: i64,
}

impl StdioSink<'_> {
    fn read(
        &mut self,
        stdout: Option<Box<dyn std::io::Read>>,
        stderr: Option<Box<dyn std::io::Read>>,
        script_id: &str,
        state: &mut RunState,
    ) -> Result<(), ReadError> {
        drain(
            self.conn,
            self.execution_id,
            stdout,
            stderr,
            script_id,
            state,
        )
    }
}

fn summary(
    conn: &rusqlite::Connection,
    execution_id: i64,
    script_id: &str,
    case_id: &str,
    state: &RunState,
    ending: &Ending,
) -> Value {
    let (pass, fail, skip) = ending.counts;
    // The script editor's run pane prints stdout / stderr / the exit code and
    // the duration; those live in the stream already written, so the answer is
    // assembled from it instead of asking the child for a second form.
    let mut stdout = String::new();
    let mut stderr = String::new();
    let mut returncode = Value::Null;
    let mut run_id = String::new();
    if let Ok(rows) = autotest_db::rows::query_rows(
        conn,
        "SELECT payload FROM execution_events WHERE execution_id = ?1 ORDER BY seq",
        [execution_id],
    ) {
        for row in rows {
            let Some(payload) = row.get("payload").and_then(Value::as_str) else {
                continue;
            };
            let Ok(event) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            match event.get("type").and_then(Value::as_str) {
                Some("run.start") => {
                    if let Some(id) = event.get("runId").and_then(Value::as_str) {
                        run_id = id.to_string();
                    }
                }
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
                        returncode = detail.get("returncode").cloned().unwrap_or(Value::Null);
                    }
                }
                _ => {}
            }
        }
    }
    let duration_ms = state
        .done
        .as_ref()
        .and_then(|done| done.get("durationMs"))
        .cloned()
        .unwrap_or(json!(0.0));
    json!({
        "script_id": script_id,
        "execution_id": execution_id,
        "case_id": case_id,
        "run_id": run_id,
        "status": ending.status,
        "status_label": ending.case_result,
        "success": ending.status == "pass",
        "counts": { "pass": pass, "fail": fail, "skip": skip },
        "total": pass + fail + skip,
        "returncode": returncode,
        "stdout": stdout,
        "stderr": stderr,
        "duration_ms": duration_ms,
        "failure": ending.failure,
        "executor": state.executor,
        "channel": state.channel,
    })
}

/// `autotest.executions.cancel`: stop a running child. The row finishes as
/// `已取消` when the waiting thread wakes up — this call only asks.
pub fn cancel(data_dir: &Path, project_id: &str, execution_id: i64) -> Result<Value, ReadError> {
    if !paths::projects_dir(data_dir).join(project_id).is_dir() {
        return Err(ReadError::NotFound("项目不存在".to_string()));
    }
    let key = run_key(project_id, execution_id);
    let target = running()
        .lock()
        .expect("running lock")
        .get(&key)
        .map(|entry| (entry.pid, Arc::clone(&entry.cancelled)));
    let Some((pid, cancelled)) = target else {
        return Err(ReadError::Conflict("该执行已结束或未在运行".to_string()));
    };
    cancelled.store(true, Ordering::SeqCst);
    kill_tree(pid);
    Ok(json!({ "execution_id": execution_id, "status": "cancelling" }))
}

#[cfg(test)]
mod tests;
