use super::*;

/// ① A batch that measured 2 passes and 1 skip records `passed = 2`, `skipped = 1`.
///
/// The merged write (`passed = pass + skip`) made the list page disagree with the
/// summary printed right next to it: "总数 3 | 通过 3" for a run whose third case
/// never asserted anything.
#[test]
fn a_skipped_case_is_not_a_pass_in_the_execution_row() {
    let _guard = env_lock();
    let counts = exec::Counts {
        pass: 2,
        fail: 0,
        skip: 1,
    };
    let columns = exec::ExecutionColumns::of(&counts);
    assert_eq!(columns.total, 3, "total is pass + fail + skip");
    assert_eq!(columns.passed, 2, "a skip is not a pass");
    assert_eq!(columns.skipped, 1, "the skip is visible in its own column");
    assert_eq!(columns.failed, 0);

    // The same numbers, written to a real row and read back the way the list page
    // reads it.
    let dir = scratch_dir("row-skip");
    let db_path = dir.join("data.db");
    let conn = crate::db::open(&db_path).expect("db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("schema");
    // The same migration `execute_script` runs: the columns the executor added to
    // `executions` after the table shipped.
    for (_name, ddl) in crate::schema::EXECUTION_EXTRA_COLUMNS {
        conn.execute(ddl, []).expect("extra column");
    }
    conn.execute(
        "INSERT INTO executions (name, status, total) VALUES ('batch', '执行中', 0)",
        [],
    )
    .expect("insert");
    let execution_id = conn.last_insert_rowid();
    exec::write_execution_columns(&conn, execution_id as u32, "已完成", columns)
        .expect("write columns");
    drop(conn);

    let (total, passed, failed, skipped, _status) = execution_row(&db_path, execution_id);
    assert_eq!((total, passed, failed, skipped), (3, 2, 0, 1));

    // …and end to end through pytest, when this host has one: a module with two
    // passing cases and one skipped case must land on the same three numbers.
    let Some(python) = any_python() else {
        eprintln!("skipped the pytest half: no interpreter on this host");
        return;
    };
    if !exec::doctor(&python).runnable {
        eprintln!(
            "skipped the pytest half: no pytest for {}",
            python.display()
        );
        return;
    }
    let batch_dir = scratch_dir("row-skip-run");
    let script = write_script(
        &batch_dir,
        "case_mixed.py",
        "import pytest\n\n\
         def test_alpha():\n    assert 1 == 1\n\n\
         def test_beta():\n    assert 2 == 2\n\n\
         @pytest.mark.skip(reason='skeleton: no assertion yet')\n\
         def test_gamma():\n    assert False\n",
    );
    let state = app_state(&batch_dir);
    let run_db = batch_dir.join("data.db");
    let response = exec::execute_script(
        &state,
        &run_db,
        "p1",
        &script_row(&script, "mixed"),
        Duration::from_secs(120),
    )
    .expect("execute");
    assert_eq!(response["counts"]["pass"], json!(2), "{response}");
    assert_eq!(response["counts"]["skip"], json!(1), "{response}");
    let execution_id = response["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, _status) = execution_row(&run_db, execution_id);
    assert_eq!(
        (total, passed, failed, skipped),
        (3, 2, 0, 1),
        "the list row must agree with the summary: {response}"
    );
}

/// ② A `.deps` tree built for another CPython is refused before anything runs, and
/// the reason names both sides of the mismatch.
#[test]
fn a_deps_tree_built_for_another_python_is_unavailable_not_a_failure() {
    let _guard = env_lock();
    let Some(python) = any_python() else {
        eprintln!("skipped: no interpreter on this host to compare against");
        return;
    };
    let interp = exec::doctor(&python);
    let interp_tag = exec::interpreter_tag(&interp.version).expect("a parsable version");
    // Whichever tree this interpreter was *not* built for.
    let deps_tag = if interp_tag == "cp312" {
        "cp311"
    } else {
        "cp312"
    };

    let dir = scratch_dir("deps-mismatch");
    let deps = fake_deps(&dir, deps_tag);
    assert_eq!(
        exec::deps_tag(&deps).as_deref(),
        Some(deps_tag),
        "the ABI tag is read out of the compiled artefact names"
    );

    let tree = exec::DepsTree::for_test(&deps);
    let reason = exec::deps_conflict(&interp.version, &tree)
        .expect("a tree built for another interpreter is a conflict");
    assert!(
        reason.contains(deps_tag) && reason.contains(&interp_tag),
        "the reason names both ABI tags: {reason}"
    );
    assert!(
        reason.contains(&exec::tag_version(deps_tag)) && reason.contains(&interp.version),
        "the reason names both versions, not just the tags: {reason}"
    );

    // Through the executor: `unavailable`, every column zero, no case reported as
    // failing — even though pytest itself would have exited non-zero.
    let _deps = EnvGuard::set("AUTOTEST_PYTEST_DEPS", &deps.to_string_lossy());
    let _python = EnvGuard::set("AUTOTEST_PYTHON", &python.to_string_lossy());
    let script_dir = scratch_dir("deps-mismatch-run");
    let script = write_script(
        &script_dir,
        "case_probe.py",
        "def test_probe():\n    assert 1 == 1\n",
    );
    let state = app_state(&script_dir);
    let db_path = script_dir.join("data.db");
    let response = exec::execute_script(
        &state,
        &db_path,
        "p1",
        &script_row(&script, "probe"),
        Duration::from_secs(60),
    )
    .expect("execute");

    assert_eq!(response["status"], json!("unavailable"), "{response}");
    assert_eq!(response["runnable"], json!(false), "{response}");
    assert_eq!(response["counts"]["fail"], json!(0), "{response}");
    assert_eq!(response["counts"]["pass"], json!(0), "{response}");
    assert_eq!(response["failure"], json!(reason.as_str()), "{response}");
    let execution_id = response["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, status) = execution_row(&db_path, execution_id);
    assert_eq!((total, passed, failed, skipped), (0, 0, 0, 0));
    assert_eq!(status, "无法执行");
}

/// ③ A tree built for the interpreter in use is not a downgrade: pytest runs with
/// its plugins loaded, and the run is a verdict, not an `unavailable`.
#[test]
fn a_matching_deps_tree_keeps_the_plugins_and_the_run() {
    let _guard = env_lock();
    let version = "3.11.9";
    assert_eq!(exec::interpreter_tag(version).as_deref(), Some("cp311"));
    assert_eq!(exec::tag_version("cp312"), "3.12");
    assert_eq!(exec::tag_version("cp39"), "3.9");

    let dir = scratch_dir("deps-match");
    let deps = fake_deps(&dir, "cp311");
    let tree = exec::DepsTree::for_test(&deps);
    assert_eq!(
        exec::deps_conflict(version, &tree),
        None,
        "a matching tree must not be reported as a conflict"
    );
    // The marker file packaging writes is honoured too, and says the same thing.
    std::fs::write(deps.join(".python-tag"), "3.11\n").expect("marker");
    assert_eq!(exec::deps_tag(&deps).as_deref(), Some("cp311"));

    // End to end: the same deps directory, an interpreter that has pytest → the
    // script runs, and the doctor keeps plugin autoloading on.
    let Some(python) = any_python() else {
        eprintln!("skipped the pytest half: no interpreter on this host");
        return;
    };
    let doctor = exec::doctor(&python);
    if !doctor.runnable {
        eprintln!(
            "skipped the pytest half: no pytest for {}",
            python.display()
        );
        return;
    }
    let matching = exec::DepsTree::for_test(&fake_deps(
        &scratch_dir("deps-match-run"),
        &exec::interpreter_tag(&doctor.version).expect("tag"),
    ));
    assert_eq!(
        exec::deps_conflict(&doctor.version, &matching),
        None,
        "the tree describes the interpreter that will load it"
    );

    let script_dir = scratch_dir("deps-match-exec");
    let deps_for_run = matching.dir.clone();
    let _deps = EnvGuard::set("AUTOTEST_PYTEST_DEPS", &deps_for_run.to_string_lossy());
    let _python = EnvGuard::set("AUTOTEST_PYTHON", &python.to_string_lossy());
    let script = write_script(
        &script_dir,
        "case_probe.py",
        "def test_probe():\n    assert 1 == 1\n",
    );
    let state = app_state(&script_dir);
    let db_path = script_dir.join("data.db");
    let response = exec::execute_script(
        &state,
        &db_path,
        "p1",
        &script_row(&script, "probe"),
        Duration::from_secs(120),
    )
    .expect("execute");

    assert_eq!(response["status"], json!("pass"), "{response}");
    assert_eq!(
        response["plugin_autoload"],
        json!(true),
        "a version-matched host keeps plugin autoloading: {response}"
    );
    assert_eq!(response["counts"]["pass"], json!(1), "{response}");
}

/// ④ No interpreter at all stays `unavailable`, and the row it leaves behind has
/// nothing in any of the three columns (regression: this predates the deps gate).
#[test]
fn no_interpreter_is_unavailable_and_leaves_the_columns_empty() {
    let _guard = env_lock();
    let missing = PathBuf::from("this-interpreter-does-not-exist-4b71");
    let dir = scratch_dir("no-interpreter");
    let script = write_script(
        &dir,
        "case_probe.py",
        "def test_probe():\n    assert 1 == 1\n",
    );
    let _python = EnvGuard::set("AUTOTEST_PYTHON", &missing.to_string_lossy());
    let state = app_state(&dir);
    let db_path = dir.join("data.db");
    let response = exec::execute_script(
        &state,
        &db_path,
        "p1",
        &script_row(&script, "probe"),
        Duration::from_secs(30),
    )
    .expect("execute");

    assert_eq!(response["status"], json!("unavailable"), "{response}");
    assert_eq!(response["runnable"], json!(false), "{response}");
    assert!(
        response["unavailable_reason"]
            .as_str()
            .unwrap_or("")
            .contains("无法执行"),
        "{response}"
    );
    let execution_id = response["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, status) = execution_row(&db_path, execution_id);
    assert_eq!((total, passed, failed, skipped), (0, 0, 0, 0));
    assert_eq!(status, "无法执行");

    // The reason travels: a batch folds it into its own bucket, not into `fail`.
    let mut tally = crate::workflow::execution::Tally::default();
    tally.record("unavailable", &response["counts"]);
    assert_eq!(tally.unavailable, 1);
    assert_eq!(tally.fail, 0);
}

// ---------------------------------------------------------------------------
// agent-browser channel. These exercise `execute_script` with a `.cmd` stub as
// the CLI so no real browser is needed; the real-browser smoke is separate.
// ---------------------------------------------------------------------------

#[test]
fn agent_browser_pass_assertions_produce_ordered_events() {
    let _guard = env_lock();
    let dir = scratch_dir("ab-pass");
    let cli = fake_agent_cli(&dir, "Learn more https://example.com/");
    let _env = EnvGuard::set("AUTOTEST_AGENT_BROWSER", &cli.to_string_lossy());
    let script = agent_script(
        &dir,
        json!([
            {"action":"open","value":"https://example.com"},
            {"action":"snapshot"},
            {"action":"assertText","value":"Learn more"},
            {"action":"click","ref":"@e1"},
            {"action":"assertUrl","value":"https://example.com/"},
            {"action":"screenshot"}
        ]),
    );
    let response = run_agent(&script, &dir, "abpass");
    assert_eq!(response["status"], json!("pass"), "{response}");
    assert_eq!(response["executor"], json!("agent-browser"), "{response}");
    assert_eq!(response["counts"]["pass"], json!(1), "{response}");
    let events = response["events"].as_array().expect("events");
    let types: Vec<&str> = events
        .iter()
        .map(|e| e["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(types.first().copied(), Some("run.start"));
    assert_eq!(types.get(1).copied(), Some("case.start"));
    assert_eq!(types.last().copied(), Some("run.end"));
    assert_eq!(types.iter().filter(|t| **t == "run.start").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "run.end").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "case.end").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "step.start").count(), 6);
    assert_eq!(types.iter().filter(|t| **t == "step.end").count(), 6);
    assert_eq!(types.iter().filter(|t| **t == "artifact").count(), 1);
    let artifact = events
        .iter()
        .find(|e| e["type"] == "artifact")
        .expect("artifact");
    assert_eq!(artifact["kind"], json!("screenshot"));
    assert!(artifact["path"].as_str().unwrap_or("").contains("runtime"));
    for end in events.iter().filter(|e| e["type"] == "step.end") {
        assert_eq!(end["status"], json!("pass"), "{end}");
    }
}

#[test]
fn agent_browser_assertion_failure_is_step_fail_not_error() {
    let _guard = env_lock();
    let dir = scratch_dir("ab-fail");
    let cli = fake_agent_cli(&dir, "nothing matching here");
    let _env = EnvGuard::set("AUTOTEST_AGENT_BROWSER", &cli.to_string_lossy());
    let script = agent_script(
        &dir,
        json!([
            {"action":"snapshot"},
            {"action":"assertText","value":"Learn more"}
        ]),
    );
    let response = run_agent(&script, &dir, "abfail");
    assert_eq!(response["status"], json!("fail"), "{response}");
    assert_eq!(response["counts"]["fail"], json!(1), "{response}");
    assert!(response["failure"]
        .as_str()
        .unwrap_or("")
        .contains("Learn more"));
    let events = response["events"].as_array().expect("events");
    let ends: Vec<&serde_json::Value> = events.iter().filter(|e| e["type"] == "step.end").collect();
    assert_eq!(ends.len(), 2);
    assert_eq!(ends[1]["status"], json!("fail"), "{}", ends[1]);
    assert!(ends[1]["detail"]["expected"]
        .as_str()
        .unwrap_or("")
        .contains("Learn more"));
    assert!(!ends[1]["detail"]["output"]
        .as_str()
        .unwrap_or("")
        .is_empty());
    assert_eq!(events.last().unwrap()["type"], json!("run.end"));
    assert_eq!(events.last().unwrap()["status"], json!("fail"));
}

#[test]
fn agent_browser_missing_cli_is_unavailable_not_fail() {
    let _guard = env_lock();
    let dir = scratch_dir("ab-missing");
    let missing = dir.join("agent-browser-missing.exe");
    let _env = EnvGuard::set("AUTOTEST_AGENT_BROWSER", &missing.to_string_lossy());
    let script = agent_script(&dir, json!([{"action": "snapshot"}]));
    let response = run_agent(&script, &dir, "abmiss");
    assert_eq!(response["status"], json!("unavailable"), "{response}");
    assert_eq!(response["runnable"], json!(false), "{response}");
    assert_eq!(response["counts"]["fail"], json!(0), "{response}");
    let reason = response["unavailable_reason"].as_str().unwrap_or("");
    assert!(reason.contains("AUTOTEST_AGENT_BROWSER"), "{reason}");
    assert!(
        reason.contains(&missing.to_string_lossy().to_string()),
        "{reason}"
    );
    let events = response["events"].as_array().expect("events");
    let types: Vec<&str> = events
        .iter()
        .map(|e| e["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(types.first().copied(), Some("run.start"));
    assert_eq!(types.last().copied(), Some("run.end"));
    assert_eq!(events.last().unwrap()["status"], json!("unavailable"));
    assert_eq!(types.iter().filter(|t| **t == "case.end").count(), 1);
    let execution_id = response["execution_id"].as_i64().expect("execution id");
    let (total, passed, failed, skipped, status) =
        execution_row(&dir.join("data.db"), execution_id);
    assert_eq!((total, passed, failed, skipped), (0, 0, 0, 0));
    assert_eq!(status, "无法执行");
}

// ---------------------------------------------------------------------------
// e2e channel (Node runner): stub-based contract tests.
//
// The runner is a .cmd that prints NDJSON events on stdout. No real e2e
// runtime or browser is involved: these tests prove the channel contract —
// which events cross the boundary, whose ids win, and that an unusable host
// is `unavailable` instead of a verdict.
// ---------------------------------------------------------------------------

#[test]
fn e2e_runner_events_are_translated_with_dispatcher_identity() {
    let _guard = env_lock();
    let dir = scratch_dir("e2e-pass");
    let home = e2e_home(&dir);
    let runner = fake_e2e_runner(
        &dir,
        "{\"type\":\"step.start\",\"runId\":\"forged\",\"caseId\":\"forged\",\"stepId\":\"s1\",\"index\":0,\"kind\":\"act\",\"label\":\"goto\"}\n\
         {\"type\":\"step.end\",\"runId\":\"forged\",\"caseId\":\"forged\",\"stepId\":\"s1\",\"index\":0,\"status\":\"pass\",\"durationMs\":12.0,\"replayHit\":false}\n\
         {\"type\":\"artifact\",\"runId\":\"forged\",\"caseId\":\"forged\",\"kind\":\"screenshot\",\"path\":\"C:/shot.png\"}\n\
         {\"type\":\"run.start\",\"runId\":\"forged\",\"caseId\":\"forged\"}",
        0,
    );
    let _node = EnvGuard::set("AUTOTEST_E2E_NODE", "node");
    let _runner = EnvGuard::set("AUTOTEST_E2E_RUNNER", &runner.to_string_lossy());
    let _home = EnvGuard::set("AUTOTEST_E2E_HOME", &home.to_string_lossy());
    let script = e2e_script(&dir);
    let response = run_e2e(&script, &dir, "e2epass");
    assert_eq!(response["status"], json!("pass"), "{response}");
    assert_eq!(response["executor"], json!("e2e-node"), "{response}");
    let events = response["events"].as_array().expect("events");
    let types: Vec<&str> = events
        .iter()
        .map(|e| e["type"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(types.first().copied(), Some("run.start"));
    assert_eq!(types.get(1).copied(), Some("case.start"));
    assert_eq!(types.last().copied(), Some("run.end"));
    assert_eq!(types.iter().filter(|t| **t == "run.start").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "run.end").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "case.end").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "step.start").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "step.end").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "artifact").count(), 1);
    let run_id = response["run_id"].as_str().unwrap_or("");
    let case_id = format!("case_{}", "e2epass");
    for event in events.iter().filter(|e| {
        matches!(
            e["type"].as_str().unwrap_or(""),
            "step.start" | "step.end" | "artifact"
        )
    }) {
        assert_eq!(event["runId"].as_str().unwrap_or(""), run_id, "{event}");
        assert_eq!(event["caseId"].as_str().unwrap_or(""), case_id, "{event}");
    }
}

#[test]
fn e2e_nonzero_exit_is_fail_not_error() {
    let _guard = env_lock();
    let dir = scratch_dir("e2e-fail");
    let home = e2e_home(&dir);
    let runner = fake_e2e_runner(
        &dir,
        "{\"type\":\"step.end\",\"stepId\":\"s1\",\"index\":0,\"status\":\"fail\",\"durationMs\":5.0,\"replayHit\":false,\"detail\":{\"error\":\"expect failed\"}}",
        1,
    );
    let _node = EnvGuard::set("AUTOTEST_E2E_NODE", "node");
    let _runner = EnvGuard::set("AUTOTEST_E2E_RUNNER", &runner.to_string_lossy());
    let _home = EnvGuard::set("AUTOTEST_E2E_HOME", &home.to_string_lossy());
    let script = e2e_script(&dir);
    let response = run_e2e(&script, &dir, "e2efail");
    assert_eq!(response["status"], json!("fail"), "{response}");
    assert_eq!(response["counts"]["fail"], json!(1), "{response}");
    assert_eq!(response["returncode"], json!(1), "{response}");
    let events = response["events"].as_array().expect("events");
    let ends: Vec<&serde_json::Value> = events.iter().filter(|e| e["type"] == "step.end").collect();
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["status"], json!("fail"));
    assert_eq!(events.last().unwrap()["type"], json!("run.end"));
}
