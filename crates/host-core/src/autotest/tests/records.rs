use super::*;

#[test]
fn the_execution_list_is_newest_first_with_the_schema_columns_and_empty_without_a_database() {
    let dir = store_dir("autotest-executions-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_execs");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at) \
         VALUES ('old run', 2, 2, 0, 0, '已完成', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at, executor, skipped) \
         VALUES ('new run', 3, 1, 1, 0, '已完成', '2026-01-02 00:00:00', 'builtin', 1)",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = executions::list(data_dir, "proj_execs").unwrap();
    let rows = listed["executions"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["name"], "new run");
    assert_eq!(rows[1]["name"], "old run");
    // `SELECT *` carries the widened columns the schema owns.
    assert_eq!(rows[0]["executor"], "builtin");
    assert_eq!(rows[0]["skipped"], 1);
    assert!(rows[0].get("channel").is_some(), "channel column present");
    assert!(rows[0].get("total").is_some());

    // A project directory without a database answers an empty list.
    write_project(data_dir, "proj_bare_execs", "Bare");
    assert_eq!(
        executions::list(data_dir, "proj_bare_execs").unwrap()["executions"],
        serde_json::json!([])
    );
    assert!(matches!(
        executions::list(data_dir, "proj_nope_execs"),
        Err(read::ReadError::NotFound(_))
    ));
}

