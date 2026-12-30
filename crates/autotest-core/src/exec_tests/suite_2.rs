use super::*;

#[test]
fn e2e_cdp_setting_reaches_runner() {
    let _guard = env_lock();
    let dir = scratch_dir("e2e-cdp-setting");
    let home = e2e_home(&dir);
    let runner = cdp_probe_runner(&dir);
    std::fs::write(
        dir.join("settings.json"),
        r#"{"e2eCdpEndpoint":"http://127.0.0.1:9335"}"#,
    )
    .expect("settings");
    let _no_env = EnvGuard::clear("AUTOTEST_E2E_CDP");
    let _node = EnvGuard::set("AUTOTEST_E2E_NODE", "node");
    let _runner = EnvGuard::set("AUTOTEST_E2E_RUNNER", &runner.to_string_lossy());
    let _home = EnvGuard::set("AUTOTEST_E2E_HOME", &home.to_string_lossy());
    let script = e2e_script(&dir);
    let response = run_e2e(&script, &dir, "e2ecdp");
    assert!(
        response["stderr"]
            .as_str()
            .unwrap_or("")
            .contains("CDP=http://127.0.0.1:9335"),
        "{response}"
    );
}

#[test]
fn e2e_cdp_env_overrides_setting() {
    let _guard = env_lock();
    let dir = scratch_dir("e2e-cdp-env");
    let home = e2e_home(&dir);
    let runner = cdp_probe_runner(&dir);
    std::fs::write(
        dir.join("settings.json"),
        r#"{"e2eCdpEndpoint":"http://127.0.0.1:9335"}"#,
    )
    .expect("settings");
    let _env = EnvGuard::set("AUTOTEST_E2E_CDP", "ws://127.0.0.1:9444");
    let _node = EnvGuard::set("AUTOTEST_E2E_NODE", "node");
    let _runner = EnvGuard::set("AUTOTEST_E2E_RUNNER", &runner.to_string_lossy());
    let _home = EnvGuard::set("AUTOTEST_E2E_HOME", &home.to_string_lossy());
    let script = e2e_script(&dir);
    let response = run_e2e(&script, &dir, "e2ecdpv");
    assert!(
        response["stderr"]
            .as_str()
            .unwrap_or("")
            .contains("CDP=ws://127.0.0.1:9444"),
        "{response}"
    );
}

