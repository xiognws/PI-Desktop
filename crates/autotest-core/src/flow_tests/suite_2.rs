use super::*;

/// Taking the exec step over with a command: the script is handed over as JSON
/// on stdin and the JSON verdict it prints is what the run records.
#[tokio::test]
async fn a_command_exec_adapter_reads_the_script_and_answers_with_json() {
    let Some(python) = which_python() else {
        eprintln!("no python on this host; skipping the command adapter test");
        return;
    };
    let service = Service::new("adapter-command");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "命令适配器", "echo should-not-run")
        .await;
    let base = format!("/api/projects/{project_id}");

    // The adapter reads the JSON the service sends and answers with a verdict
    // that names the script it saw.
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project");
    let adapter = project_dir.join("scripts").join("stage_exec.py");
    std::fs::write(
        &adapter,
        "import json, sys\n\
         data = json.load(sys.stdin)\n\
         name = data['script']['name']\n\
         print(json.dumps({'status': 'pass', 'message': '适配器看到脚本 ' + name}))\n",
    )
    .expect("adapter script");

    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({
                "kind": "command",
                "target": format!("{} {}", python.display(), adapter.display()),
                "timeout_s": 30,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], "pass", "{fired}");
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let db_path = service.state.paths().project_db(&project_id).expect("db");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "通过", "{message}");
    assert!(
        message.contains("适配器看到脚本 cmd_case.txt"),
        "the adapter saw the script: {message}"
    );
    // 通过的执行：case.end 不许带 failure——事务行里的 error_message 是说明，
    // 事件上的 failure 在详情页会变成红条「失败原因」。
    assert_eq!(
        case_end_failure(&db_path, execution_id),
        None,
        "a passing adapter run records no failure on case.end"
    );

    // An adapter that prints something else is `unavailable`, not a pass.
    let confused = project_dir.join("scripts").join("stage_exec_bad.py");
    std::fs::write(&confused, "print('not json at all')\n").expect("bad adapter");
    let (status, _) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({
                "kind": "command",
                "target": format!("{} {}", python.display(), confused.display()),
                "timeout_s": 30,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let broken = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(
        broken["status"], "unavailable",
        "garbage from the adapter is not a verdict: {broken}"
    );
}

/// A project's own prompt text is what the stage records; the catalog and the
/// marker say `local`, and clearing it brings the shipped prompt back.
#[tokio::test]
async fn a_local_prompt_override_is_what_the_stage_records() {
    let service = Service::new("prompt-override");
    let project_id = project(&service).await;
    let base = format!("/api/projects/{project_id}/workflow/prompts");

    let (status, before) = service
        .json(Method::GET, &format!("{base}/case-design"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{before}");
    assert_eq!(before["data"]["prompt"]["source"], "builtin", "{before}");
    let builtin_ref = before["data"]["prompt"]["ref"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(builtin_ref.contains('@'), "{before}");

    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/case-design"),
            Some(json!({ "body": "这个项目只按功率条款出用例；每条用例必须写量纲和设备状态。" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let current = &saved["data"]["prompt"];
    assert_eq!(current["source"], "local", "{saved}");
    assert!(
        current["ref"].as_str().unwrap_or("").ends_with("+local"),
        "{saved}"
    );
    assert_ne!(
        current["digest"], before["data"]["prompt"]["digest"],
        "{saved}"
    );

    let (status, listed) = service.json(Method::GET, &base, None).await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let item = listed["data"]["prompts"]
        .as_array()
        .expect("prompts")
        .iter()
        .find(|item| item["stage"] == "case-design")
        .expect("case-design item")
        .clone();
    assert_eq!(item["source"], "local", "{listed}");
    assert!(
        item["version"].as_str().unwrap_or("").ends_with("+local"),
        "{listed}"
    );

    // The marker the step records carries the edited text, or the agent would
    // never see the edit.
    let paths = service.state.paths();
    let conn = crate::db::open(&paths.project_db(&project_id).expect("db path")).expect("db");
    let marker = crate::workflow::prompts::marker_for(&conn, &paths.service_root, "case-design");
    assert_eq!(marker["source"], "local", "{marker}");
    assert!(
        marker["body"].as_str().unwrap_or("").contains("功率条款"),
        "{marker}"
    );

    let (status, restored) = service
        .json(
            Method::PUT,
            &format!("{base}/case-design"),
            Some(json!({ "body": null })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    assert_eq!(
        restored["data"]["prompt"]["source"], "builtin",
        "{restored}"
    );
    assert_eq!(
        restored["data"]["prompt"]["ref"], before["data"]["prompt"]["ref"],
        "{restored}"
    );
    let marker = crate::workflow::prompts::marker_for(&conn, &paths.service_root, "case-design");
    assert!(marker.get("body").is_none(), "{marker}");
}

/// Editing a case keeps the editable fields, leaves a version row marked
/// `人工`, and the author step's overlay puts the edit over the design snapshot.
#[tokio::test]
async fn an_edited_case_is_stored_and_overlaid_onto_the_design_snapshot() {
    let service = Service::new("case-edit");
    let project_id = project(&service).await;
    let base = format!("/api/projects/{project_id}");
    let (status, created) = service
        .json(
            Method::POST,
            &format!("{base}/cases"),
            Some(json!({
                "name": "旧标题",
                "steps": "1. 旧步骤",
                "expected": "旧预期",
                "precondition": "旧前置",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let case_id = created["id"].as_str().expect("case id").to_string();

    let (status, updated) = service
        .json(
            Method::PUT,
            &format!("{base}/cases/{case_id}"),
            Some(json!({
                "name": "人工改过的标题",
                "steps": "1. 人为改的步骤",
                "expected": "人为改的预期",
                "precondition": "人为改的前置",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{updated}");

    let (status, read) = service
        .json(Method::GET, &format!("{base}/cases/{case_id}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert_eq!(read["title"], "人工改过的标题", "{read}");
    assert_eq!(read["steps"], "1. 人为改的步骤", "{read}");
    assert_eq!(read["expected"], "人为改的预期", "{read}");
    assert_eq!(read["precondition"], "人为改的前置", "{read}");

    // A status-only PUT must not blank the fields it never sent.
    let (status, _) = service
        .json(
            Method::PUT,
            &format!("{base}/cases/{case_id}"),
            Some(json!({ "status": "通过", "priority": "高" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, read) = service
        .json(Method::GET, &format!("{base}/cases/{case_id}"), None)
        .await;
    assert_eq!(read["steps"], "1. 人为改的步骤", "{read}");
    assert_eq!(read["title"], "人工改过的标题", "{read}");
    assert_eq!(read["status"], "通过", "{read}");

    let db_path = service
        .state
        .paths()
        .project_db(&project_id)
        .expect("db path");
    let conn = crate::db::open(&db_path).expect("db");
    let authors: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT author FROM case_versions WHERE case_id = ?1 ORDER BY id")
            .expect("sql");
        let rows = stmt
            .query_map([&case_id], |row| row.get::<_, String>(0))
            .expect("rows")
            .filter_map(Result::ok)
            .collect();
        rows
    };
    assert!(
        authors.iter().any(|author| author == "人工"),
        "the edit is in the version trail: {authors:?}"
    );

    // The author step reads the design snapshot; the overlay makes the person's
    // edit win while fields the table does not hold stay as designed.
    let mut designed = vec![json!({
        "title": "旧标题",
        "function_point": "fp_voltage",
        "case_type": "正向",
        "steps": ["1. 旧步骤"],
        "expected": "旧预期",
    })];
    let ids = std::collections::BTreeMap::from([("旧标题".to_string(), case_id.clone())]);
    crate::workflow::cases::overlay_saved_edits(&conn, &mut designed, &ids);
    assert_eq!(designed[0]["title"], "人工改过的标题", "{}", designed[0]);
    assert_eq!(designed[0]["steps"], "1. 人为改的步骤", "{}", designed[0]);
    assert_eq!(designed[0]["expected"], "人为改的预期", "{}", designed[0]);
    assert_eq!(
        designed[0]["function_point"], "fp_voltage",
        "{}",
        designed[0]
    );
}

/// Editing a generated script is what runs next: the save is read back, and the
/// next execution judges by the edited text.
#[tokio::test]
async fn an_edited_script_is_what_actually_runs() {
    let service = Service::new("script-edit");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "脚本人为修改", "exit 0")
        .await;
    let base = format!("/api/projects/{project_id}");
    let script_id = format!("script_{}", case_id.trim_start_matches("case_"));

    let (status, before) = service
        .json(
            Method::GET,
            &format!("{base}/scripts/{script_id}/content"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{before}");
    assert_eq!(before["content"], "exit 0", "{before}");

    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/scripts/{script_id}/content"),
            Some(json!({ "content": "exit 7" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    let (status, after) = service
        .json(
            Method::GET,
            &format!("{base}/scripts/{script_id}/content"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{after}");
    assert_eq!(after["content"], "exit 7", "{after}");

    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(
        fired["status"], "fail",
        "the edited text decides the next run: {fired}"
    );
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let db_path = service
        .state
        .paths()
        .project_db(&project_id)
        .expect("db path");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "失败", "{message}");
    assert!(
        message.contains('7'),
        "the edited exit code is in the row: {message}"
    );
}

// ---- benches for single runs ----------------------------------------------

/// A single run takes the benches its script declares: a bench somebody else
/// holds is a 409 naming the holder before any execution row exists, and the
/// lease is free again as soon as the run is over.
#[tokio::test]
async fn a_single_run_takes_the_benches_its_script_declares() {
    let service = Service::new("script-lease");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "占台架的单条执行", "echo leased")
        .await;
    let base = format!("/api/projects/{project_id}");
    let script_id = format!("script_{}", case_id.trim_start_matches("case_"));

    // A typo is refused at save time, not a refused run later.
    let (status, bad) = service
        .json(
            Method::PUT,
            &format!("{base}/scripts/{script_id}/resources"),
            Some(json!({ "resources": ["ghost_bench"] })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    assert!(
        bad["detail"].as_str().unwrap_or("").contains("ghost_bench"),
        "{bad}"
    );

    let (status, bench) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources"),
            Some(json!({ "name": "bench_a", "kind": "bench" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{bench}");
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/scripts/{script_id}/resources"),
            Some(json!({ "resources": ["bench_a"] })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["resources"][0], "bench_a", "{saved}");

    // Somebody else holds the bench.
    let (status, held) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/acquire"),
            Some(json!({ "holder": "someone_else", "ttl_secs": 600 })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{held}");
    let other_lease = held["data"]["lease_id"].as_i64().expect("lease id");

    let (status, refused) = service
        .json(
            Method::POST,
            &format!("{base}/scripts/{script_id}/run"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    let detail = refused["detail"].as_str().unwrap_or("");
    assert!(detail.contains("WAITING_RESOURCE"), "{refused}");
    assert!(detail.contains("someone_else"), "{refused}");
    let (_, executions) = service
        .json(Method::GET, &format!("{base}/executions"), None)
        .await;
    assert!(
        executions["executions"]
            .as_array()
            .expect("rows")
            .is_empty(),
        "a refused run creates no execution row: {executions}"
    );

    // Free the bench: the run goes through and hands it back.
    let (status, released) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/release"),
            Some(json!({ "lease_id": other_lease })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{released}");
    let (status, ran) = service
        .json(
            Method::POST,
            &format!("{base}/scripts/{script_id}/run"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ran}");
    assert_eq!(ran["status"], "pass", "{ran}");
    let (status, free) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/acquire"),
            Some(json!({ "holder": "checker" })),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "the run must give the bench back: {free}"
    );
}

/// The same bench on the plan and on its script is one lease, not a fight with
/// itself: the fire takes it, the script run inside inherits it, and the bench
/// is free once the fire returns.
#[tokio::test]
async fn a_plan_fire_does_not_conflict_with_the_bench_its_script_declares() {
    let service = Service::new("plan-script-lease");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "计划与脚本同台架", "echo shared-bench")
        .await;
    let base = format!("/api/projects/{project_id}");
    let script_id = format!("script_{}", case_id.trim_start_matches("case_"));

    let (status, bench) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources"),
            Some(json!({ "name": "bench_shared", "kind": "bench" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{bench}");
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/scripts/{script_id}/resources"),
            Some(json!({ "resources": ["bench_shared"] })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    let (status, plan) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "同台架计划",
                "cron": "0 3 * * *",
                "case_ids": [case_id],
                "resource_requirements": ["bench_shared"],
                "max_attempts": 1,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let plan_id = plan["id"].as_str().expect("plan id").to_string();

    let (status, fire) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{plan_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{fire}");
    assert_eq!(
        fire["data"]["executions"][0]["status"], "pass",
        "the script inside the fire inherits the plan's lease: {fire}"
    );

    let (status, free) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_shared/acquire"),
            Some(json!({ "holder": "checker" })),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "the fire must give the bench back: {free}"
    );
}

// ---- http / mcp adapters --------------------------------------------------