/// A ticket filed from a single execution (`execution:<id>`) has no workflow
/// run. The engine shows it (see workflow::bugs::tests); the host must not hide
/// it or refuse to move its status just because the run gate has no row.
#[test]
fn a_ticket_filed_from_an_execution_is_visible_and_updatable_in_the_host() {
    let dir = store_dir("autotest-bugs-execution-origin");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_exec_bug");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO bugs (id, run_id, last_run_id, title, status, repro, created_at, last_seen_at) \
         VALUES ('bug_exec', 'execution:42', 'execution:42', '掉线重连 失败', 'open', '42', \
                 '2026-01-01 00:00:00', '2026-01-02 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bug_occurrences (bug_id, run_id, script_name, execution_id, created_at) \
         VALUES ('bug_exec', 'execution:42', 'flaky_case.txt', '42', '2026-01-02 00:00:00')",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = bugs::list(data_dir, "proj_exec_bug", None, None).unwrap();
    let rows = listed["data"]["bugs"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{listed}");
    assert_eq!(rows[0]["id"], "bug_exec");
    assert_eq!(rows[0]["repro"], "42", "the execution number is kept");
    assert_eq!(rows[0]["last_run_id"], "execution:42");

    let moved = bugs::update_status(data_dir, "proj_exec_bug", "bug_exec", "fixed").unwrap();
    assert_eq!(moved["data"]["status"], "fixed", "{moved}");
}

/// The host's case-result read matches the engine route, including both
/// not-found messages, so the compare view works in the desktop shell.
#[test]
fn case_results_of_one_execution_can_be_read_through_the_host() {
    let dir = store_dir("autotest-executions-cases");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_exec_cases");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at) \
         VALUES ('compare run', 2, 1, 1, 0, '失败', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    let execution_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result, error_message, duration_ms) \
         VALUES (?1, 'case_a', '通过', '', 10), (?1, 'case_b', '失败', 'exit 3', 20)",
        [execution_id],
    )
    .unwrap();
    drop(conn);

    let payload = executions::cases(data_dir, "proj_exec_cases", execution_id).unwrap();
    assert_eq!(payload["execution_id"], serde_json::json!(execution_id));
    let rows = payload["cases"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        rows.iter()
            .map(|row| row["case_id"].as_str().unwrap_or(""))
            .collect::<Vec<_>>(),
        vec!["case_a", "case_b"]
    );
    assert_eq!(rows[1]["result"], "失败");

    assert!(matches!(
        executions::cases(data_dir, "proj_exec_cases", 9999),
        Err(read::ReadError::NotFound(_))
    ));
    assert!(matches!(
        executions::cases(data_dir, "proj_nope_cases", 1),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn one_case_is_returned_with_the_ui_aliases_and_an_unknown_id_is_not_found() {
    let dir = store_dir("autotest-case-get");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_caseget");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        r#"INSERT INTO test_cases (id, module_id, title, case_type, tags)
           VALUES ('case_a', 'm1', '冷启动', '边界', '["x"]')"#,
        [],
    )
    .unwrap();
    drop(conn);

    let one = cases::get(data_dir, "proj_caseget", "case_a").unwrap();
    assert_eq!(one["id"], "case_a");
    assert_eq!(one["name"], "冷启动");
    assert_eq!(one["module"], "m1");
    assert_eq!(one["type"], "边界");
    assert_eq!(one["tags"], serde_json::json!(["x"]));

    assert!(matches!(
        cases::get(data_dir, "proj_caseget", "case_nope"),
        Err(read::ReadError::NotFound(message)) if message == "用例不存在"
    ));
    // No database: the engine's "项目数据库不存在" answer.
    write_project(data_dir, "proj_bare_caseget", "Bare");
    assert!(matches!(
        cases::get(data_dir, "proj_bare_caseget", "case_a"),
        Err(read::ReadError::NotFound(message)) if message == "项目数据库不存在"
    ));
}

#[test]
fn case_history_joins_executions_and_counts_totals() {
    let dir = store_dir("autotest-case-history");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_hist");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO executions (id, name, status, started_at, finished_at) \
         VALUES (1, 'nightly', '已完成', '2026-01-01 00:00:00', '2026-01-01 00:05:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO executions (id, name, status, started_at, finished_at) \
         VALUES (2, 'nightly', '已完成', '2026-01-02 00:00:00', '2026-01-02 00:05:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result, duration_ms) \
         VALUES (1, 'case_a', '通过', 120), (2, 'case_a', '失败', 80), (2, 'case_b', '通过', 10)",
        [],
    )
    .unwrap();
    drop(conn);

    let answer = cases::history(data_dir, "proj_hist", "case_a", Some(10)).unwrap();
    assert_eq!(answer["case_id"], "case_a");
    assert_eq!(answer["total"], 2);
    assert_eq!(answer["passed"], 1);
    let rows = answer["history"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    // Newest execution first.
    assert_eq!(rows[0]["execution_id"], 2);
    assert_eq!(rows[0]["result"], "失败");
    assert_eq!(rows[0]["name"], "nightly");
    assert_eq!(rows[1]["execution_id"], 1);
    assert_eq!(rows[1]["duration_ms"], 120);

    // `limit` bounds the list but not the totals.
    let bounded = cases::history(data_dir, "proj_hist", "case_a", Some(1)).unwrap();
    assert_eq!(bounded["history"].as_array().unwrap().len(), 1);
    assert_eq!(bounded["total"], 2);
    // A case with no rows is zeros, not an error.
    let empty = cases::history(data_dir, "proj_hist", "case_unknown", None).unwrap();
    assert_eq!(empty["total"], 0);
    assert_eq!(empty["passed"], 0);
    assert!(empty["history"].as_array().unwrap().is_empty());
    // A project without a database answers zeros too.
    write_project(data_dir, "proj_bare_hist", "Bare");
    let bare = cases::history(data_dir, "proj_bare_hist", "case_a", None).unwrap();
    assert_eq!(bare["total"], 0);

    // The drawer asks "was this red triaged?" per row: the triaged run carries
    // the same verdict object the executions list shows, the other stays null.
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    autotest_db::verdicts::save(&conn, 2, "case_a", "environment", "台架掉线").unwrap();
    drop(conn);
    let triaged = cases::history(data_dir, "proj_hist", "case_a", Some(10)).unwrap();
    let triaged_rows = triaged["history"].as_array().unwrap();
    assert_eq!(triaged_rows[0]["execution_id"], 2);
    assert_eq!(triaged_rows[0]["verdict"]["kind"], "environment");
    assert_eq!(triaged_rows[0]["verdict"]["note"], "台架掉线");
    assert_eq!(triaged_rows[1]["verdict"], serde_json::Value::Null);
}

#[test]
fn the_bug_list_is_project_scoped_sorted_filtered_and_defaulted() {
    let dir = store_dir("autotest-bugs-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_bugs");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id) VALUES ('wf_p', 'proj_bugs')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id) VALUES ('wf_o', 'proj_other')",
        [],
    )
    .unwrap();
    // b1: no last_seen_at, no last_run_id, no signature — defaults apply.
    conn.execute(
        r#"INSERT INTO bugs (id, run_id, title, status, created_at)
           VALUES ('b1', 'wf_p', '超时', 'open', '2026-01-01 00:00:00')"#,
        [],
    )
    .unwrap();
    // b2: newest last_seen_at, fixed.
    conn.execute(
        r#"INSERT INTO bugs (id, run_id, title, status, created_at, last_seen_at, occurrences, signature)
           VALUES ('b2', 'wf_p', '空指针', 'fixed', '2026-01-01 00:00:00', '2026-01-05 00:00:00', 3, 'sig-b')"#,
        [],
    )
    .unwrap();
    // b3: belongs to another project's run only — must never appear here.
    conn.execute(
        r#"INSERT INTO bugs (id, run_id, title, status, created_at, last_seen_at)
           VALUES ('b3', 'wf_o', '别项目', 'open', '2026-01-09 00:00:00', '2026-01-09 00:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bug_occurrences (bug_id, run_id) VALUES ('b1', 'wf_p'), ('b2', 'wf_p'), ('b3', 'wf_o')",
        [],
    )
    .unwrap();
    drop(conn);

    let listed = bugs::list(data_dir, "proj_bugs", None, None).unwrap();
    assert_eq!(listed["ok"], true);
    assert_eq!(listed["summary"], "2 条缺陷单");
    assert_eq!(listed["data"]["total"], 2);
    let rows = listed["data"]["bugs"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    // Newest last_seen_at first; NULL last_seen_at sorts last in DESC.
    assert_eq!(rows[0]["id"], "b2");
    assert_eq!(rows[0]["occurrences"], 3);
    assert_eq!(rows[0]["signature"], "sig-b");
    assert_eq!(rows[1]["id"], "b1");
    // Defaults the engine's row mapper applies.
    assert_eq!(rows[1]["occurrences"], 1);
    // The schema defaults `last_run_id` to `''` and `signature` to `''`; those
    // are values, not NULL, so the engine keeps them and so does the host. Only
    // a NULL column falls back (`last_seen_at` → `created_at`, like the engine).
    assert_eq!(rows[1]["last_run_id"], "");
    assert_eq!(rows[1]["last_seen_at"], "2026-01-01 00:00:00");
    assert_eq!(rows[1]["signature"], "");

    // Status filter narrows the list and names it in the summary.
    let fixed = bugs::list(data_dir, "proj_bugs", Some("fixed"), None).unwrap();
    assert_eq!(fixed["summary"], "1 条缺陷单（fixed）");
    assert_eq!(fixed["data"]["bugs"].as_array().unwrap().len(), 1);
    assert_eq!(fixed["data"]["bugs"][0]["id"], "b2");

    // Limit bounds the rows.
    let one = bugs::list(data_dir, "proj_bugs", None, Some(1)).unwrap();
    assert_eq!(one["data"]["bugs"].as_array().unwrap().len(), 1);

    // A state outside the four is refused, like the engine's 400.
    assert!(matches!(
        bugs::list(data_dir, "proj_bugs", Some("closed"), None),
        Err(read::ReadError::Invalid(message)) if message == "非法缺陷状态: closed"
    ));

    // A project without a database answers an empty envelope.
    write_project(data_dir, "proj_bare_bugs", "Bare");
    let bare = bugs::list(data_dir, "proj_bare_bugs", None, None).unwrap();
    assert_eq!(bare["summary"], "0 条缺陷单");
    assert_eq!(bare["data"]["total"], 0);
}

#[test]
fn the_pending_inbox_is_project_scoped_oldest_first_and_joins_the_run() {
    let dir = store_dir("autotest-pending-list");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_pend");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, module, stage, status) \
         VALUES ('wf_1', 'proj_pend', 'BCM', 'designed', 'waiting_human')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, module, stage, status) \
         VALUES ('wf_2', 'proj_other', 'OTHER', 'created', 'running')",
        [],
    )
    .unwrap();
    // Older waiting decision, newest waiting decision, answered one (not
    // pending), and one from another project's run (not this project's inbox).
    conn.execute(
        r#"INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at)
           VALUES ('d_new', 'wf_1', '继续?', '["yes","no"]', 'waiting', '2026-01-02 00:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at)
           VALUES ('d_old', 'wf_1', '先做哪个模块?', '["BCM","PEPS"]', 'waiting', '2026-01-01 00:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_decisions (id, run_id, prompt, status, created_at)
           VALUES ('d_done', 'wf_1', '已答', 'answered', '2026-01-01 12:00:00')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_decisions (id, run_id, prompt, status, created_at)
           VALUES ('d_other', 'wf_2', '别项目', 'waiting', '2026-01-01 00:00:00')"#,
        [],
    )
    .unwrap();
    // An empty options string parses to an empty list, like the engine's route.
    conn.execute(
        r#"INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at)
           VALUES ('d_empty', 'wf_1', '空选项', '', 'waiting', '2026-01-03 00:00:00')"#,
        [],
    )
    .unwrap();
    drop(conn);

    let inbox = pending::list(data_dir, "proj_pend", None).unwrap();
    assert_eq!(inbox["ok"], true);
    assert_eq!(inbox["summary"], "3 条待审批");
    assert_eq!(inbox["data"]["total"], 3);
    assert_eq!(inbox["refs"], serde_json::json!([]));
    let rows = inbox["data"]["decisions"].as_array().unwrap();
    let ids: Vec<&str> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(ids, vec!["d_old", "d_new", "d_empty"]);
    let first = &rows[0];
    assert_eq!(first["run_id"], "wf_1");
    assert_eq!(first["module"], "BCM");
    assert_eq!(first["stage"], "designed");
    assert_eq!(first["run_status"], "waiting_human");
    assert_eq!(first["options"], serde_json::json!(["BCM", "PEPS"]));
    assert_eq!(rows[2]["options"], serde_json::json!([]));

    // `limit` bounds the inbox, oldest first.
    let one = pending::list(data_dir, "proj_pend", Some(1)).unwrap();
    let rows = one["data"]["decisions"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["id"], "d_old");

    // A project without a database answers an empty envelope.
    write_project(data_dir, "proj_bare_pend", "Bare");
    let bare = pending::list(data_dir, "proj_bare_pend", None).unwrap();
    assert_eq!(bare["summary"], "0 条待审批");
    assert_eq!(bare["data"]["total"], 0);
}

#[test]
fn one_run_comes_back_with_its_steps_payload_and_waiting_decisions() {
    let dir = store_dir("autotest-run-get");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_runget");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, stage, status, module) \
         VALUES ('wf_g', 'proj_runget', 'designed', 'waiting_human', 'BCM')",
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_steps (run_id, seq, tool, stage, status, summary, payload_json)
           VALUES ('wf_g', 1, 'case_design', 'designed', 'ok', '10 条', '{"case_total":10}')"#,
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at) \
         VALUES ('d_wait', 'wf_g', '继续?', '[\"yes\",\"no\"]', 'waiting', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, prompt, status, created_at) \
         VALUES ('d_done', 'wf_g', '已答', 'answered', '2026-01-01 00:00:01')",
        [],
    )
    .unwrap();
    drop(conn);

    let answer = runs::get(data_dir, "proj_runget", "wf_g").unwrap();
    assert_eq!(answer["ok"], true);
    let run = &answer["data"];
    assert_eq!(run["id"], "wf_g");
    assert_eq!(run["module"], "BCM");
    assert_eq!(run["status"], "waiting_human");
    let steps = run["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 1);
    assert_eq!(steps[0]["tool"], "case_design");
    assert_eq!(steps[0]["payload"], serde_json::json!({ "case_total": 10 }));
    let pending = run["pending"].as_array().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0]["id"], "d_wait");
    assert_eq!(pending[0]["options"], serde_json::json!(["yes", "no"]));

    assert!(matches!(
        runs::get(data_dir, "proj_runget", "wf_nope"),
        Err(read::ReadError::NotFound(message)) if message == "运行不存在: wf_nope"
    ));
    write_project(data_dir, "proj_bare_runget", "Bare");
    assert!(matches!(
        runs::get(data_dir, "proj_bare_runget", "wf_g"),
        Err(read::ReadError::NotFound(_))
    ));
}

