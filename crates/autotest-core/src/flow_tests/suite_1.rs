use super::*;

/// A quantified non-functional clause must survive the real route chain:
/// prd-parse puts it in `non_functional`, case-design turns it into a case, and
/// the case is persisted with the clause's threshold. A generator unit test
/// alone cannot prove the route hands `prd_result` through.
#[tokio::test]
async fn a_quantified_performance_clause_reaches_case_design() {
    let service = Service::new("perf-route");
    let project_id = project(&service).await;
    let prd_text = "# 被测件需求\n\n## 1. 功能需求\n- SomeCall 读取 signal_a。\n\n## 2. 非功能需求\n- 冷启动响应时间不超过 2 秒。\n";

    let (status, parsed) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/prd-parse"),
            Some(json!({ "text": prd_text })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{parsed}");
    let non_functional = parsed["data"]["non_functional"]
        .as_array()
        .expect("non_functional array");
    assert!(
        non_functional.iter().any(|item| item["category"] == "性能"),
        "PRD 应识别出性能条款: {parsed}"
    );
    let run_id = parsed["data"]["run_id"]
        .as_str()
        .expect("run_id")
        .to_string();

    let (status, designed) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/case-design"),
            Some(json!({ "run_id": run_id })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{designed}");
    assert_eq!(designed["data"]["by_type"]["性能"], 1, "{designed}");
    assert_eq!(
        designed["data"]["consistency"]["ok"], true,
        "一致性校验应通过: {}",
        designed["data"]["consistency"]
    );
    assert!(
        serde_json::to_string(&designed["data"]["prompt"])
            .unwrap()
            .contains("1.3.0"),
        "响应应带升级后的提示词版本"
    );

    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project dir");
    let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
    let row = crate::db::query_one(
        &conn,
        "SELECT title, steps, expected, case_type FROM test_cases WHERE case_type = '性能'",
        [],
    )
    .expect("query")
    .expect("性能用例应落库");
    assert_eq!(row["case_type"], "性能");
    let saved = serde_json::to_string(&row).unwrap();
    assert!(saved.contains("2秒"), "落库用例应保留原文阈值: {saved}");
}

/// The whole plan path a user walks on the plans page: build a plan over a
/// command case and a bench, fire it twice, read the result back.
#[tokio::test]
async fn a_manual_fire_runs_the_command_case_once_and_exports_junit() {
    let service = Service::new("plan-fire");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "命令退出码为 0 时通过", "echo hello-command")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, bench) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources"),
            Some(json!({ "name": "bench_a", "kind": "bench" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{bench}");

    let (status, plan) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "夜间回归",
                "cron": "0 3 * * *",
                "case_ids": [case_id],
                "resource_requirements": ["bench_a"],
                "max_attempts": 1,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let plan_id = plan["id"].as_str().expect("plan id").to_string();
    let next_run_at = plan["next_run_at"].clone();
    assert!(next_run_at.is_string(), "{plan}");

    // Nothing is due yet, so a scheduled sweep leaves it alone.
    let (status, due) = service
        .json(Method::GET, &format!("{base}/plans/due"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{due}");
    assert_eq!(due["data"]["total"], 0, "{due}");

    let (status, fire) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{plan_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{fire}");
    let data = &fire["data"];
    assert_eq!(data["duplicate"], false, "{fire}");
    assert_eq!(
        data["executions"][0]["status"], "pass",
        "a command exiting 0 is a pass: {fire}"
    );
    assert_eq!(
        data["fire"]["next_run_at"], next_run_at,
        "a manual fire must not move tonight's slot: {fire}"
    );

    // Same minute, same slot: the plan_fires key turns the second click into
    // a no-op instead of a second batch.
    let (status, again) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{plan_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["data"]["duplicate"], true, "{again}");
    assert!(again["data"]["executions"]
        .as_array()
        .expect("executions")
        .is_empty());

    let (status, executions) = service
        .json(Method::GET, &format!("{base}/executions"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{executions}");
    let rows = executions["executions"].as_array().expect("rows");
    assert_eq!(rows.len(), 1, "one fire, one execution: {executions}");
    assert_eq!(rows[0]["status"], "已完成", "{executions}");
    assert_eq!(rows[0]["plan_id"], plan_id.as_str(), "{executions}");
    assert_eq!(rows[0]["executor"], "command", "{executions}");
    let execution_id = rows[0]["id"].as_i64().expect("execution id");

    let (status, junit) = service
        .raw(
            Method::GET,
            &format!("{base}/executions/{execution_id}/junit"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{junit}");
    assert!(junit.contains("tests=\"1\""), "{junit}");
    assert!(junit.contains(&case_id), "{junit}");

    // The listener wrote the same file next to the project's reports.
    let artifact = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project")
        .join("reports")
        .join("executions")
        .join(format!("{execution_id}.junit.xml"));
    assert!(artifact.is_file(), "missing {}", artifact.display());

    let (status, flaky) = service
        .json(Method::GET, &format!("{base}/workflow/flaky"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{flaky}");
    assert_eq!(
        flaky["data"]["total"], 0,
        "a single pass is not flaky: {flaky}"
    );

    // Firing released the bench the fire held.
    let (status, lease) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/acquire"),
            Some(json!({ "holder": "after_fire" })),
        )
        .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "the lease must be free again: {lease}"
    );
}

/// Guards the plan page depends on: a bad cron is a 400, a held bench is a 409
/// that names the holder, and neither leaves an execution row behind.
#[tokio::test]
async fn an_unusable_plan_is_refused_before_it_can_create_executions() {
    let service = Service::new("plan-guards");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "命令退出码为 0 时通过", "echo hello-command")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, bad_cron) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({ "name": "坏计划", "cron": "0 25 * * *" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad_cron}");
    assert!(
        bad_cron["detail"]
            .as_str()
            .unwrap_or_default()
            .contains("25"),
        "the message names the field: {bad_cron}"
    );

    // A plan over a bench nobody registered: the lease gate answers, and the
    // page shows the reason instead of an empty success.
    let (status, unregistered) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "没注册设备",
                "cron": "0 3 * * *",
                "case_ids": [case_id],
                "resource_requirements": ["ghost_bench"],
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{unregistered}");
    let ghost_plan = unregistered["id"].as_str().expect("plan id").to_string();
    let (status, refusal) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{ghost_plan}/fire?manual=true"),
            None,
        )
        .await;
    assert!(
        status == StatusCode::CONFLICT || status == StatusCode::NOT_FOUND,
        "{refusal}"
    );

    // A bench somebody else holds: conflict naming the holder.
    let (status, created) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources"),
            Some(json!({ "name": "bench_b", "kind": "bench" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    let (status, lease) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_b/acquire"),
            Some(json!({ "holder": "run_1", "ttl_secs": 600 })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{lease}");
    let lease_id = lease["data"]["lease_id"].as_i64().expect("lease id");

    let (status, held) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_b/acquire"),
            Some(json!({ "holder": "run_2" })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{held}");
    let detail = held["detail"].as_str().unwrap_or_default();
    assert!(detail.contains("WAITING_RESOURCE"), "{held}");
    assert!(
        detail.contains("run_1"),
        "the conflict names the holder: {held}"
    );

    let (status, blocked_plan) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "抢设备",
                "cron": "0 3 * * *",
                "case_ids": [case_id],
                "resource_requirements": ["bench_b"],
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{blocked_plan}");
    let blocked_id = blocked_plan["id"].as_str().expect("plan id").to_string();
    let (status, conflict) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{blocked_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    assert!(
        conflict["detail"]
            .as_str()
            .unwrap_or_default()
            .contains("run_1"),
        "{conflict}"
    );

    let (status, executions) = service
        .json(Method::GET, &format!("{base}/executions"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{executions}");
    assert!(
        executions["executions"]
            .as_array()
            .expect("rows")
            .is_empty(),
        "a refused fire creates no execution: {executions}"
    );

    // Release the bench: the same plan now fires and passes.
    let (status, released) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_b/release"),
            Some(json!({ "lease_id": lease_id })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{released}");
    assert_eq!(released["data"]["released"], true, "{released}");

    let (status, fire) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{blocked_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{fire}");
    assert_eq!(fire["data"]["executions"][0]["status"], "pass", "{fire}");
}

/// A command that exits non-zero fails with its exit code, and a plan holding
/// several benches releases the ones it took when a later one is busy.
#[tokio::test]
async fn a_failing_command_fails_and_a_half_taken_plan_gives_its_benches_back() {
    let service = Service::new("plan-half");
    let project_id = project(&service).await;
    let failing = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");

    for name in ["bench_a", "bench_b"] {
        let (status, created) = service
            .json(
                Method::POST,
                &format!("{base}/workflow/resources"),
                Some(json!({ "name": name, "kind": "bench" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{created}");
    }
    // Hold the second bench so the plan takes the first and then has to stop.
    let (status, lease) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_b/acquire"),
            Some(json!({ "holder": "someone_else", "ttl_secs": 600 })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{lease}");

    let (status, plan) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "两台台架",
                "cron": "0 3 * * *",
                "case_ids": [failing],
                "resource_requirements": ["bench_a", "bench_b"],
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plan}");
    let plan_id = plan["id"].as_str().expect("plan id").to_string();

    let (status, conflict) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{plan_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{conflict}");
    assert!(
        conflict["detail"]
            .as_str()
            .unwrap_or_default()
            .contains("WAITING_RESOURCE"),
        "{conflict}"
    );

    // bench_a was taken before bench_b refused; it must be free again.
    let (status, free) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/acquire"),
            Some(json!({ "holder": "checker" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "bench_a leaked: {free}");
    let first_lease = free["data"]["lease_id"].as_i64().expect("lease id");
    let (status, _) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_a/release"),
            Some(json!({ "lease_id": first_lease })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Free bench_b, fire the single-case plan, and the failing command lands
    // in the execution row as a failure with the exit code kept.
    let (status, released) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/resources/bench_b/release"),
            Some(json!({ "lease_id": lease["data"]["lease_id"] })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{released}");

    let (status, single) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "单台台架",
                "cron": "0 3 * * *",
                "case_ids": [failing],
                "resource_requirements": ["bench_a"],
                "max_attempts": 1,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{single}");
    let single_id = single["id"].as_str().expect("plan id").to_string();
    let (status, fire) = service
        .json(
            Method::POST,
            &format!("{base}/plans/{single_id}/fire?manual=true"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{fire}");
    assert_eq!(
        fire["data"]["executions"][0]["status"], "fail",
        "a non-zero exit is a failure: {fire}"
    );
    let execution_id = fire["data"]["executions"][0]["execution_id"]
        .as_i64()
        .expect("execution id");
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project");
    let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
    let message: String = conn
        .query_row(
            "SELECT COALESCE(error_message, '') FROM execution_cases \
             WHERE execution_id = ?1 AND case_id = ?2 ORDER BY id DESC LIMIT 1",
            rusqlite::params![execution_id, failing],
            |row| row.get(0),
        )
        .expect("execution_cases row");
    assert!(
        message.contains('3'),
        "the failure keeps the exit code: {message}"
    );
}

// ---- stage adapters --------------------------------------------------------

/// Taking the exec step over by hand: no bench, no script run — the verdict a
/// person stored decides, and an empty manual result is `unavailable` rather
/// than a silent pass.
#[tokio::test]
async fn a_manual_exec_adapter_decides_the_verdict() {
    let service = Service::new("adapter-manual");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "手工判定", "echo should-not-run")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "manual" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["adapter"]["kind"], "manual", "{saved}");

    // Manual mode with nothing stored: the step cannot be judged.
    let first = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(first["status"], "unavailable", "{first}");
    let execution_id = first["execution_id"].as_i64().expect("execution id");
    let db_path = service
        .state
        .paths()
        .project_db(&project_id)
        .expect("project db");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "未执行", "{message}");
    assert!(message.contains("手工"), "{message}");

    // Store a verdict keyed by script, then fire: the row reflects it.
    let scripts: Vec<String> = {
        let conn = crate::db::open(&db_path).expect("db");
        let mut stmt = conn.prepare("SELECT id FROM scripts").expect("sql");
        let ids = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .expect("rows")
            .filter_map(Result::ok)
            .collect();
        ids
    };
    let script_id = scripts.first().expect("script id").clone();
    let (status, stored) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/manual"),
            Some(json!({ "payload": { "results": {
                script_id.clone(): { "status": "fail", "message": "手工判定：第 2 步溢出" }
            } } })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{stored}");

    let second = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(second["status"], "fail", "{second}");
    let execution_id = second["execution_id"].as_i64().expect("execution id");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "失败", "{message}");
    assert!(message.contains("第 2 步溢出"), "{message}");
    let executor: String = crate::db::open(&db_path)
        .expect("db")
        .query_row(
            "SELECT executor FROM executions WHERE id = ?1",
            [execution_id],
            |row| row.get(0),
        )
        .expect("executor");
    assert_eq!(executor, "stage-adapter");

    // Hand the step back: the script runs through its own channel again.
    let (status, restored) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "builtin" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{restored}");
    let third = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(
        third["status"], "pass",
        "the built-in command channel runs again: {third}"
    );
}
