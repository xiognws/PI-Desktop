use super::*;

/// A step can be taken over by a plain HTTP service or by an MCP tool, not only
/// by a local command.
#[tokio::test]
async fn http_and_mcp_adapters_can_take_a_step_over() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = axum::Router::new()
        .route("/exec", axum::routing::post(step_http))
        .route("/mcp", axum::routing::post(step_mcp));
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://127.0.0.1:{}", addr.port());

    let service = Service::new("adapter-http-mcp");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "HTTP 适配器", "echo nope")
        .await;
    let base = format!("/api/projects/{project_id}");
    let db_path = service.state.paths().project_db(&project_id).expect("db");

    // https is refused: the client is plain HTTP, and the error says so.
    let (status, bad) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "http", "target": "https://example.invalid/exec" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    assert!(
        bad["detail"].as_str().unwrap_or("").contains("http://"),
        "{bad}"
    );
    // An MCP adapter without a tool name is refused at save time.
    let (status, bad) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "mcp", "target": format!("{url}/mcp") })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    assert!(
        bad["detail"].as_str().unwrap_or("").contains("工具名"),
        "{bad}"
    );

    // HTTP: the service receives the step input and its JSON body is the verdict.
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "http", "target": format!("{url}/exec") })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["adapter"]["kind"], "http", "{saved}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], "pass", "{fired}");
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "通过", "{message}");
    assert!(
        message.contains("http 适配器看到脚本 cmd_case.txt"),
        "the http service saw the script: {message}"
    );
    // 通过的执行：case.end 不许带 failure（详情页会把它画成红色「失败原因」）。
    assert_eq!(
        case_end_failure(&db_path, execution_id),
        None,
        "a passing http adapter run records no failure on case.end"
    );

    // MCP: `args[0]` names the tool, and `structuredContent` is the verdict.
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/exec/adapter"),
            Some(json!({ "kind": "mcp", "target": format!("{url}/mcp"), "args": ["judge"] })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["data"]["adapter"]["kind"], "mcp", "{saved}");
    assert_eq!(saved["data"]["adapter"]["args"][0], "judge", "{saved}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], "fail", "{fired}");
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let (result, message) = case_row(&db_path, execution_id);
    assert_eq!(result, "失败", "{message}");
    assert!(message.contains("mcp 工具 judge 判定失败"), "{message}");
}