#[test]
fn one_execution_comes_back_with_its_events_in_seq_order() {
    let dir = store_dir("autotest-execution-get");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_execget");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO executions (id, name, total, passed, failed, running, status) \
         VALUES (7, 'nightly', 2, 1, 1, 0, '已完成')",
        [],
    )
    .unwrap();
    // Two valid payloads in seq order and one unreadable row that the engine's
    // replay skips.
    conn.execute(
        r#"INSERT INTO execution_events (execution_id, seq, type, payload)
           VALUES (7, 1, 'run.start', '{"type":"run.start","runId":"r1"}'),
                  (7, 2, 'case.start', '{"type":"case.start","caseId":"case_a"}'),
                  (7, 3, 'broken', 'not json')"#,
        [],
    )
    .unwrap();
    // Another execution's events never leak in.
    conn.execute(
        r#"INSERT INTO execution_events (execution_id, seq, type, payload)
           VALUES (8, 1, 'run.start', '{"type":"run.start","runId":"r2"}')"#,
        [],
    )
    .unwrap();
    drop(conn);

    let detail = executions::get(data_dir, "proj_execget", 7).unwrap();
    assert_eq!(detail["execution"]["id"], 7);
    assert_eq!(detail["execution"]["name"], "nightly");
    let events = detail["events"].as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["type"], "run.start");
    assert_eq!(events[1]["caseId"], "case_a");

    assert!(matches!(
        executions::get(data_dir, "proj_execget", 999),
        Err(read::ReadError::NotFound(message)) if message == "执行记录不存在"
    ));
    write_project(data_dir, "proj_bare_execget", "Bare");
    assert!(matches!(
        executions::get(data_dir, "proj_bare_execget", 7),
        Err(read::ReadError::NotFound(message)) if message == "项目数据库不存在"
    ));
}

