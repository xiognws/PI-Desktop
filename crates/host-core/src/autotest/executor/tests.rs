use super::*;

fn project_db() -> (tempfile::TempDir, PathBuf, rusqlite::Connection) {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().to_path_buf();
    let db_path = root.join("data.db");
    let conn = autotest_db::open(&db_path).expect("open");
    autotest_db::ensure_project(&conn).expect("schema");
    (dir, db_path, conn)
}

/// The six lines a command run prints, verbatim, as a child would.
fn command_transcript(execution_id: i64) -> Vec<String> {
    vec![
        json!({"type":"exec.header","executionId":execution_id,"projectId":"p","scriptName":"cmd_ok","executor":"command","channel":"cli"}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"run.start","runId":"run_1","caseIds":["case_1"],"channel":"cli","seq":0}}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"case.start","runId":"run_1","caseId":"case_1","seq":1}}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"step.start","runId":"run_1","caseId":"case_1","seq":2}}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"step.end","runId":"run_1","caseId":"case_1","status":"pass","detail":{"stdout":"hello\n","stderr":"","returncode":0},"seq":3}}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"case.end","runId":"run_1","caseId":"case_1","status":"pass","seq":4}}).to_string(),
        json!({"type":"exec.event","executionId":execution_id,"event":{"schemaVersion":1,"type":"run.end","runId":"run_1","status":"pass","counts":{"pass":1,"fail":0,"skip":0},"seq":5}}).to_string(),
        json!({"type":"exec.done","executionId":execution_id,"scriptId":"script_1","caseId":"case_1","status":"pass","statusLabel":"已完成","caseResult":"通过","counts":{"pass":1,"fail":0,"skip":0},"failure":null,"durationMs":12.5,"writeCaseRow":true,"runListeners":true}).to_string(),
    ]
}

