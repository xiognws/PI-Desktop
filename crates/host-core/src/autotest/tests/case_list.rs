use super::*;

#[test]
fn the_case_list_matches_the_engine_shape_and_counts_assertion_state() {
    let dir = store_dir("autotest-cases-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_cases");

    // Two scripts on disk: one asserts, one is a generated skeleton.
    std::fs::create_dir_all(project.join("scripts")).unwrap();
    let asserted_path = project.join("scripts").join("asserts.py");
    let skeleton_path = project.join("scripts").join("skeleton.py");
    std::fs::write(&asserted_path, "def test_a():\n    assert 2 == 2\n").unwrap();
    std::fs::write(
        &skeleton_path,
        "def test_b():\n    pytest.skip('骨架未实现')\n",
    )
    .unwrap();

    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    // `evidence` is a platform-table column; a project row only carries one if
    // something added it, so the test adds it to exercise the decode path.
    conn.execute("ALTER TABLE test_cases ADD COLUMN evidence TEXT", [])
        .unwrap();
    conn.execute(
        r#"INSERT INTO test_cases (id, module_id, title, case_type, tags, created_at)
         VALUES ('case_a', 'm1', '有断言', '正向', '["a","b"]', '2026-01-03 00:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO test_cases (id, module_id, title, case_type, tags, created_at, evidence)
         VALUES ('case_b', 'm1', '骨架', '异常', '[]', '2026-01-02 00:00:00', '{"exception_class":"Timeout"}')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO test_cases (id, module_id, title, case_type, tags, created_at)
         VALUES ('case_c', 'm2', '无用例', '正向', '[]', '2026-01-01 00:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, filepath) VALUES ('s1', 'case_a', 'asserts.py', ?1)",
        [asserted_path.to_string_lossy().as_ref()],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, filepath) VALUES ('s2', 'case_b', 'skeleton.py', ?1)",
        [skeleton_path.to_string_lossy().as_ref()],
    )
    .unwrap();
    drop(conn);

    let listed = cases::list(data_dir, "proj_cases").unwrap();
    assert_eq!(listed["total"], 3);
    let rows = listed["cases"].as_array().unwrap();
    // Newest first, like `ORDER BY created_at DESC`.
    assert_eq!(rows[0]["id"], "case_a");
    assert_eq!(rows[2]["id"], "case_c");
    // Aliases the UI reads.
    assert_eq!(rows[0]["name"], "有断言");
    assert_eq!(rows[0]["module"], "m1");
    assert_eq!(rows[0]["type"], "正向");
    assert_eq!(rows[0]["tags"], serde_json::json!(["a", "b"]));
    // Assertion state per case.
    assert_eq!(rows[0]["script_state"], "asserted");
    assert_eq!(rows[1]["script_state"], "skeleton");
    assert_eq!(rows[2]["script_state"], "none");
    assert_eq!(listed["asserted_total"], 1);
    assert_eq!(listed["skeleton_total"], 1);
    assert_eq!(listed["no_script_total"], 1);
    // Exception class decoded out of the evidence JSON.
    assert_eq!(rows[1]["exception_class"], "Timeout");
    assert_eq!(listed["by_exception_class"]["Timeout"], 1);
    assert_eq!(listed["exception_cases"], 1);
    assert_eq!(listed["exception_total"], 1);
}

#[test]
fn the_script_list_classifies_assertions_and_marks_orphans() {
    let dir = store_dir("autotest-scripts-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_scripts");
    std::fs::create_dir_all(project.join("scripts")).unwrap();
    let asserted_path = project.join("scripts").join("real.py");
    std::fs::write(&asserted_path, "def test_x():\n    assert 1 == 2\n").unwrap();

    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, title) VALUES ('case_live', '活着')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, filepath) VALUES ('s_live', 'case_live', 'real.py', ?1)",
        [asserted_path.to_string_lossy().as_ref()],
    )
    .unwrap();
    // A script whose case was deleted stays listed, flagged as missing.
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, filepath) VALUES ('s_orphan', 'case_gone', 'orphan.py', '')",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = scripts::list(data_dir, "proj_scripts").unwrap();
    assert_eq!(listed["total"], 2);
    assert_eq!(listed["orphan_total"], 1);
    assert_eq!(listed["asserted_total"], 1);
    assert_eq!(listed["skeleton_total"], 0);
    assert_eq!(listed["workspace_uri"], "file:///workspace/scripts");
    let rows = listed["scripts"].as_array().unwrap();
    let live = rows.iter().find(|row| row["id"] == "s_live").unwrap();
    assert_eq!(live["case_missing"], false);
    assert_eq!(live["assertion_state"], "asserted");
    assert_eq!(live["assert_count"], 1);
    assert_eq!(live["file_uri"], "file:///workspace/scripts/real.py");
    let orphan = rows.iter().find(|row| row["id"] == "s_orphan").unwrap();
    assert_eq!(orphan["case_missing"], true);
    assert_eq!(orphan["assertion_state"], "missing");
    assert_eq!(orphan["assert_count"], 0);
}

