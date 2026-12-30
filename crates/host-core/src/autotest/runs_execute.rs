//! `autotest.runs.execute`: dispatch a workflow run's scripts to the executor
//! child and fold the answers back into the run's step ledger.
//!
//! ADR 0413 step D5, the last engine-side execution route. The engine used to
//! do two things here: dispatch (validate, resolve which scripts the run
//! authored, record the `running` step, flip the run back to `running`) and run
//! the batch in a background thread, then close the step and append the result
//! (the `autotest_run_result` step the panel and the report read). The dispatch
//! is synchronous because the caller must see a refusal immediately; the batch
//! runs in a blocking task and reports through the same steps the engine wrote.
//!
//! The counters keep the engine's two levels (cases vs scripts): `pass/fail/
//! skip` count cases measured by the executor, `error/cancelled/unavailable`
//! only count scripts, and an unrunnable host is neither a pass nor a fail.

use std::path::Path;

use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use super::executor::run_script;
use super::read::{open_project, ReadError};

const MAX_TAIL_CHARS: usize = 2_000;
const MAX_RESULTS: usize = 200;

fn now_iso() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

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

fn internal(message: impl Into<String>) -> ReadError {
    ReadError::Internal(message.into())
}

fn ensure_workflow_tables(conn: &rusqlite::Connection) -> Result<(), ReadError> {
    conn.execute_batch(autotest_db::schema::WORKFLOW_SCHEMA)
        .map_err(|error| internal(format!("workflow tables: {error}")))
}

fn last_payload(
    conn: &rusqlite::Connection,
    run_id: &str,
    tool: &str,
) -> Result<Option<Value>, ReadError> {
    let raw: Option<Option<String>> = conn
        .query_row(
            "SELECT payload_json FROM workflow_steps WHERE run_id = ?1 AND tool = ?2 ORDER BY seq DESC LIMIT 1",
            rusqlite::params![run_id, tool],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| internal(format!("workflow_steps: {error}")))?;
    let Some(Some(text)) = raw else {
        return Ok(None);
    };
    if text.is_empty() {
        return Ok(None);
    }
    Ok(serde_json::from_str(&text).ok())
}

fn append_step(
    conn: &rusqlite::Connection,
    run_id: &str,
    tool: &str,
    stage: &str,
    status: &str,
    summary: &str,
    payload: Option<&Value>,
) -> Result<(), ReadError> {
    let seq: i64 = conn
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM workflow_steps WHERE run_id = ?1",
            [run_id],
            |row| row.get(0),
        )
        .map_err(|error| internal(format!("workflow_steps: {error}")))?;
    let payload_json = payload.map(|value| value.to_string());
    let stamp = now_iso();
    conn.execute(
        "INSERT INTO workflow_steps (run_id, seq, tool, stage, status, summary, payload_json, error_code, started_at, ended_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, '', ?8, ?8)",
        rusqlite::params![run_id, seq, tool, stage, status, summary, payload_json, stamp],
    )
    .map_err(|error| internal(format!("workflow_steps: {error}")))?;
    Ok(())
}

fn close_latest_step(
    conn: &rusqlite::Connection,
    run_id: &str,
    tool: &str,
    status: &str,
    summary: &str,
) -> Result<(), ReadError> {
    let step_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM workflow_steps WHERE run_id = ?1 AND tool = ?2 AND status = 'running' \
             ORDER BY seq DESC LIMIT 1",
            rusqlite::params![run_id, tool],
            |row| row.get(0),
        )
        .optional()
        .map_err(|error| internal(format!("workflow_steps: {error}")))?;
    if let Some(step_id) = step_id {
        conn.execute(
            "UPDATE workflow_steps SET status = ?1, summary = ?2, ended_at = ?3 WHERE id = ?4",
            rusqlite::params![status, summary, now_iso(), step_id],
        )
        .map_err(|error| internal(format!("workflow_steps: {error}")))?;
    }
    Ok(())
}

fn touch_run(
    conn: &rusqlite::Connection,
    run_id: &str,
    stage: Option<&str>,
    status: Option<&str>,
) -> Result<(), ReadError> {
    conn.execute(
        "UPDATE workflow_runs SET updated_at = ?1, stage = COALESCE(?2, stage), \
         status = COALESCE(?3, status) WHERE id = ?4",
        rusqlite::params![now_iso(), stage, status, run_id],
    )
    .map_err(|error| internal(format!("workflow_runs: {error}")))?;
    Ok(())
}