#[test]
fn a_runs_report_body_is_read_from_the_projects_reports_directory() {
    let dir = store_dir("autotest-report-content");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_report");
    let reports = project.join("reports");
    std::fs::create_dir_all(&reports).unwrap();
    let report_file = reports.join("wf_r-report.md");
    std::fs::write(&report_file, "# 报告\n通过 3/4\n").unwrap();

    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, stage, status) \
         VALUES ('wf_r', 'proj_report', 'report', 'done')",
        [],
    )
    .unwrap();
    // An older report step without a path, then the one that names the file.
    conn.execute(
        r#"INSERT INTO workflow_steps (run_id, seq, tool, payload_json)
           VALUES ('wf_r', 1, 'autotest_report', '{"note":"earlier"}')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_steps (run_id, seq, tool, payload_json)
           VALUES ('wf_r', 2, 'autotest_report', ?1)"#,
        [serde_json::json!({ "path": report_file.to_string_lossy() }).to_string()],
    )
    .unwrap();
    drop(conn);

    let report = runs::report_content(data_dir, "proj_report", "wf_r").unwrap();
    assert_eq!(report["ok"], true);
    assert_eq!(report["data"]["name"], "wf_r-report.md");
    assert_eq!(report["data"]["markdown"], "# 报告\n通过 3/4\n");
    let chars = report["data"]["chars"].as_u64().unwrap();
    assert_eq!(
        chars,
        "# 报告
通过 3/4
"
        .chars()
        .count() as u64
    );
    assert_eq!(report["summary"], format!("wf_r-report.md（{chars} 字符）"));

    // A run with no report step that names a file is a conflict, with the
    // engine's message.
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id, stage, status) \
         VALUES ('wf_plain', 'proj_report', 'created', 'running')",
        [],
    )
    .unwrap();
    // A step whose path points outside the reports directory is refused.
    conn.execute(
        r#"INSERT INTO workflow_runs (id, project_id, stage, status)
           VALUES ('wf_outside', 'proj_report', 'report', 'done')"#,
        [],
    )
    .unwrap();
    conn.execute(
        r#"INSERT INTO workflow_steps (run_id, seq, tool, payload_json)
           VALUES ('wf_outside', 1, 'autotest_report', ?1)"#,
        [
            serde_json::json!({ "path": project.join("project.json").to_string_lossy() })
                .to_string(),
        ],
    )
    .unwrap();
    drop(conn);

    assert!(matches!(
        runs::report_content(data_dir, "proj_report", "wf_plain"),
        Err(read::ReadError::Conflict(message)) if message == "这次运行还没有生成报告"
    ));
    assert!(matches!(
        runs::report_content(data_dir, "proj_report", "wf_outside"),
        Err(read::ReadError::NotFound(message)) if message == "报告文件不存在"
    ));
    assert!(matches!(
        runs::report_content(data_dir, "proj_report", "wf_nope"),
        Err(read::ReadError::NotFound(message)) if message == "运行不存在: wf_nope"
    ));
}