#[test]
fn the_protocol_lines_become_the_rows_the_detail_page_replays() {
    let (_dir, _db_path, conn) = project_db();
    conn.execute(
        "INSERT INTO test_cases (id, title, status) VALUES ('case_1', '开机', '未执行')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO executions (id, name, status, total, executor, channel) VALUES (9, 'cmd_ok', '执行中', 1, '', '')",
        [],
    )
    .unwrap();
    let mut state = RunState {
        script_name: String::new(),
        case_id: "case_1".to_string(),
        executor: String::new(),
        channel: String::new(),
        last_event: Value::Null,
        done: None,
        error: None,
    };
    let lines = command_transcript(9).join("\n");
    let sink = StdioSink {
        conn: &conn,
        execution_id: 9,
    };
    let mut sink = sink;
    sink.read(
        Some(Box::new(std::io::Cursor::new(lines.into_bytes()))),
        None,
        "script_1",
        &mut state,
    )
    .expect("drain");

    // The header filled the row's identity columns.
    let (name, executor, channel): (String, String, String) = conn
        .query_row(
            "SELECT name, executor, channel FROM executions WHERE id = 9",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(
        (name.as_str(), executor.as_str(), channel.as_str()),
        ("cmd_ok", "command", "cli")
    );

    // Six events, sequenced as the child numbered them.
    let events: Vec<(i64, String)> = conn
        .prepare("SELECT seq, type FROM execution_events WHERE execution_id = 9 ORDER BY seq")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        events,
        vec![
            (0, "run.start".to_string()),
            (1, "case.start".to_string()),
            (2, "step.start".to_string()),
            (3, "step.end".to_string()),
            (4, "case.end".to_string()),
            (5, "run.end".to_string()),
        ]
    );

    // `done` is what finishes the row.
    let done = state.done.clone().expect("done line");
    let ending = Ending {
        execution_id: 9,
        script_id: "script_1".to_string(),
        case_id: "case_1".to_string(),
        status_label: done["statusLabel"].as_str().unwrap().to_string(),
        case_result: done["caseResult"].as_str().unwrap().to_string(),
        status: done["status"].as_str().unwrap().to_string(),
        counts: (1, 0, 0),
        failure: None,
        write_case_row: true,
    };
    finish(&conn, &ending).expect("finish");

    let (status, total, passed, failed, skipped): (String, i64, i64, i64, i64) = conn
        .query_row(
            "SELECT status, total, passed, failed, skipped FROM executions WHERE id = 9",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        (status.as_str(), total, passed, failed, skipped),
        ("已完成", 1, 1, 0, 0)
    );

    let (result, case_status): (String, String) = conn
        .query_row(
            "SELECT ec.result, tc.status FROM execution_cases ec JOIN test_cases tc ON tc.id = ec.case_id \
             WHERE ec.execution_id = 9",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((result.as_str(), case_status.as_str()), ("通过", "通过"));

    // The summary the script editor reads comes from the same rows.
    let summary = summary(&conn, 9, "script_1", "case_1", &state, &ending);
    assert_eq!(summary["status"], json!("pass"));
    assert_eq!(summary["returncode"], json!(0));
    assert_eq!(summary["stdout"], json!("hello\n"));
    assert_eq!(summary["run_id"], json!("run_1"));
    assert_eq!(summary["duration_ms"], json!(12.5));
}

#[test]
fn a_child_that_dies_without_a_done_line_ends_as_unavailable() {
    let (_dir, _db_path, conn) = project_db();
    conn.execute(
        "INSERT INTO executions (id, name, status, total) VALUES (4, 'cmd', '执行中', 1)",
        [],
    )
    .unwrap();
    let mut state = RunState {
        script_name: "cmd".to_string(),
        case_id: "case_1".to_string(),
        executor: "command".to_string(),
        channel: "cli".to_string(),
        last_event: Value::Null,
        done: None,
        error: Some("boom".to_string()),
    };
    let sink = StdioSink {
        conn: &conn,
        execution_id: 4,
    };
    let mut sink = sink;
    sink.read(
        Some(Box::new(std::io::Cursor::new(Vec::new()))),
        None,
        "script_1",
        &mut state,
    )
    .unwrap();
    assert!(state.done.is_none());
    assert_eq!(state.error.as_deref(), Some("boom"));

    // No done line and no cancel flag: the host ends it as unavailable.
    let ending = Ending {
        execution_id: 4,
        script_id: "script_1".to_string(),
        case_id: "case_1".to_string(),
        status_label: "无法执行".to_string(),
        case_result: "未执行".to_string(),
        status: "unavailable".to_string(),
        counts: (0, 0, 0),
        failure: state.error.clone(),
        write_case_row: true,
    };
    finish(&conn, &ending).unwrap();
    let (status, total, passed): (String, i64, i64) = conn
        .query_row(
            "SELECT status, total, passed FROM executions WHERE id = 4",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!((status.as_str(), total, passed), ("无法执行", 0, 0));
}

#[test]
fn cancelling_an_unknown_run_is_the_engines_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let error = cancel(dir.path(), "proj_missing", 1).unwrap_err();
    assert!(matches!(error, ReadError::NotFound(_)));
    std::fs::create_dir_all(paths::projects_dir(dir.path()).join("proj_a")).unwrap();
    let error = cancel(dir.path(), "proj_a", 404).unwrap_err();
    assert!(matches!(error, ReadError::Conflict(ref text) if text == "该执行已结束或未在运行"));
}

/// Real child, real rows. Runs only when an engine binary is pointed at by
/// `PI_AUTOTEST_ENGINE` (the desktop build has it; a plain `cargo test`
/// does not build the engine crate), so the plain run stays self-contained.
#[test]
fn a_real_engine_child_runs_a_command_script_and_a_cancel_ends_as_cancelled() {
    let Some(engine) = std::env::var_os("PI_AUTOTEST_ENGINE") else {
        return;
    };
    assert!(
        Path::new(&engine).is_file(),
        "engine binary: {}",
        Path::new(&engine).display()
    );
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path();
    let project_dir = paths::projects_dir(data_dir).join("proj_real");
    std::fs::create_dir_all(project_dir.join("scripts")).unwrap();
    std::fs::write(project_dir.join("project.json"), r#"{"name":"proj_real"}"#).unwrap();
    let db_path = project_dir.join("data.db");
    let conn = autotest_db::open(&db_path).unwrap();
    autotest_db::ensure_project(&conn).unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, title, status) VALUES ('case_real', '命令用例', '未执行')",
        [],
    )
    .unwrap();
    let ok_script = project_dir.join("scripts").join("ok.txt");
    std::fs::write(&ok_script, "echo host-exec-ok").unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, filepath) VALUES ('script_ok', 'case_real', 'ok 脚本', 'command', ?1)",
        [ok_script.to_string_lossy().to_string()],
    )
    .unwrap();

    let answer = run_script(data_dir, "proj_real", "script_ok", 30).expect("run");
    assert_eq!(answer["status"], json!("pass"), "{answer}");
    assert_eq!(answer["counts"]["pass"], json!(1), "{answer}");
    assert!(
        answer["stdout"]
            .as_str()
            .unwrap_or("")
            .contains("host-exec-ok"),
        "{answer}"
    );
    let execution_id = answer["execution_id"].as_i64().expect("id");
    let (status, passed, skipped): (String, i64, i64) = conn
        .query_row(
            "SELECT status, passed, skipped FROM executions WHERE id = ?1",
            [execution_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!((status.as_str(), passed, skipped), ("已完成", 1, 0));
    let event_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM execution_events WHERE execution_id = ?1",
            [execution_id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(event_count >= 6, "events: {event_count}");
    let case_status: String = conn
        .query_row(
            "SELECT status FROM test_cases WHERE id = 'case_real'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(case_status, "通过");

    // A long command cancelled from another thread.
    let slow_script = project_dir.join("scripts").join("slow.txt");
    std::fs::write(&slow_script, "ping -n 20 127.0.0.1 > nul").unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, filepath) VALUES ('script_slow', 'case_real', 'slow 脚本', 'command', ?1)",
        [slow_script.to_string_lossy().to_string()],
    )
    .unwrap();
    // Cancel as soon as the run is registered, not after a fixed sleep: a
    // loaded machine may start this thread late and miss a short command.
    let cancel_dir = data_dir.to_path_buf();
    let canceller = std::thread::spawn(move || {
        let project = paths::projects_dir(&cancel_dir).join("proj_real");
        for _ in 0..200 {
            let db = rusqlite::Connection::open(project.join("data.db")).unwrap();
            let id: i64 = db
                .query_row("SELECT MAX(id) FROM executions", [], |row| row.get(0))
                .unwrap();
            match cancel(&cancel_dir, "proj_real", id) {
                Ok(answer) => return answer,
                Err(ReadError::Conflict(_)) => {
                    std::thread::sleep(std::time::Duration::from_millis(100))
                }
                Err(other) => panic!("cancel: {other}"),
            }
        }
        panic!("the slow run never showed up in the registry");
    });
    let slow = run_script(data_dir, "proj_real", "script_slow", 60).expect("slow run");
    let cancelled_answer = canceller.join().unwrap();
    assert_eq!(cancelled_answer["status"], json!("cancelling"));
    assert_eq!(slow["status"], json!("cancelled"), "{slow}");
    assert_eq!(slow["counts"]["skip"], json!(1), "{slow}");
    let slow_id = slow["execution_id"].as_i64().unwrap();
    let (slow_status, slow_skipped): (String, i64) = conn
        .query_row(
            "SELECT status, skipped FROM executions WHERE id = ?1",
            [slow_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((slow_status.as_str(), slow_skipped), ("已取消", 1));
}

/// Real child again: benches, the JUnit artifact and a case rollup. Guarded
/// by `PI_AUTOTEST_ENGINE` like the test above.
#[test]
fn a_real_run_takes_its_bench_writes_the_junit_artifact_and_rolls_a_case_up() {
    let Some(engine) = std::env::var_os("PI_AUTOTEST_ENGINE") else {
        return;
    };
    assert!(Path::new(&engine).is_file());
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path();
    let project_dir = paths::projects_dir(data_dir).join("proj_case");
    std::fs::create_dir_all(project_dir.join("scripts")).unwrap();
    std::fs::write(project_dir.join("project.json"), r#"{"name":"proj_case"}"#).unwrap();
    let db_path = project_dir.join("data.db");
    let conn = autotest_db::open(&db_path).unwrap();
    autotest_db::ensure_project(&conn).unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, title, status) VALUES ('case_c', '命令用例集', '未执行')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO resources (id, name, kind, enabled, created_at) VALUES ('res_bench', 'bench_x', 'bench', 1, '2026-12-15T10:00:00')",
        [],
    )
    .unwrap();
    let ok_path = project_dir.join("scripts").join("ok.txt");
    std::fs::write(&ok_path, "echo lease-ok").unwrap();
    let bad_path = project_dir.join("scripts").join("bad.txt");
    std::fs::write(
        &bad_path,
        if cfg!(windows) { "exit /b 3" } else { "exit 3" },
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, filepath, resources) VALUES ('s_ok', 'case_c', 'ok', 'command', ?1, '[\"bench_x\"]')",
        [ok_path.to_string_lossy().to_string()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, filepath, resources) VALUES ('s_bad', 'case_c', 'bad', 'command', ?1, '[]')",
        [bad_path.to_string_lossy().to_string()],
    )
    .unwrap();

    // A bench held by somebody else is the engine's 409 before any row.
    let held = super::super::leases::acquire(
        &conn,
        &["bench_x".to_string()],
        "nightly_fire",
        600,
        super::super::leases::now_local(),
    )
    .expect("held by another");
    let blocked = run_script(data_dir, "proj_case", "s_ok", 30).unwrap_err();
    assert!(
        matches!(blocked, ReadError::Conflict(ref text) if text.contains("bench_x") && text.contains("nightly_fire")),
        "{blocked}"
    );
    let rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM executions", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 0, "a conflicted run creates no execution row");
    super::super::leases::release(&conn, &held, super::super::leases::now_local());

    // The case runs both scripts: one pass, one fail → the case fails.
    let answer = run_case(data_dir, "proj_case", "case_c", 60, 1).expect("case run");
    assert_eq!(answer["status"], json!("fail"), "{answer}");
    assert_eq!(answer["runs"].as_array().map(Vec::len), Some(2));
    assert_eq!(answer["runs"][0]["status"], json!("pass"));
    assert_eq!(answer["runs"][1]["status"], json!("fail"));
    let first_id = answer["runs"][0]["execution_id"].as_i64().unwrap();

    // With a budget of 2 the failing script runs twice and the ledger says so;
    // the passing script is not retried.
    let retried = run_case(data_dir, "proj_case", "case_c", 60, 2).expect("case run with budget");
    assert_eq!(retried["status"], json!("fail"), "{retried}");
    assert_eq!(
        retried["runs"][0]["attempt"],
        json!(1),
        "a pass is not retried: {retried}"
    );
    assert_eq!(retried["runs"][1]["attempt"], json!(2), "{retried}");
    assert_eq!(retried["runs"][1]["max_attempts"], json!(2), "{retried}");
    let retried_id = retried["runs"][1]["execution_id"].as_i64().unwrap();
    let mut retried_rows = vec![json!({ "id": retried_id })];
    autotest_db::attempts::attach(&conn, &mut retried_rows);
    assert_eq!(
        retried_rows[0]["attempt"],
        json!(2),
        "the ledger keeps the last attempt"
    );
    let mut first_rows = vec![json!({ "id": first_id })];
    autotest_db::attempts::attach(&conn, &mut first_rows);
    assert_eq!(
        first_rows[0]["attempt"],
        json!(1),
        "the earlier run is untouched"
    );

    // The bench is free again after the run.
    let open: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM resource_leases WHERE released_at IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(open, 0);

    // The JUnit artifact sits beside the reports like the engine's listener.
    let artifact = project_dir
        .join("reports")
        .join("executions")
        .join(format!("{first_id}.junit.xml"));
    let xml = std::fs::read_to_string(&artifact).expect("junit artifact");
    assert!(xml.contains("case_c"), "{xml}");
    assert!(xml.contains("tests=\"1\""), "{xml}");
}

/// Real child + fake browser CLI: the locator library is written back by
/// the host from the stream, exactly as the in-process channel used to do.
/// Guarded by `PI_AUTOTEST_ENGINE`; Windows only (the fake CLI is a .cmd).
#[test]
fn a_browser_run_writes_its_verified_locators_back_from_the_stream() {
    if !cfg!(windows) {
        return;
    }
    let Some(engine) = std::env::var_os("PI_AUTOTEST_ENGINE") else {
        return;
    };
    assert!(Path::new(&engine).is_file());
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path();
    let project_dir = paths::projects_dir(data_dir).join("proj_ab");
    std::fs::create_dir_all(project_dir.join("scripts")).unwrap();
    std::fs::write(project_dir.join("project.json"), r#"{"name":"proj_ab"}"#).unwrap();
    let db_path = project_dir.join("data.db");
    let conn = autotest_db::open(&db_path).unwrap();
    autotest_db::ensure_project(&conn).unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, title, status) VALUES ('case_ab', '界面', '未执行')",
        [],
    )
    .unwrap();
    let cli = dir.path().join("fake-agent-browser.cmd");
    std::fs::write(
        &cli,
        "@echo off\r\necho {\"nodes\":[{\"ref\":\"@e7\",\"name\":\"Login\",\"role\":\"button\"},{\"ref\":\"@e3\",\"name\":\"User name\",\"role\":\"textbox\"}]}\r\n",
    )
    .unwrap();
    let spec = json!({
        "target": "https://example.com/login?session=abc",
        "steps": [
            {"action": "snapshot"},
            {"action": "click", "ref": "@e7"},
            {"action": "fill", "ref": "@e3", "value": "someone", "intent": "user field"}
        ]
    });
    let spec_path = project_dir.join("scripts").join("login.json");
    std::fs::write(&spec_path, spec.to_string()).unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, filepath) VALUES ('s_ab', 'case_ab', 'login', 'agent-browser', ?1)",
        [spec_path.to_string_lossy().to_string()],
    )
    .unwrap();
    let previous = std::env::var_os("AUTOTEST_AGENT_BROWSER");
    std::env::set_var("AUTOTEST_AGENT_BROWSER", &cli);
    let outcome = run_script(data_dir, "proj_ab", "s_ab", 60);
    match previous {
        Some(value) => std::env::set_var("AUTOTEST_AGENT_BROWSER", value),
        None => std::env::remove_var("AUTOTEST_AGENT_BROWSER"),
    }
    let answer = outcome.expect("browser run");
    assert_eq!(answer["status"], json!("pass"), "{answer}");
    let rows = autotest_db::locators::list_verified(&conn, "proj_ab", None).expect("list");
    assert_eq!(
        rows.len(),
        2,
        "click (snapshot name) + fill (explicit intent): {rows:?}"
    );
    let click = rows
        .iter()
        .find(|row| row.action == "click")
        .expect("click row");
    assert_eq!(click.intent, "Login");
    assert_eq!(click.ref_value, "@e7");
    // The query string never splits the library: one page key.
    assert_eq!(click.page_key, "https://example.com/login");
    let fill = rows
        .iter()
        .find(|row| row.action == "fill")
        .expect("fill row");
    assert_eq!(fill.intent, "user field");
}