/// The `assert` and `report` steps can be taken over too: an HTTP adapter
/// answers the assertion step for a contract-backed case, and a report adapter
/// receives the JUnit payload when an execution finishes.
/// A thread of its own: an adapter HTTP call is blocking, and on the
/// current-thread test runtime that would starve the stub server in this test.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn assert_and_report_adapters_can_take_their_steps_over() {
    use std::sync::{Arc, Mutex};

    let assert_sink: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let report_sink: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let assert_feed = Arc::clone(&assert_sink);
    let report_feed = Arc::clone(&report_sink);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = axum::Router::new()
        .route(
            "/assert",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let sink = Arc::clone(&assert_feed);
                async move {
                    sink.lock().expect("lock").push(body);
                    axum::Json(json!({
                        "assertions": ["assert dev.read_voltage() == 12, 'http 适配器的断言'"]
                    }))
                }
            }),
        )
        .route(
            "/report",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let sink = Arc::clone(&report_feed);
                async move {
                    sink.lock().expect("lock").push(body);
                    axum::Json(json!({ "exported": true }))
                }
            }),
        );
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let url = format!("http://127.0.0.1:{}", addr.port());

    let service = Service::new("adapter-assert-report");
    let project_id = project(&service).await;
    let base = format!("/api/projects/{project_id}");

    // One function point in the contract: something for the author step to assert.
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/dut-contract"),
            Some(json!({
                "driver": "dut_stub",
                "imports": ["import dut_stub"],
                "entries": [{
                    "function_point": "fp_voltage",
                    "factory": "dut_stub.Device()",
                    "arrange": ["dev = dut_stub.Device()"],
                    "observe": "dev.read_voltage()",
                    "expect": { "kind": "number", "value": 12, "tolerance": 0.5 }
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    // The author step insists on a run in the ledger and on a checkout to write
    // into; an empty `.git` directory is enough for the path check.
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project");
    let repo_dir = service.state.paths().repo_dir.clone();
    std::fs::create_dir_all(repo_dir.join(".git")).expect("checkout marker");
    let run_id = {
        let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
        crate::workflow::store::create_run(&conn, &project_id, "m", "r", "s").expect("run")
    };

    let (status, adapter) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/assert/adapter"),
            Some(json!({ "kind": "http", "target": format!("{url}/assert") })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{adapter}");

    let (status, authored) = service
        .json(
            Method::POST,
            &format!("{base}/workflow/script-author"),
            Some(json!({
                "run_id": run_id,
                "sdk": "pytest",
                "check_vacuity": false,
                "cases": [{
                    "title": "电压正常",
                    "function_point": "fp_voltage",
                    "case_type": "正向",
                    "steps": ["1. 上电"],
                    "expected": "读数在 12±0.5"
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{authored}");

    let seen = assert_sink.lock().expect("lock").clone();
    assert_eq!(seen.len(), 1, "the assert adapter answers once: {seen:?}");
    assert_eq!(seen[0]["stage"], "assert", "{}", seen[0]);
    assert_eq!(seen[0]["function_point"], "fp_voltage", "{}", seen[0]);
    // The written script carries the adapter's line instead of a generated one.
    fn any_python_carries(dir: &std::path::Path, needle: &str) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return false;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if any_python_carries(&path, needle) {
                    return true;
                }
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("py") {
                if std::fs::read_to_string(&path)
                    .map(|text| text.contains(needle))
                    .unwrap_or(false)
                {
                    return true;
                }
            }
        }
        false
    }
    let carries = any_python_carries(&project_dir.join("scripts"), "http 适配器的断言")
        || any_python_carries(&repo_dir.join("target"), "http 适配器的断言");
    assert!(
        carries,
        "no generated script carries the adapter assertion: {}",
        authored.to_string().chars().take(500).collect::<String>()
    );

    // A finished execution hands the JUnit payload to the report adapter.
    let case_id = service
        .command_case(&project_id, "报告适配器", "exit 0")
        .await;
    let (status, adapter) = service
        .json(
            Method::PUT,
            &format!("{base}/workflow/stages/report/adapter"),
            Some(json!({ "kind": "http", "target": format!("{url}/report") })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{adapter}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], "pass", "{fired}");
    let reports = report_sink.lock().expect("lock").clone();
    assert_eq!(
        reports.len(),
        1,
        "the report adapter is called once: {reports:?}"
    );
    assert_eq!(reports[0]["stage"], "report", "{}", reports[0]);
    assert!(
        reports[0]["junit_xml"]
            .as_str()
            .unwrap_or("")
            .contains("tests="),
        "{}",
        reports[0]
    );
}

/// A report whose four columns read "6/6 passed" but are all skeletons must
/// carry an UNVERIFIED receipt through the real report route. This proves the
/// projection is wired into the response an agent reads — a unit test of
/// `build_report` alone cannot catch a route that drops the field.
#[tokio::test]
async fn a_report_route_carries_the_verification_receipt() {
    let service = Service::new("report-receipt");
    let project_id = project(&service).await;
    let prd_text = "# 需求\n\n## 功能\n- SomeCall 读取 signal_a。\n";
    let (status, parsed) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/prd-parse"),
            Some(json!({ "text": prd_text })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{parsed}");
    let run_id = parsed["data"]["run_id"]
        .as_str()
        .expect("run_id")
        .to_string();

    // Seed an execution payload where every case is a skeleton marked pass.
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project dir");
    let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
    let payload = json!({
        "stats": {
            "total": 6, "pass": 6, "skip": 6, "fail": 0, "error": 0,
            "cancelled": 0, "unavailable": 0, "duration_ms": 0,
        },
        "results": [],
    });
    crate::workflow::store::append_step(
        &conn,
        &run_id,
        "autotest_run_result",
        "execute",
        "ok",
        "6/6",
        Some(&payload),
    )
    .expect("seed step");

    let (status, reported) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/runs/{run_id}/report"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{reported}");
    let verification = &reported["data"]["verification"];
    assert_eq!(verification["verdict"], "UNVERIFIED", "{verification}");
    assert_eq!(verification["coverage"]["asserted"], 0, "{verification}");
    assert!(
        verification["snapshot_id"]
            .as_str()
            .unwrap_or("")
            .contains(&run_id),
        "snapshot id must be run-scoped: {verification}"
    );
}

/// Generated scripts carry a review annotation derived from `check_scripts`
/// itself — proven through the real script-author route, not a unit test. This
/// is "local artifact visibility": the file a human opens already says which
/// mechanical checks it passed, with no second rule source and no pytest mark
/// configuration required.
#[tokio::test]
async fn a_generated_script_carries_the_derived_review_annotation() {
    let service = Service::new("script-annotation");
    let project_id = project(&service).await;
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project");
    let repo_dir = service.state.paths().repo_dir.clone();
    std::fs::create_dir_all(repo_dir.join(".git")).expect("checkout marker");
    let run_id = {
        // prd-parse ensures the workflow tables and creates the run ledger row.
        let (status, parsed) = service
            .json(
                Method::POST,
                &format!("/api/projects/{project_id}/workflow/prd-parse"),
                Some(json!({ "text": "# 需求\n\n## 功能\n- SomeCall 读取 signal_a。\n" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{parsed}");
        parsed["data"]["run_id"]
            .as_str()
            .expect("run_id")
            .to_string()
    };

    let (status, authored) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/script-author"),
            Some(json!({
                "run_id": run_id,
                "sdk": "pytest",
                "check_vacuity": false,
                "cases": [{
                    "title": "电压正常",
                    "function_point": "fp_voltage",
                    "case_type": "正向",
                    "steps": ["1. 上电"],
                    "expected": "读数在 12±0.5"
                }]
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{authored}");

    fn any_python_carries(dir: &std::path::Path, needle: &str) -> bool {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return false;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if any_python_carries(&path, needle) {
                    return true;
                }
            } else if path.extension().and_then(|e| e.to_str()) == Some("py") {
                if std::fs::read_to_string(&path)
                    .map(|t| t.contains(needle))
                    .unwrap_or(false)
                {
                    return true;
                }
            }
        }
        false
    }
    assert!(
        any_python_carries(&repo_dir, "# 机械门禁："),
        "generated script must carry the derived review annotation"
    );
    // The author response still reports the same judgement the annotation came
    // from — the file and the response cannot disagree.
    assert!(
        authored["data"].get("consistency").is_some(),
        "author response must carry the check_scripts judgement: {authored}"
    );
}

/// Bounded property exploration must reach the case-design response as a
/// review-only proposal (never a generated case). Synthetic neutral clause:
/// a threshold in the contract, an expected code that must NOT be treated as
/// a threshold. Through the real route, so a dropped stats field is caught.
#[tokio::test]
async fn case_design_reports_review_only_property_probes() {
    let service = Service::new("property-probes");
    let project_id = project(&service).await;
    // Need a knowledge row so grounding has a clause to extract from.
    // Synthetic neutral clause with a unit-bearing threshold so grounding
    // extracts a real parameter (a bare "0～250" without a unit is treated as
    // no_hit by the extractor — that is expected, not a probe bug).
    let prd_text = "# 合成需求\n\n## 功能需求\n- SomeCall 读取 signal_a，电压不超过 250 V。\n";
    let (status, parsed) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/prd-parse"),
            Some(json!({ "text": prd_text })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{parsed}");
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
    let probes = &designed["data"]["property_probes"];
    assert!(
        probes.is_object(),
        "property_probes must be an object: {designed}"
    );
    // Every proposal is review-only; none is a generated case.
    let cases = designed["data"]["preview"]
        .as_array()
        .unwrap_or(&vec![])
        .clone();
    let case_text = serde_json::to_string(&cases).unwrap_or_default();
    for (_point, probe) in probes.as_object().unwrap() {
        for proposal in probe["proposals"].as_array().unwrap_or(&vec![]) {
            assert_eq!(proposal["review_only"], true, "{proposal}");
            assert_eq!(proposal["grounding"], "weak", "{proposal}");
            // A proposal's jittered value is not written into a generated case.
            let value = proposal["value"].as_str().unwrap_or("");
            if !value.is_empty() && value != "250" {
                assert!(
                    !case_text.contains(value),
                    "proposal leaked into cases: {value}"
                );
            }
        }
    }
    // Reproducibility: the seed is derived from the point name, so two designs
    // of the same project give identical proposals.
    let (_, again) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/workflow/case-design"),
            Some(json!({ "run_id": run_id })),
        )
        .await;
    assert_eq!(
        again["data"]["property_probes"], *probes,
        "probes must be reproducible"
    );
}

/// `--stdio-call` runs the same handlers as the loopback routes: the router is
/// exercised in process, so a forwarded call needs no bound port.
#[tokio::test]
async fn a_stdio_call_reaches_the_same_handlers_without_a_bound_port() {
    let service = Service::new("stdio-call");
    let created = crate::stdio_call::dispatch(
        &service.app.clone(),
        "POST",
        "/api/projects",
        Some(json!({ "name": "转发项目" })),
    )
    .await;
    assert_eq!(created["status"], 200, "{created}");
    let project_id = created["body"]["id"]
        .as_str()
        .expect("project id")
        .to_string();

    // A stage adapter save through the dispatch runs the engine's adapter
    // validation — the exact reason this handler stayed engine-side.
    let saved = crate::stdio_call::dispatch(
        &service.app.clone(),
        "PUT",
        &format!("/api/projects/{project_id}/workflow/stages/assert/adapter"),
        Some(json!({ "kind": "builtin" })),
    )
    .await;
    assert_eq!(saved["status"], 200, "{saved}");

    let missing = crate::stdio_call::dispatch(&service.app.clone(), "GET", "/api/nope", None).await;
    assert_eq!(missing["status"], 404);
    let _ = &service.state;
}

/// A retried run is no longer two identical twin rows: `attempt` from the retry
/// ledger (`execution_cases.attempt`) is on both the list and the detail read,
/// so the workbench can say "第 2 次尝试" instead of showing a duplicate.
#[tokio::test]
async fn a_retried_run_reports_its_attempt_on_list_and_detail() {
    let service = Service::new("attempt-visible");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let script_id = format!("script_{}", case_id.trim_start_matches("case_"));

    // max_attempts=2 on a failing command: both attempts run, the second one is
    // stamped attempt=2 in execution_cases.
    let (status, ran) = service
        .json(
            Method::POST,
            &format!("/api/projects/{project_id}/scripts/{script_id}/run?max_attempts=2"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ran}");
    assert_eq!(ran["attempts_used"], json!(2), "{ran}");
    assert_eq!(ran["final_status"], json!("fail"), "{ran}");
    let first_id = ran["attempts"][0]["execution_id"]
        .as_i64()
        .expect("first id");
    let second_id = ran["attempts"][1]["execution_id"]
        .as_i64()
        .expect("second id");
    assert!(second_id > first_id, "{ran}");

    let (status, listed) = service
        .json(
            Method::GET,
            &format!("/api/projects/{project_id}/executions"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let rows = listed["executions"].as_array().expect("executions array");
    let attempt_of = |id: i64| -> Option<i64> {
        rows.iter()
            .find(|row| row["id"].as_i64() == Some(id))
            .and_then(|row| row["attempt"].as_i64())
    };
    assert_eq!(attempt_of(first_id), Some(1), "{listed}");
    assert_eq!(attempt_of(second_id), Some(2), "{listed}");

    let (status, detail) = service
        .json(
            Method::GET,
            &format!("/api/projects/{project_id}/executions/{second_id}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["execution"]["attempt"], json!(2), "{detail}");
}

/// The case drawer's execution history says whether each run was triaged: the
/// same decision the executions list shows rides on the history row.
#[tokio::test]
async fn case_history_rows_carry_their_verdict() {
    let service = Service::new("case-history-verdict");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");
    let first = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(first["status"], json!("fail"), "{first}");
    let triaged_id = first["execution_id"].as_i64().expect("execution id");
    let second = fire_one_case(&service, &project_id, &case_id).await;
    let plain_id = second["execution_id"].as_i64().expect("execution id");

    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/executions/{triaged_id}/verdict"),
            Some(json!({ "kind": "environment", "note": "台架掉线" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    let (status, history) = service
        .json(
            Method::GET,
            &format!("{base}/cases/{case_id}/executions?limit=10"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{history}");
    let rows = history["history"].as_array().expect("history rows");
    assert_eq!(rows.len(), 2, "{history}");
    // Newest first: the untriaged rerun is row 0, the triaged one row 1.
    assert_eq!(rows[0]["execution_id"], json!(plain_id), "{history}");
    assert_eq!(rows[0]["verdict"], Value::Null, "{history}");
    assert_eq!(rows[1]["execution_id"], json!(triaged_id), "{history}");
    assert_eq!(
        rows[1]["verdict"]["kind"],
        json!("environment"),
        "{history}"
    );
    assert_eq!(rows[1]["verdict"]["note"], json!("台架掉线"), "{history}");
}

/// The case list row carries the newest run's result and that execution's
/// verdict kind: the list header counts "red and still unattributed" from it.
#[tokio::test]
async fn case_list_rows_report_last_result_and_verdict() {
    let service = Service::new("case-list-last-run");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");
    // A second case with no script at all: it never ran, which must read as
    // null rather than as an empty result.
    let (status, idle_created) = service
        .json(
            Method::POST,
            &format!("{base}/cases"),
            Some(json!({ "title": "从没跑过", "steps": "1. 等待", "expected": "无" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{idle_created}");
    let idle_id = idle_created["id"]
        .as_str()
        .expect("idle case id")
        .to_string();

    let plain = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(plain["status"], json!("fail"), "{plain}");
    let triaged = fire_one_case(&service, &project_id, &case_id).await;
    let triaged_id = triaged["execution_id"].as_i64().expect("execution id");
    let (status, saved) = service
        .json(
            Method::PUT,
            &format!("{base}/executions/{triaged_id}/verdict"),
            Some(json!({ "kind": "environment", "note": "台架掉线" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");

    let (status, listed) = service
        .json(Method::GET, &format!("{base}/cases"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let cases = listed["cases"].as_array().expect("case rows");
    let row = cases
        .iter()
        .find(|row| row["id"] == json!(case_id))
        .expect("the case");
    // The newest run decides — the triaged rerun, not the plain first one.
    assert_eq!(row["last_result"], json!("失败"), "{row}");
    assert_eq!(row["last_verdict_kind"], json!("environment"), "{row}");
    let idle = cases
        .iter()
        .find(|row| row["id"] == json!(idle_id))
        .expect("the case that never ran");
    assert_eq!(idle["last_result"], Value::Null, "{idle}");
    assert_eq!(idle["last_verdict_kind"], Value::Null, "{idle}");
}

/// A failed execution can be triaged: the decision is stored once per execution,
/// shows up on the list and the detail, can be replaced and cleared, and an
/// answer outside the vocabulary is refused instead of guessed.
#[tokio::test]
async fn a_failed_execution_can_be_triaged_and_the_decision_rides_list_and_detail() {
    let service = Service::new("failure-verdict");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], json!("fail"), "{fired}");
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let verdict_url = format!("{base}/executions/{execution_id}/verdict");

    // An answer nobody defined is a 400 with the choices in the message.
    let (status, bad) = service
        .json(Method::PUT, &verdict_url, Some(json!({ "kind": "flaky" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    assert!(
        bad["detail"].as_str().unwrap_or("").contains("product_bug"),
        "the refusal lists what is allowed: {bad}"
    );
    // So is a note that is a log dump rather than a sentence.
    let long_note = "x".repeat(autotest_db::verdicts::MAX_NOTE_CHARS + 1);
    let (status, bad) = service
        .json(
            Method::PUT,
            &verdict_url,
            Some(json!({ "kind": "product_bug", "note": long_note })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    // Nothing was stored by either refusal.
    let (_, untouched) = service
        .json(
            Method::GET,
            &format!("{base}/executions/{execution_id}"),
            None,
        )
        .await;
    assert_eq!(
        untouched["execution"]["verdict"],
        Value::Null,
        "{untouched}"
    );

    // Recording it: the answer comes back with the stored verdict.
    let (status, saved) = service
        .json(
            Method::PUT,
            &verdict_url,
            Some(json!({ "kind": "product_bug", "note": "上电后无响应" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["verdict"]["kind"], json!("product_bug"), "{saved}");
    assert_eq!(saved["verdict"]["note"], json!("上电后无响应"), "{saved}");

    let (status, detail) = service
        .json(
            Method::GET,
            &format!("{base}/executions/{execution_id}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(
        detail["execution"]["verdict"]["kind"],
        json!("product_bug"),
        "{detail}"
    );
    let (status, listed) = service
        .json(Method::GET, &format!("{base}/executions"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let row = listed["executions"]
        .as_array()
        .expect("executions")
        .iter()
        .find(|row| row["id"].as_i64() == Some(execution_id))
        .expect("the triaged row");
    assert_eq!(row["verdict"]["kind"], json!("product_bug"), "{listed}");
    assert_eq!(row["verdict"]["note"], json!("上电后无响应"), "{listed}");

    // Replacing the decision rewrites the same row: one verdict per execution.
    let (status, replaced) = service
        .json(
            Method::PUT,
            &verdict_url,
            Some(json!({ "kind": "environment", "note": "" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{replaced}");
    assert_eq!(
        replaced["verdict"]["kind"],
        json!("environment"),
        "{replaced}"
    );
    let stored: i64 = {
        let db_path = service.state.paths().project_db(&project_id).expect("db");
        let conn = rusqlite::Connection::open(&db_path).expect("open");
        conn.query_row("SELECT COUNT(*) FROM execution_verdicts", [], |row| {
            row.get(0)
        })
        .expect("count")
    };
    assert_eq!(stored, 1, "a second decision replaces the first");

    // An empty kind clears it — 撤销归因 is the same route.
    let (status, cleared) = service
        .json(Method::PUT, &verdict_url, Some(json!({ "kind": "" })))
        .await;
    assert_eq!(status, StatusCode::OK, "{cleared}");
    assert_eq!(cleared["verdict"], Value::Null, "{cleared}");
    let (_, after) = service
        .json(
            Method::GET,
            &format!("{base}/executions/{execution_id}"),
            None,
        )
        .await;
    assert_eq!(after["execution"]["verdict"], Value::Null, "{after}");

    // An execution that does not exist is a 404, not a silently stored verdict.
    let (status, missing) = service
        .json(
            Method::PUT,
            &format!("{base}/executions/99999/verdict"),
            Some(json!({ "kind": "product_bug" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{missing}");
}

/// 「这是产品缺陷」之后要能真开一张缺陷单：接口拒绝别的结论，第二次问回同一张单，
/// 单子挂在这条执行的归因上，并且从缺陷页（项目缺陷列表）看得见 —— 这张单背后没有
/// 工作流运行，靠 `execution:` 前缀才不会被项目门槛挡住。
#[tokio::test]
async fn a_product_bug_verdict_can_become_a_defect_ticket() {
    let service = Service::new("verdict-defect");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    assert_eq!(fired["status"], json!("fail"), "{fired}");
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let verdict_url = format!("{base}/executions/{execution_id}/verdict");
    let defect_url = format!("{base}/executions/{execution_id}/defect");

    // 还没归因：不替人猜。
    let (status, refused) = service
        .json(Method::POST, &defect_url, Some(json!({})))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    // 归成了别的结论，也不行。
    let (status, other) = service
        .json(
            Method::PUT,
            &verdict_url,
            Some(json!({ "kind": "environment" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{other}");
    let (status, refused) = service
        .json(Method::POST, &defect_url, Some(json!({})))
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");

    // 归成产品缺陷：开单，并把单号挂在归因上。
    let (status, decided) = service
        .json(
            Method::PUT,
            &verdict_url,
            Some(json!({ "kind": "product_bug", "note": "上电后无响应" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{decided}");
    let (status, filed) = service
        .json(
            Method::POST,
            &defect_url,
            Some(json!({ "severity": "major" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{filed}");
    let bug_id = filed["bug_id"].as_str().expect("bug id").to_string();
    assert_eq!(filed["created"], json!(true), "{filed}");

    let (status, detail) = service
        .json(
            Method::GET,
            &format!("{base}/executions/{execution_id}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(
        detail["execution"]["verdict"]["defect_id"],
        json!(bug_id),
        "{detail}"
    );

    // 缺陷页的读通道里看得见它，复现指向这条执行。
    let (status, bugs) = service
        .json(Method::GET, &format!("{base}/workflow/bugs?limit=50"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{bugs}");
    let bug = bugs["data"]["bugs"]
        .as_array()
        .expect("bugs")
        .iter()
        .find(|bug| bug["id"] == json!(bug_id))
        .unwrap_or_else(|| panic!("the filed ticket is missing: {bugs}"));
    assert_eq!(bug["repro"], json!(execution_id.to_string()), "{bugs}");
    assert!(
        bug["title"].as_str().unwrap_or("").ends_with("失败"),
        "{bugs}"
    );

    // 再点一次：同一张单，不重复记。
    let (status, again) = service
        .json(Method::POST, &defect_url, Some(json!({})))
        .await;
    assert_eq!(status, StatusCode::OK, "{again}");
    assert_eq!(again["bug_id"], json!(bug_id), "{again}");
    assert_eq!(again["created"], json!(false), "{again}");

    // 不存在的执行是 404，不是悄悄建一张单。
    let (status, missing) = service
        .json(
            Method::POST,
            &format!("{base}/executions/99999/defect"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{missing}");
}

/// Two executions can be compared by their case results; the route that feeds
/// the view is the engine's counterpart of the host's `autotest.executions.cases`.
#[tokio::test]
async fn case_results_of_one_execution_are_readable_for_comparison() {
    let service = Service::new("execution-cases");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");
    let fired = fire_one_case(&service, &project_id, &case_id).await;
    let execution_id = fired["execution_id"].as_i64().expect("execution id");
    let (status, cases) = service
        .json(
            Method::GET,
            &format!("{base}/executions/{execution_id}/cases"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{cases}");
    assert_eq!(cases["execution_id"], json!(execution_id), "{cases}");
    let rows = cases["cases"].as_array().expect("cases");
    assert_eq!(rows.len(), 1, "{cases}");
    assert_eq!(rows[0]["case_id"], json!(case_id), "{cases}");
    assert!(rows[0].get("result").is_some(), "{cases}");

    // An execution that does not exist is a 404, not an empty comparison.
    let (status, missing) = service
        .json(Method::GET, &format!("{base}/executions/99999/cases"), None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{missing}");
}

/// A case run can carry a retry budget, the same `workflow::retry` loop a plan
/// fire uses: with `?max_attempts=2` a failing script runs twice and the last
/// attempt comes back labelled; without the parameter nothing changed.
#[tokio::test]
async fn a_case_run_can_budget_retries_and_reports_the_attempt() {
    let service = Service::new("case-retry-budget");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "非零退出码算失败", "exit 3")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, ran) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run?max_attempts=2"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{ran}");
    assert_eq!(ran["status"], json!("fail"), "{ran}");
    assert_eq!(ran["max_attempts"], json!(2), "{ran}");
    assert_eq!(ran["runs"][0]["attempt"], json!(2), "{ran}");
    assert_eq!(ran["runs"][0]["attempts_used"], json!(2), "{ran}");

    let (status, listed) = service
        .json(Method::GET, &format!("{base}/executions"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    let mut attempts: Vec<i64> = listed["executions"]
        .as_array()
        .expect("executions")
        .iter()
        .filter_map(|row| row["attempt"].as_i64())
        .collect();
    attempts.sort_unstable();
    assert_eq!(attempts, vec![1, 2], "{listed}");

    // No parameter: one run, no attempt field on the run item.
    let (status, plain) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{plain}");
    assert_eq!(plain["max_attempts"], json!(1), "{plain}");
    assert!(plain["runs"][0].get("attempt").is_none(), "{plain}");
}

/// Flaky report names the case, not just its id: a case that passes once and
/// fails once shows up in `/workflow/flaky` with the title a reader can act on.
#[tokio::test]
async fn the_flaky_report_names_the_case_it_flags() {
    let service = Service::new("flaky-title");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "掉线后重连失败", "exit 0")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, first) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["status"], json!("pass"), "{first}");

    // Same case, now red: the script's command flips to a non-zero exit.
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project dir");
    let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
    let (script_id, script_path): (String, String) = conn
        .query_row(
            "SELECT id, filepath FROM scripts WHERE case_id = ?1",
            [&case_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("script row");
    conn.execute(
        "UPDATE scripts SET content = 'exit 3' WHERE id = ?1",
        [&script_id],
    )
    .expect("script content");
    std::fs::write(&script_path, "exit 3").expect("script file");
    drop(conn);

    let (status, second) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["status"], json!("fail"), "{second}");

    let (status, flaky) = service
        .json(Method::GET, &format!("{base}/workflow/flaky"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{flaky}");
    let cases = flaky["data"]["cases"].as_array().expect("cases");
    let entry = cases
        .iter()
        .find(|case| case["case_id"] == json!(case_id))
        .unwrap_or_else(|| panic!("case missing from flaky report: {flaky}"));
    assert_eq!(entry["case_title"], json!("掉线后重连失败"), "{entry}");
    let verdicts: Vec<&str> = entry["runs"]
        .as_array()
        .expect("runs")
        .iter()
        .filter_map(|run| run["verdict"].as_str())
        .collect();
    assert!(
        verdicts.contains(&"pass") && verdicts.contains(&"fail"),
        "{entry}"
    );
}

/// Triage reads back into the flaky rule: the pass/fail pair that puts a case on
/// the list stops doing so once the red is filed as 环境问题 or 非缺陷 — and the
/// report names those two kinds so the page can explain the same rule.
#[tokio::test]
async fn a_bench_attributed_failure_takes_the_case_off_the_flaky_list() {
    let service = Service::new("flaky-dismiss");
    let project_id = project(&service).await;
    let case_id = service
        .command_case(&project_id, "台架掉线后重连", "exit 0")
        .await;
    let base = format!("/api/projects/{project_id}");

    let (status, first) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first["status"], json!("pass"), "{first}");

    // Same case, now red: the script's command flips to a non-zero exit.
    let project_dir = service
        .state
        .paths()
        .project_dir(&project_id)
        .expect("project dir");
    let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
    let (script_id, script_path): (String, String) = conn
        .query_row(
            "SELECT id, filepath FROM scripts WHERE case_id = ?1",
            [&case_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("script row");
    conn.execute(
        "UPDATE scripts SET content = 'exit 3' WHERE id = ?1",
        [&script_id],
    )
    .expect("script content");
    std::fs::write(&script_path, "exit 3").expect("script file");
    drop(conn);

    let (status, second) = service
        .json(
            Method::POST,
            &format!("{base}/cases/{case_id}/run"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    assert_eq!(second["status"], json!("fail"), "{second}");
    let failed_id = second["runs"][0]["execution_id"]
        .as_i64()
        .expect("execution id");
    let verdict_url = format!("{base}/executions/{failed_id}/verdict");

    let (status, report) = service
        .json(Method::GET, &format!("{base}/workflow/flaky"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    assert_eq!(
        report["data"]["rules"]["dismissive_kinds"],
        json!(["environment", "not_a_defect"]),
        "{report}"
    );
    assert_eq!(report["data"]["total"], json!(1), "{report}");

    for kind in ["environment", "not_a_defect"] {
        let (status, saved) = service
            .json(
                Method::PUT,
                &verdict_url,
                Some(json!({ "kind": kind, "note": "台架掉线" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{saved}");
        let (_, after) = service
            .json(Method::GET, &format!("{base}/workflow/flaky"), None)
            .await;
        assert_eq!(
            after["data"]["total"],
            json!(0),
            "a {kind} red is explained away, not flaky: {after}"
        );

        // The case's own problem brings it back — and the entry says so.
        let (status, product) = service
            .json(
                Method::PUT,
                &verdict_url,
                Some(json!({ "kind": "product_bug", "note": "" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{product}");
        let (_, back) = service
            .json(Method::GET, &format!("{base}/workflow/flaky"), None)
            .await;
        assert_eq!(back["data"]["total"], json!(1), "{back}");
        let entry = &back["data"]["cases"][0];
        assert_eq!(entry["case_id"], json!(case_id), "{back}");
        assert_eq!(entry["last_failure_verdict"], json!("product_bug"));
        assert_eq!(entry["dismissed_failures"], json!(0), "{back}");
    }
}