#[test]
fn a_very_long_report_is_clipped_but_the_character_count_is_whole() {
    let dir = store_dir("autotest-report-clip");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_clip");
    let reports = project.join("reports");
    std::fs::create_dir_all(&reports).unwrap();
    let report_file = reports.join("long.md");
    let body = "字".repeat(20_050);
    std::fs::write(&report_file, &body).unwrap();
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO workflow_runs (id, project_id) VALUES ('wf_long', 'proj_clip')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO workflow_steps (run_id, seq, tool, payload_json) \
         VALUES ('wf_long', 1, 'autotest_report', ?1)",
        [serde_json::json!({ "path": report_file.to_string_lossy() }).to_string()],
    )
    .unwrap();
    drop(conn);

    let report = runs::report_content(data_dir, "proj_clip", "wf_long").unwrap();
    assert_eq!(report["data"]["chars"], 20_050);
    assert_eq!(
        report["data"]["markdown"].as_str().unwrap().chars().count(),
        20_000
    );
}

/// The host's JUnit read is the engine's document, not a second XML writer:
/// CI and the shell must see the same bytes for the same rows.
#[test]
fn an_execution_can_be_exported_as_junit_xml_through_the_host() {
    let dir = store_dir("autotest-executions-junit");
    let data_dir = dir.path();
    let project = seeded_project(data_dir, "proj_junit");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute(
        "INSERT INTO executions (name, total, passed, failed, running, status, started_at) \
         VALUES ('junit run', 1, 0, 1, 0, '失败', '2026-01-01 00:00:00')",
        [],
    )
    .unwrap();
    let execution_id = conn.last_insert_rowid();
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result, error_message, duration_ms) \
         VALUES (?1, 'case_junit', 'fail', 'exit 3', 12)",
        [execution_id],
    )
    .unwrap();
    drop(conn);

    let payload = executions::junit(data_dir, "proj_junit", execution_id).unwrap();
    assert_eq!(payload["executionId"], serde_json::json!(execution_id));
    let xml = payload["xml"].as_str().unwrap();
    assert!(
        xml.contains("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"),
        "{xml}"
    );
    assert!(xml.contains("tests=\"1\""), "{xml}");
    assert!(xml.contains("failures=\"1\""), "{xml}");
    assert!(xml.contains("classname=\"case_junit\""), "{xml}");
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    assert_eq!(
        autotest_db::junit::document(&conn, execution_id)
            .unwrap()
            .unwrap(),
        xml,
        "the host and the engine export the same document"
    );

    // The engine's two not-found cases, kept verbatim.
    assert!(matches!(
        executions::junit(data_dir, "proj_junit", 9999),
        Err(read::ReadError::NotFound(_))
    ));
    assert!(matches!(
        executions::junit(data_dir, "proj_nope_junit", 1),
        Err(read::ReadError::NotFound(_))
    ));
}