#[test]
fn e2e_missing_runtime_is_unavailable_not_fail() {
    let _guard = env_lock();
    let dir = scratch_dir("e2e-missing");
    let missing_home = dir.join("no-runtime");
    std::fs::create_dir_all(&missing_home).expect("missing home");
    let runner = fake_e2e_runner(&dir, "", 0);
    let _node = EnvGuard::set("AUTOTEST_E2E_NODE", "node");
    let _runner = EnvGuard::set("AUTOTEST_E2E_RUNNER", &runner.to_string_lossy());
    let _home = EnvGuard::set("AUTOTEST_E2E_HOME", &missing_home.to_string_lossy());
    let script = e2e_script(&dir);
    let response = run_e2e(&script, &dir, "e2emiss");
    assert_eq!(response["status"], json!("unavailable"), "{response}");
    assert_eq!(response["runnable"], json!(false), "{response}");
    assert_eq!(response["counts"]["fail"], json!(0), "{response}");
    let reason = response["unavailable_reason"].as_str().unwrap_or("");
    assert!(reason.contains("e2e 运行时未就绪"), "{reason}");
    let events = response["events"].as_array().expect("events");
    let types: Vec<&str> = events
        .iter()
        .map(|e| e["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(types.first().copied(), Some("run.start"));
    assert_eq!(types.last().copied(), Some("run.end"));
    assert_eq!(events.last().unwrap()["status"], json!("unavailable"));
}

// ---------------------------------------------------------------------------
// Real e2e run (opt-in). Uses the pinned runtime at runtime/e2e and a locally
// served page; verifies the channel produces a real screenshot artifact.
// Ignored by default because it needs that runtime, a browser, and port 8791.
// Run with:
//   AUTOTEST_E2E_REAL_CASE=<abs .ts> AUTOTEST_E2E_REAL_DB=<abs .db> \
//     cargo test -p autotest-core e2e_real_case -- --ignored --nocapture
// ---------------------------------------------------------------------------

#[test]
#[ignore]
fn e2e_real_case_runs_and_failure_leaves_screenshot_artifact() {
    let _guard = env_lock();
    let case = std::env::var("AUTOTEST_E2E_REAL_CASE").expect("AUTOTEST_E2E_REAL_CASE");
    let db = std::env::var("AUTOTEST_E2E_REAL_DB").expect("AUTOTEST_E2E_REAL_DB");
    let case = PathBuf::from(case);
    let db_path = PathBuf::from(db);
    assert!(case.is_file(), "real case missing: {}", case.display());
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent).expect("db parent");
    }
    let _ = std::fs::remove_file(&db_path);

    let dir = db_path.parent().unwrap_or_else(|| Path::new("."));
    let state = app_state(dir);
    let mut row = script_row(&case, "e2ereall");
    row["language"] = json!("e2e");
    let response = exec::execute_script(&state, &db_path, "p1", &row, Duration::from_secs(300))
        .expect("execute");
    println!("REAL E2E RESPONSE: {response}");
    // e2e screenshots are captured on failure, not on a green run.
    assert_eq!(response["status"], json!("pass"), "{response}");

    // A deliberately failing variant proves the artifact path end to end.
    let failing_dir = dir.join("failing-case");
    std::fs::create_dir_all(&failing_dir).expect("failing dir");
    let failing_case = failing_dir.join("e2e-failing.e2e.ts");
    std::fs::write(
        &failing_case,
        "// @target http://127.0.0.1:8791\nimport { test, expect } from \"e2e\";\n\
         test(\"fails on purpose\", async ({ app, screen }) => {\n\
           await app.open(\"/e2e-real-page.html\");\n\
           await expect(screen.getByText(\" THIS TEXT DOES NOT EXIST \")).toBeVisible();\n\
         });\n",
    )
    .expect("failing case");
    let failing_db = dir.join("e2e-failing.db");
    let _ = std::fs::remove_file(&failing_db);
    let state2 = app_state(dir);
    let mut row2 = script_row(&failing_case, "e2efailreal");
    row2["language"] = json!("e2e");
    let failed = exec::execute_script(&state2, &failing_db, "p1", &row2, Duration::from_secs(300))
        .expect("execute failing");
    println!("FAILING E2E RESPONSE: {failed}");
    assert_eq!(failed["status"], json!("fail"), "{failed}");

    let events = failed["events"].as_array().expect("events");
    // The runner emits each artifact twice: a relative path from the reporter
    // and the copied absolute path. Only the latter exists on disk.
    let shot = events
        .iter()
        .filter(|e| e["type"] == "artifact" && e["kind"] == "screenshot")
        .filter_map(|e| e["path"].as_str())
        .map(PathBuf::from)
        .find(|path| path.is_file())
        .expect("screenshot artifact on disk");
    let bytes = std::fs::metadata(&shot).expect("screenshot metadata").len();
    assert!(bytes > 0, "empty screenshot: {}", shot.display());
    println!("SCREENSHOT: {} ({} bytes)", shot.display(), bytes);
}

