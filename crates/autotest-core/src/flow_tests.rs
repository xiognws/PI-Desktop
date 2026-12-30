//! One user path through the HTTP surface, route by route.
//!
//! `exec_tests.rs` proves the runner; this file proves the routes the plan page
//! calls, with the real router and real project databases but no bound port:
//! project → bench resource → lease conflict → case → command script → plan →
//! manual fire → execution row → JUnit → flaky report → leases back to free.
//!
//! Each test owns a scratch directory under the platform temp dir and removes
//! it on drop, so it never touches the user's data directory.

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, Method, Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::config::Paths;
use crate::state::AppState;

struct Service {
    dir: PathBuf,
    state: Arc<AppState>,
    app: Router,
}

impl Service {
    fn new(tag: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "autotest-flow-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let workspace = dir.join("workspace");
        std::fs::create_dir_all(&workspace).expect("scratch workspace");
        let paths = Paths {
            workspace: workspace.clone(),
            platform_db: dir.join("platform.db"),
            settings_file: dir.join("settings.json"),
            service_root: dir.to_path_buf(),
            port: 0,
            repo_dir: dir.join("AutoTest"),
            data_dir: dir.to_path_buf(),
            target_workspace: dir.join("AutoTest").join("autotest-data").join("projects"),
            target_platform_db: dir
                .join("AutoTest")
                .join("autotest-data")
                .join("platform.db"),
            legacy_workspace: workspace,
            legacy_platform_db: dir.join("autotest").join("platform.db"),
            repo_ready: false,
        };
        crate::db::ensure_platform_db(&paths.platform_db).expect("platform db");
        let state = AppState::new(paths);
        let app = crate::api::build(Arc::clone(&state));
        Self { dir, state, app }
    }

    async fn json(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let (status, text) = self.raw(method, uri, body).await;
        let parsed = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("{uri}: not JSON ({error}): {text}"));
        (status, parsed)
    }

    async fn raw(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, String) {
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(value) => {
                request = request.header(header::CONTENT_TYPE, "application/json");
                Body::from(value.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .app
            .clone()
            .oneshot(request.body(body).expect("request"))
            .await
            .expect("router response");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body");
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    /// Register a case with one command script, the way a fresh project looks
    /// after a command-language script has been written for it.
    async fn command_case(&self, project_id: &str, title: &str, command: &str) -> String {
        let (status, created) = self
            .json(
                Method::POST,
                &format!("/api/projects/{project_id}/cases"),
                Some(json!({ "title": title, "steps": "1. 执行命令", "expected": "退出码 0" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{created}");
        let case_id = created["id"].as_str().expect("case id").to_string();

        // `POST /scripts` would answer 409 REPO_MISSING on a checkout-less
        // workspace; the fixture writes the file and its row directly.
        let project_dir = self.state.paths().project_dir(project_id).expect("project");
        let script_dir = project_dir.join("scripts");
        std::fs::create_dir_all(&script_dir).expect("scripts dir");
        let script_path = script_dir.join("cmd_case.txt");
        std::fs::write(&script_path, command).expect("script file");
        let conn = crate::db::open(&project_dir.join("data.db")).expect("project db");
        conn.execute(
            "INSERT INTO scripts (id, case_id, name, language, status, filepath, content) \
             VALUES (?1, ?2, ?3, 'command', '就绪', ?4, ?5)",
            (
                format!("script_{}", case_id.trim_start_matches("case_")),
                case_id.clone(),
                "cmd_case.txt",
                script_path.to_string_lossy().to_string(),
                command,
            ),
        )
        .expect("script row");
        case_id
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn project(service: &Service) -> String {
    let (status, created) = service
        .json(
            Method::POST,
            "/api/projects",
            Some(json!({ "name": "命令与计划走查" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{created}");
    created["id"].as_str().expect("project id").to_string()
}

/// Build a fresh plan over one case and fire it by hand; a new plan id keeps
/// each fire out of the previous one's minute slot.
async fn fire_one_case(service: &Service, project_id: &str, case_id: &str) -> Value {
    let base = format!("/api/projects/{project_id}");
    let (status, plan) = service
        .json(
            Method::POST,
            &format!("{base}/plans"),
            Some(json!({
                "name": "适配器计划",
                "cron": "0 3 * * *",
                "case_ids": [case_id],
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
    fire["data"]["executions"][0].clone()
}

fn case_row(db_path: &std::path::Path, execution_id: i64) -> (String, String) {
    let conn = crate::db::open(db_path).expect("project db");
    conn.query_row(
        "SELECT result, COALESCE(error_message, '') FROM execution_cases \
         WHERE execution_id = ?1 ORDER BY id DESC LIMIT 1",
        [execution_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .expect("execution_cases row")
}

/// `case.end.failure` as the execution detail page reads it. A passing run that
/// carries the adapter's informational message here is what painted a red
/// "失败原因" bar under a green execution.
fn case_end_failure(db_path: &std::path::Path, execution_id: i64) -> Option<String> {
    let conn = crate::db::open(db_path).expect("project db");
    let payload: String = conn
        .query_row(
            "SELECT payload FROM execution_events \
             WHERE execution_id = ?1 AND type = 'case.end' ORDER BY seq DESC LIMIT 1",
            [execution_id],
            |row| row.get(0),
        )
        .expect("case.end event");
    let event: Value = serde_json::from_str(&payload).expect("case.end payload");
    event
        .get("failure")
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn which_python() -> Option<PathBuf> {
    let candidates = ["AUTOTEST_PYTHON", "PATH"];
    let _ = candidates;
    for name in ["python", "python3"] {
        let path = PathBuf::from(name);
        if !crate::exec::doctor(&path).version.is_empty() {
            return Some(path);
        }
    }
    None
}

// ---- human edits: prompts, cases, scripts --------------------------------

async fn step_http(axum::Json(body): axum::Json<Value>) -> axum::Json<Value> {
    let name = body["script"]["name"].as_str().unwrap_or("?");
    axum::Json(json!({ "status": "pass", "message": format!("http 适配器看到脚本 {name}") }))
}

async fn step_mcp(axum::Json(body): axum::Json<Value>) -> axum::Json<Value> {
    let id = body.get("id").cloned().unwrap_or(json!(1));
    match body["method"].as_str().unwrap_or("") {
        "initialize" => axum::Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "serverInfo": { "name": "bench", "version": "0" }
            }
        })),
        "tools/call" => {
            let tool = body["params"]["name"].as_str().unwrap_or("");
            axum::Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "structuredContent": {
                        "status": "fail",
                        "message": format!("mcp 工具 {tool} 判定失败")
                    }
                }
            }))
        }
        _ => axum::Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": "method not found" }
        })),
    }
}

mod suite_1;

mod suite_2;

mod suite_3;