#[test]
fn a_project_without_a_database_answers_empty_lists() {
    let dir = store_dir("autotest-lists-empty");
    let data_dir = dir.path();
    write_project(data_dir, "proj_bare", "Bare");
    let cases = cases::list(data_dir, "proj_bare").unwrap();
    assert_eq!(cases["total"], 0);
    assert!(cases["cases"].as_array().unwrap().is_empty());
    assert_eq!(cases["by_exception_class"], serde_json::json!({}));
    let scripts = scripts::list(data_dir, "proj_bare").unwrap();
    assert_eq!(scripts["total"], 0);
    assert_eq!(scripts["workspace_uri"], "file:///workspace/scripts");
    // And an unknown project is NotFound, not an empty answer.
    assert!(matches!(
        cases::list(data_dir, "proj_nope"),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn the_requirement_list_is_newest_first_and_empty_without_a_database() {
    let dir = store_dir("autotest-requirements-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_reqs");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO requirements (id, filename, filepath, size, status, created_at) \
         VALUES ('req_old', 'old.md', 'specs/old.md', 12, '已上传', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO requirements (id, filename, filepath, size, status, created_at) \
         VALUES ('req_new', 'new.md', 'specs/new.md', 34, '已分析', '2026-01-02 00:00:00')",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = requirements::list(data_dir, "proj_reqs").unwrap();
    let rows = listed["requirements"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "req_new");
    assert_eq!(rows[0]["filename"], "new.md");
    assert_eq!(rows[0]["size"], 34);
    assert_eq!(rows[0]["status"], "已分析");
    assert_eq!(rows[1]["id"], "req_old");

    // A project directory without a database answers an empty list.
    write_project(data_dir, "proj_bare_req", "Bare");
    let empty = requirements::list(data_dir, "proj_bare_req").unwrap();
    assert_eq!(empty["requirements"], serde_json::json!([]));
    assert!(matches!(
        requirements::list(data_dir, "proj_missing_req"),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn the_run_list_is_newest_first_bounded_and_per_project() {
    let dir = store_dir("autotest-runs-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_runs");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    for (id, created, stage) in [
        ("wf_a", "2026-01-01T00:00:00", "created"),
        ("wf_b", "2026-01-02T00:00:00", "execute"),
        ("wf_c", "2026-01-03T00:00:00", "report"),
    ] {
        conn.execute(
            "INSERT INTO workflow_runs (id, project_id, stage, status, created_at, updated_at) \
             VALUES (?1, 'proj_runs', ?2, 'running', ?3, ?3)",
            rusqlite::params![id, stage, created],
        )
        .unwrap();
    }
    // Another project's run must never appear in this project's list.
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, stage, status, created_at) \
         VALUES ('wf_other', 'proj_other', 'created', 'running', '2026-01-04T00:00:00')",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = runs::list(data_dir, "proj_runs", None).unwrap();
    assert_eq!(listed["ok"], true);
    let rows = listed["data"]["runs"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[0]["id"], "wf_c");
    assert_eq!(rows[0]["stage"], "report");
    assert_eq!(rows[0]["status"], "running");
    assert_eq!(rows[2]["id"], "wf_a");

    // `limit` bounds the answer, newest first.
    let bounded = runs::list(data_dir, "proj_runs", Some(2)).unwrap();
    let rows = bounded["data"]["runs"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["id"], "wf_c");
    assert_eq!(rows[1]["id"], "wf_b");

    // A project with no database yet answers an empty list.
    write_project(data_dir, "proj_bare_runs", "Bare");
    let empty = runs::list(data_dir, "proj_bare_runs", None).unwrap();
    assert!(empty["data"]["runs"].as_array().unwrap().is_empty());
    assert!(matches!(
        runs::list(data_dir, "proj_nope_runs", None),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn the_run_status_projects_the_run_like_the_engine_and_refuses_unknown_runs() {
    let dir = store_dir("autotest-run-status");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_status");
    let executed = serde_json::json!({
        "stats": { "total": 3, "pass": 2, "fail": 1, "skip": 0, "scripts": 2 },
        "results": [
            { "script_name": "a.py", "status": "pass" },
            { "script_name": "b.py", "status": "fail", "failure": "boom" }
        ]
    });
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, stage, status, created_at, updated_at) \
         VALUES ('wf_s', 'proj_status', 'executed', 'running', '2026-01-01T00:00:00', '2026-01-01T00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_steps (run_id, seq, tool, stage, status, summary) \
         VALUES ('wf_s', 1, 'autotest_run', 'executed', 'ok', '开始')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_steps (run_id, seq, tool, stage, status, summary, payload_json) \
         VALUES ('wf_s', 2, 'autotest_run_result', 'executed', 'ok', '3/3', ?1)",
        [executed.to_string()],
    )
    .unwrap();
    // One waiting decision and one already answered: only the waiting one is pending.
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at) \
         VALUES ('d_wait', 'wf_s', '继续?', '[\"yes\",\"no\"]', 'waiting', '2026-01-01T00:00:01')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, prompt, status, created_at) \
         VALUES ('d_done', 'wf_s', '已完成?', 'answered', '2026-01-01T00:00:02')",
        [],
    )
    .unwrap();
    // Two bugs, one of them seen in this run.
    conn.execute(
        "INSERT INTO bugs (id, run_id, title) VALUES ('bug_1', 'wf_s', '超时')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bugs (id, run_id, title) VALUES ('bug_2', 'wf_other', '别的')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bug_occurrences (bug_id, run_id) VALUES ('bug_1', 'wf_s')",
        [],
    )
    .unwrap();
    drop(conn);

    let view = run_status::status(data_dir, "proj_status", "wf_s").unwrap();
    assert_eq!(view["ok"], true);
    assert_eq!(
        view["summary"],
        "阶段 executed / 状态 running / 步骤 2 条 / 通过 2/3"
    );
    assert_eq!(view["refs"][0]["kind"], "run");
    assert_eq!(view["refs"][0]["id"], "wf_s");
    let data = &view["data"];
    assert_eq!(data["run_id"], "wf_s");
    assert_eq!(data["steps"].as_array().unwrap().len(), 2);
    assert_eq!(data["steps"][1]["tool"], "autotest_run_result");
    let pending = data["pending"].as_array().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["decision_id"], "d_wait");
    assert_eq!(pending[0]["options"], serde_json::json!(["yes", "no"]));
    assert_eq!(data["execution"]["asserted_cases"], 3);
    assert_eq!(data["execution"]["skeleton_cases"], 0);
    let failures = data["failures"].as_array().unwrap();
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0]["script_name"], "b.py");
    assert_eq!(failures[0]["failure"], "boom");
    assert_eq!(data["bugs"], 1);

    // An unknown run in a real project is NotFound with the engine's message.
    assert!(matches!(
        run_status::status(data_dir, "proj_status", "wf_nope"),
        Err(read::ReadError::NotFound(message)) if message == "运行不存在: wf_nope"
    ));
    // A project with no database yet cannot have the run either.
    write_project(data_dir, "proj_bare_status", "Bare");
    assert!(matches!(
        run_status::status(data_dir, "proj_bare_status", "wf_s"),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn the_case_list_carries_each_cases_last_run_and_verdict_kind() {
    let dir = store_dir("autotest-cases-last-run");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_last_run");

    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, module_id, title, case_type, tags, created_at) \
         VALUES ('case_a', 'm1', '红色的', '正向', '[]', '2026-01-03 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO test_cases (id, module_id, title, case_type, tags, created_at) \
         VALUES ('case_b', 'm1', '从未跑过', '正向', '[]', '2026-01-02 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at) \
         VALUES ('old run', 1, 0, 1, 0, '失败', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    let old_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at) \
         VALUES ('new run', 1, 0, 1, 0, '失败', '2026-01-02 00:00:00')",
        [],
    )
    .unwrap();
    let new_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', '通过')",
        [old_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', '失败')",
        [new_id],
    )
    .unwrap();
    drop(conn);

    let listed = cases::list(data_dir, "proj_last_run").unwrap();
    let rows = listed["cases"].as_array().unwrap();
    let red = rows.iter().find(|row| row["id"] == "case_a").unwrap();
    // The newest run decides, not the oldest one.
    assert_eq!(red["last_result"], "失败");
    assert_eq!(red["last_verdict_kind"], "");
    let never = rows.iter().find(|row| row["id"] == "case_b").unwrap();
    // Never ran: both fields are null, not an empty result.
    assert_eq!(never["last_result"], serde_json::Value::Null);
    assert_eq!(never["last_verdict_kind"], serde_json::Value::Null);

    // Triaging the newest execution shows up on the same row.
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    autotest_db::verdicts::save(&conn, new_id, "case_a", "environment", "台架掉线").unwrap();
    drop(conn);
    let again = cases::list(data_dir, "proj_last_run").unwrap();
    let red = again["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["id"] == "case_a")
        .unwrap();
    assert_eq!(red["last_result"], "失败");
    assert_eq!(red["last_verdict_kind"], "environment");
}