/// The command channel judges by exit code and keeps the same envelope every
/// other channel emits (run.start → … → run.end, the four columns, one
/// `execution_cases` row). A non-zero exit is a `fail`, never an `error`.
#[test]
fn command_channel_judges_by_exit_code_with_the_shared_envelope() {
    let _guard = env_lock();
    let dir = scratch_dir("command");
    let state = app_state(&dir);
    let db_path = dir.join("data.db");
    crate::db::ensure_project_db(&dir).expect("project db");

    let ok_body = "echo hello-command";
    let ok_path = write_script(&dir, "ok.txt", ok_body);
    let mut row = script_row(&ok_path, "cmd_ok");
    row["language"] = json!("command");
    let result = exec::execute_script(&state, &db_path, "proj", &row, Duration::from_secs(30))
        .expect("command run");
    assert_eq!(result["status"], "pass", "{result}");
    assert_eq!(result["executor"], "command", "{result}");
    assert_eq!(result["counts"]["pass"], 1, "{result}");
    let events: Vec<String> = result["events"]
        .as_array()
        .expect("events")
        .iter()
        .filter_map(|event| event["type"].as_str().map(str::to_string))
        .collect();
    assert_eq!(
        events,
        vec![
            "run.start",
            "case.start",
            "step.start",
            "step.end",
            "case.end",
            "run.end"
        ],
        "{events:?}"
    );
    let execution_id = result["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, _status) = execution_row(&db_path, execution_id);
    assert_eq!((total, passed, failed, skipped), (1, 1, 0, 0));

    let bad_body = if cfg!(windows) { "exit /b 3" } else { "exit 3" };
    let bad_path = write_script(&dir, "bad.txt", bad_body);
    let mut row = script_row(&bad_path, "cmd_bad");
    row["language"] = json!("command");
    let result = exec::execute_script(&state, &db_path, "proj", &row, Duration::from_secs(30))
        .expect("command run");
    assert_eq!(result["status"], "fail", "{result}");
    assert!(
        result["failure"].as_str().unwrap_or("").contains('3'),
        "{result}"
    );
    let execution_id = result["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, _status) = execution_row(&db_path, execution_id);
    assert_eq!((total, passed, failed, skipped), (1, 0, 1, 0));
}

/// The verified-locator library grows from real agent-browser runs: a passing
/// `snapshot` supplies ref→name, a passing `click` turns a ref into a verified
/// (page, intent, action) row, and an explicit `intent` on a `fill` step is
/// honoured even without a snapshot name. A failed step must not write a row.
#[test]
fn agent_browser_success_persists_verified_locators() {
    use crate::knowledge::recipe_locators as locators;
    let _guard = env_lock();
    let dir = scratch_dir("ab-locators");
    // A batch file that echoes a snapshot JSON with two named refs on every
    // call. The snapshot step reads it as names; click/fill "succeed" (exit 0).
    let cli = dir.join("fake-agent-browser.cmd");
    std::fs::write(
        &cli,
        "@echo off\r\necho {\"nodes\":[{\"ref\":\"@e7\",\"name\":\"Login\",\"role\":\"button\"},{\"ref\":\"@e3\",\"name\":\"User name\",\"role\":\"textbox\"}]}\r\n",
    )
    .expect("fake cli");
    let _env = EnvGuard::set("AUTOTEST_AGENT_BROWSER", &cli.to_string_lossy());
    let script = agent_script(
        &dir,
        json!([
            {"action":"snapshot"},
            {"action":"click","ref":"@e7"},
            {"action":"fill","ref":"@e3","value":"someone","intent":"user field"}
        ]),
    );
    let response = run_agent(&script, &dir, "abloc");
    assert_eq!(response["status"], json!("pass"), "{response}");

    let conn = rusqlite::Connection::open(dir.join("data.db")).expect("open project db");
    locators::ensure(&conn).expect("locator table");
    let all = locators::list_verified(&conn, "p1", None).expect("list");
    assert_eq!(
        all.len(),
        2,
        "one click (snapshot name) + one fill (explicit intent): {all:?}"
    );
    let click = all
        .iter()
        .find(|row| row.action == "click")
        .expect("click row");
    assert_eq!(
        click.intent, "Login",
        "snapshot accessible name becomes the intent"
    );
    assert_eq!(click.ref_value, "@e7");
    assert_eq!(click.hits, 1);
    let fill = all
        .iter()
        .find(|row| row.action == "fill")
        .expect("fill row");
    assert_eq!(fill.intent, "user field", "explicit step intent wins");
}

#[test]
fn agent_browser_failed_step_does_not_persist_a_locator() {
    use crate::knowledge::recipe_locators as locators;
    let _guard = env_lock();
    let dir = scratch_dir("ab-locator-fail");
    // CLI exits non-zero: the click fails, nothing may be recorded as verified.
    let cli = dir.join("fake-agent-browser.cmd");
    std::fs::write(&cli, "@echo off\r\necho boom\r\nexit /b 4\r\n").expect("fake cli");
    let _env = EnvGuard::set("AUTOTEST_AGENT_BROWSER", &cli.to_string_lossy());
    let script = agent_script(
        &dir,
        json!([
            {"action":"snapshot"},
            {"action":"click","ref":"@e7","intent":"Login"}
        ]),
    );
    let response = run_agent(&script, &dir, "ablocfail");
    assert_eq!(response["status"], json!("fail"), "{response}");
    let conn = rusqlite::Connection::open(dir.join("data.db")).expect("open project db");
    locators::ensure(&conn).expect("locator table");
    let all = locators::list_verified(&conn, "p1", None).expect("list");
    assert!(
        all.is_empty(),
        "a failed step never writes a verified locator: {all:?}"
    );
}

/// ADR 0413 step D5: a `--stdio-exec` run writes nothing. Same command channel,
/// same verdict, but the run body is bookkeeping-free on this side — no
/// `executions` row, no event rows, no lease gate — because the host owns the
/// writes and passes the execution id in.
#[test]
fn a_stdio_exec_run_writes_no_table_and_keeps_the_verdict() {
    let _guard = env_lock();
    let dir = scratch_dir("stdio-exec");
    let state = app_state(&dir);
    let db_path = dir.join("data.db");
    crate::db::ensure_project_db(&dir).expect("project db");

    let path = write_script(&dir, "hello.txt", "echo stdio-hello");
    let mut row = script_row(&path, "stdio_cmd");
    row["language"] = json!("command");

    let conn = rusqlite::Connection::open(&db_path).expect("open");
    let before: i64 = conn
        .query_row("SELECT COUNT(*) FROM executions", [], |r| r.get(0))
        .expect("count");
    drop(conn);

    exec::set_stdio_exec(77);
    let (outcome, protocol) = exec::capture_protocol_lines(|| {
        exec::execute_script(&state, &db_path, "proj", &row, Duration::from_secs(30))
    });
    exec::clear_stdio_exec();

    let lines: Vec<serde_json::Value> = protocol
        .iter()
        .map(|line| serde_json::from_str(line).expect("each protocol line is JSON"))
        .collect();
    assert_eq!(lines.len(), 8, "header + six events + done: {protocol:?}");
    assert_eq!(lines[0]["type"], json!("exec.header"), "{protocol:?}");
    assert_eq!(lines[0]["executionId"], json!(77));
    assert_eq!(lines[0]["executor"], json!("command"));
    assert_eq!(lines[0]["channel"], json!("cli"));
    for (index, event) in lines[1..7].iter().enumerate() {
        assert_eq!(event["type"], json!("exec.event"), "{protocol:?}");
        assert_eq!(event["event"]["seq"], json!(index), "{protocol:?}");
    }
    assert_eq!(lines[7]["type"], json!("exec.done"), "{protocol:?}");
    assert_eq!(lines[7]["status"], json!("pass"));
    assert_eq!(lines[7]["statusLabel"], json!("已完成"));
    assert_eq!(lines[7]["caseResult"], json!("通过"));
    assert_eq!(lines[7]["counts"]["pass"], json!(1));
    assert_eq!(lines[7]["writeCaseRow"], json!(true));

    let result = outcome.expect("stdio run");
    assert_eq!(result["execution_id"], json!(77), "{result}");
    assert_eq!(result["status"], json!("pass"), "{result}");
    assert_eq!(result["counts"]["pass"], json!(1), "{result}");
    assert_eq!(
        result["events"].as_array().map(Vec::len),
        Some(6),
        "the same six-step stream is still produced: {result}"
    );
    assert!(
        !state.is_project_running("proj"),
        "a stdio child parks no cancel flag on the state"
    );

    let conn = rusqlite::Connection::open(&db_path).expect("open");
    let after: i64 = conn
        .query_row("SELECT COUNT(*) FROM executions", [], |r| r.get(0))
        .expect("count");
    let event_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM execution_events", [], |r| r.get(0))
        .expect("count events");
    let case_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM execution_cases", [], |r| r.get(0))
        .expect("count cases");
    assert_eq!(after, before, "no executions row written");
    assert_eq!(event_rows, 0, "no event rows written");
    assert_eq!(case_rows, 0, "no execution_cases row written");
}