/// What dispatch resolved: the scripts to run, the ids the caller asked for,
/// and the per-script timeout the batch will use.
#[derive(Debug)]
pub struct Dispatched {
    pub rows: Vec<Value>,
    pub script_ids: Vec<String>,
    pub timeout_s: f64,
}

/// Validate and record the dispatch. Anything refused here (no such run, no
/// scripts to run) answers the caller before a background batch exists.
pub fn dispatch(
    data_dir: &Path,
    project_id: &str,
    run_id: &str,
    body: &Value,
) -> Result<Dispatched, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    ensure_workflow_tables(&conn)?;
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM workflow_runs WHERE id = ?1",
            [run_id],
            |row| row.get(0),
        )
        .map_err(|error| internal(format!("workflow_runs: {error}")))?;
    if exists == 0 {
        return Err(ReadError::NotFound(format!("运行不存在: {run_id}")));
    }
    let timeout_s = body
        .get("timeout_s")
        .and_then(Value::as_f64)
        .unwrap_or(60.0);
    let authored = last_payload(&conn, run_id, "autotest_script_author")?.unwrap_or(json!({}));
    let explicit: Vec<String> = body
        .get("script_ids")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .filter(|value| !value.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let mut candidates: Vec<String> = if !explicit.is_empty() {
        explicit
    } else {
        authored
            .get("scripts")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(|item| {
                        item.get("script_id")
                            .and_then(Value::as_str)
                            .filter(|value| !value.is_empty())
                            .map(str::to_string)
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    candidates.retain(|item| !item.is_empty());
    if candidates.is_empty() {
        return Err(ReadError::Conflict(
            "还没有可执行的脚本，先调用 script-author".to_string(),
        ));
    }
    let placeholders = vec!["?"; candidates.len()].join(",");
    let sql = format!("SELECT * FROM scripts WHERE id IN ({placeholders})");
    let rows =
        autotest_db::rows::query_rows(&conn, &sql, rusqlite::params_from_iter(candidates.iter()))
            .map_err(|error| internal(format!("scripts: {error}")))?;
    append_step(
        &conn,
        run_id,
        "autotest_run",
        "authored",
        "running",
        &format!("投递 {} 个脚本", rows.len()),
        Some(&json!({ "script_ids": candidates })),
    )?;
    touch_run(&conn, run_id, None, Some("running"))?;
    Ok(Dispatched {
        rows,
        script_ids: candidates,
        timeout_s,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Pass,
    Fail,
    Skip,
    Error,
    Cancelled,
    Unavailable,
}

impl Outcome {
    fn parse(raw: &str) -> Self {
        match raw {
            "pass" => Self::Pass,
            "fail" => Self::Fail,
            "skip" => Self::Skip,
            "cancelled" => Self::Cancelled,
            "unavailable" => Self::Unavailable,
            _ => Self::Error,
        }
    }

    fn as_str(self) -> &'static str {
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

#[derive(Debug, Default, Clone, Copy)]
struct Tally {
    pass: i64,
    fail: i64,
    skip: i64,
    error: i64,
    cancelled: i64,
    unavailable: i64,
    skipped_scripts: i64,
    scripts: i64,
}

impl Tally {
    fn record(&mut self, status: &str, counts: &Value) {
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

    fn total(&self) -> i64 {
        self.pass + self.fail + self.skip
    }

    fn stats(&self, duration_ms: f64) -> Value {
        json!({
            "total": self.total(),
            "pass": self.pass,
            "skip": self.skip,
            "fail": self.fail,
            "error": self.error,
            "cancelled": self.cancelled,
            "unavailable": self.unavailable,
            "skipped_scripts": self.skipped_scripts,
            "scripts": self.scripts,
            "duration_ms": round1(duration_ms),
        })
    }
}

/// Run the dispatched scripts one after another (serial on purpose: one batch
/// shares a test environment) and write the outcome back into the run's step
/// ledger, exactly as the engine's background thread did.
pub fn run_batch(data_dir: &Path, project_id: &str, run_id: &str, rows: &[Value], timeout_s: f64) {
    let timeout = timeout_s.max(0.1) as u64;
    let mut results: Vec<Value> = Vec::new();
    let mut tally = Tally::default();
    let mut started = 0.0f64;
    for script in rows.iter().take(MAX_RESULTS) {
        let Some(script_id) = script.get("id").and_then(Value::as_str) else {
            continue;
        };
        let response = match run_script(data_dir, project_id, script_id, timeout.max(1)) {
            Ok(value) => value,
            Err(error) => {
                tracing::warn!(run_id = %run_id, script = %script_id, detail = %error, "run script failed");
                continue;
            }
        };
        let status = response
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("error")
            .to_string();
        let counts = response.get("counts").cloned().unwrap_or_else(|| json!({}));
        tally.record(&status, &counts);
        let bucket = Outcome::parse(&status).as_str();
        let duration = response
            .get("duration_ms")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        started += duration;
        let unavailable = bucket == "unavailable";
        results.push(json!({
            "script_id": script_id,
            "script_name": script.get("name").and_then(Value::as_str).unwrap_or(""),
            "case_id": script.get("case_id").and_then(Value::as_str).unwrap_or(""),
            "execution_id": response.get("execution_id").cloned().unwrap_or(Value::Null),
            "status": bucket,
            "success": response.get("success").and_then(Value::as_bool).unwrap_or(false),
            "runnable": !unavailable,
            "unavailable_reason": if unavailable {
                response.get("failure").cloned().unwrap_or(Value::Null)
            } else {
                Value::Null
            },
            "plugin_autoload": true,
            "duration_ms": round1(duration),
            "failure": tail(response.get("failure").and_then(Value::as_str).unwrap_or("")),
            "stdout_tail": tail(response.get("stdout").and_then(Value::as_str).unwrap_or("")),
            "stderr_tail": tail(response.get("stderr").and_then(Value::as_str).unwrap_or("")),
        }));
    }
    let payload = json!({
        "results": results,
        "stats": tally.stats(started),
        "runnable": tally.unavailable == 0,
    });
    let Ok(Some(conn)) = open_project(data_dir, project_id) else {
        return;
    };
    if let Err(error) = ensure_workflow_tables(&conn) {
        tracing::warn!(run_id = %run_id, detail = %error, "workflow tables");
        return;
    }
    let fail = tally.fail;
    let error_count = tally.error;
    let unavailable = tally.unavailable;
    let step_status = if unavailable > 0 {
        "warning"
    } else if fail == 0 && error_count == 0 {
        "ok"
    } else {
        "warning"
    };
    let summary = format!(
        "跑完 {} 个脚本、{} 条用例，通过 {}",
        tally.scripts,
        tally.total(),
        tally.pass
    );
    if let Err(error) = close_latest_step(&conn, run_id, "autotest_run", step_status, &summary) {
        tracing::warn!(run_id = %run_id, detail = %error, "close step");
    }
    let result_summary = format!(
        "{pass}/{total_asserted} 通过（{skip} 条骨架跳过），失败 {fail}，异常 {error_count}, 无法执行 {unavailable}",
        pass = tally.pass,
        total_asserted = tally.total() - tally.skip,
        skip = tally.skip,
    );
    if let Err(error) = append_step(
        &conn,
        run_id,
        "autotest_run_result",
        "executed",
        step_status,
        &result_summary,
        Some(&payload),
    ) {
        tracing::warn!(run_id = %run_id, detail = %error, "append result");
    }
    if let Err(error) = touch_run(&conn, run_id, Some("executed"), None) {
        tracing::warn!(run_id = %run_id, detail = %error, "touch run");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autotest::paths;

    fn setup(dir: &Path) -> (std::path::PathBuf, rusqlite::Connection) {
        let project = paths::projects_dir(dir).join("proj_run");
        std::fs::create_dir_all(project.join("scripts")).unwrap();
        std::fs::write(project.join("project.json"), r#"{"name":"proj_run"}"#).unwrap();
        let db_path = project.join("data.db");
        let conn = autotest_db::open(&db_path).unwrap();
        autotest_db::ensure_project(&conn).unwrap();
        conn.execute_batch(autotest_db::schema::WORKFLOW_SCHEMA)
            .unwrap();
        conn.execute(
            "INSERT INTO workflow_runs (id, project_id, stage, status, created_at, updated_at) \
             VALUES ('run_1', 'proj_run', 'authored', 'done', '2026-12-17T10:00:00', '2026-12-17T10:00:00')",
            [],
        )
        .unwrap();
        (project, conn)
    }

    #[test]
    fn an_unknown_run_and_an_empty_shelf_are_refused_before_dispatch() {
        let dir = tempfile::tempdir().unwrap();
        let (_project, _conn) = setup(dir.path());
        let missing = dispatch(dir.path(), "proj_run", "run_missing", &json!({})).unwrap_err();
        assert!(
            matches!(missing, ReadError::NotFound(ref text) if text == "运行不存在: run_missing")
        );
        let empty = dispatch(dir.path(), "proj_run", "run_1", &json!({})).unwrap_err();
        assert!(
            matches!(empty, ReadError::Conflict(ref text) if text == "还没有可执行的脚本，先调用 script-author"),
            "{empty}"
        );
        // A refused dispatch writes no step and leaves the run where it was.
        let project = paths::projects_dir(dir.path()).join("proj_run");
        let conn = autotest_db::open(&project.join("data.db")).unwrap();
        let steps: i64 = conn
            .query_row("SELECT COUNT(*) FROM workflow_steps", [], |row| row.get(0))
            .unwrap();
        assert_eq!(steps, 0);
    }

    /// Real child: dispatch records the `running` step, the batch runs serially
    /// and the ledger closes with the engine's own shape. Guarded by
    /// `PI_AUTOTEST_ENGINE`.
    #[test]
    fn a_dispatched_batch_writes_the_run_ledger_and_folds_the_stats() {
        let Some(engine) = std::env::var_os("PI_AUTOTEST_ENGINE") else {
            return;
        };
        assert!(Path::new(&engine).is_file());
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();
        let (project, conn) = setup(data_dir);
        conn.execute(
            "INSERT INTO test_cases (id, title, status) VALUES ('case_a', '通过用例', '未执行')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO test_cases (id, title, status) VALUES ('case_b', '失败用例', '未执行')",
            [],
        )
        .unwrap();
        let ok_path = project.join("scripts").join("ok.txt");
        std::fs::write(&ok_path, "echo run-exec-ok").unwrap();
        let bad_path = project.join("scripts").join("bad.txt");
        std::fs::write(
            &bad_path,
            if cfg!(windows) { "exit /b 3" } else { "exit 3" },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scripts (id, case_id, name, language, filepath) VALUES ('s_ok', 'case_a', 'ok', 'command', ?1)",
            [ok_path.to_string_lossy().to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scripts (id, case_id, name, language, filepath) VALUES ('s_bad', 'case_b', 'bad', 'command', ?1)",
            [bad_path.to_string_lossy().to_string()],
        )
        .unwrap();

        let dispatched = dispatch(
            data_dir,
            "proj_run",
            "run_1",
            &json!({ "script_ids": ["s_ok", "s_bad"], "timeout_s": 30 }),
        )
        .expect("dispatch");
        assert_eq!(dispatched.rows.len(), 2);
        // Dispatch itself wrote the running step and flipped the run back.
        let (tool, status): (String, String) = conn
            .query_row(
                "SELECT tool, status FROM workflow_steps WHERE run_id = 'run_1' ORDER BY seq DESC LIMIT 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (tool.as_str(), status.as_str()),
            ("autotest_run", "running")
        );
        let run_status: String = conn
            .query_row(
                "SELECT status FROM workflow_runs WHERE id = 'run_1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(run_status, "running");

        run_batch(
            data_dir,
            "proj_run",
            "run_1",
            &dispatched.rows,
            dispatched.timeout_s,
        );

        // The submission step closed, the result step was appended, the run
        // stage moved to executed.
        let steps: Vec<(String, String, String)> = conn
            .prepare("SELECT tool, status, summary FROM workflow_steps WHERE run_id = 'run_1' ORDER BY seq")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(steps.len(), 2, "{steps:?}");
        assert_eq!(steps[0].0, "autotest_run");
        assert_eq!(
            steps[0].1, "warning",
            "one failed script makes the step a warning"
        );
        assert_eq!(steps[0].2, "跑完 2 个脚本、2 条用例，通过 1");
        assert_eq!(steps[1].0, "autotest_run_result");
        let (stage, status): (String, String) = conn
            .query_row(
                "SELECT stage, status FROM workflow_runs WHERE id = 'run_1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((stage.as_str(), status.as_str()), ("executed", "running"));
        let payload: Value = serde_json::from_str(
            &conn
                .query_row(
                    "SELECT payload_json FROM workflow_steps WHERE tool = 'autotest_run_result'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(payload["stats"]["scripts"], json!(2), "{payload}");
        assert_eq!(payload["stats"]["total"], json!(2));
        assert_eq!(payload["stats"]["pass"], json!(1));
        assert_eq!(payload["stats"]["fail"], json!(1));
        assert_eq!(payload["runnable"], json!(true));
        let results = payload["results"].as_array().expect("results");
        assert_eq!(results.len(), 2);
        // The query returns rows by id order, not candidate order; pick by id.
        let ok = results
            .iter()
            .find(|row| row["script_id"] == json!("s_ok"))
            .expect("ok row");
        let bad = results
            .iter()
            .find(|row| row["script_id"] == json!("s_bad"))
            .expect("bad row");
        assert_eq!(ok["status"], json!("pass"));
        assert_eq!(bad["status"], json!("fail"));
        assert!(ok["execution_id"].as_i64().unwrap_or(0) > 0);
    }
}
