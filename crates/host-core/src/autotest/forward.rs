//! Forwarding to the engine for the calls that still need engine-side state.
//!
//! ADR 0413 step D4: a handful of writes and checks stayed engine-side — static
//! script checks (`basedpyright`/pytest discovery), prompt overrides (the
//! built-in prompt files live under the engine's service root), stage adapters
//! (the engine's adapter validation). Instead of copying that logic the host
//! spawns the engine once per call with `--stdio-call`, hands it one
//! HTTP-shaped request (the route that already exists) and reads one JSON
//! answer. Nothing stays resident, no port is bound, and the call runs the same
//! handler the loopback route runs.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde_json::{json, Value};

use super::paths;
use super::read::ReadError;

#[cfg(windows)]
const ENGINE_NAME: &str = "pi-autotest.exe";
#[cfg(not(windows))]
const ENGINE_NAME: &str = "pi-autotest";

/// Where the engine binary is: an explicit override, the host binary's own
/// directory (development: both live in `target/<profile>`), or the packaged
/// layout `<resources>/autotest/pi-autotest` beside `<resources>/bin/host-core`.
fn engine_binary() -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os("PI_AUTOTEST_ENGINE") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let sibling = dir.join(ENGINE_NAME);
    if sibling.is_file() {
        return Some(sibling);
    }
    let packaged = dir.parent()?.join("autotest").join(ENGINE_NAME);
    if packaged.is_file() {
        return Some(packaged);
    }
    None
}

/// Percent-encode one path segment so an id with a slash or a space cannot
/// change which route the request lands on.
fn segment(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Turn the engine's `{status, body}` answer into the host result, keeping the
/// engine's `detail` text so the page shows the same message it showed before.
fn interpret(status: u16, body: Value) -> Result<Value, ReadError> {
    if status >= 400 {
        let detail = body
            .get("detail")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("引擎调用失败（HTTP {status}）"));
        return Err(match status {
            404 => ReadError::NotFound(detail),
            400 | 409 | 422 => ReadError::Invalid(detail),
            _ => ReadError::Internal(detail),
        });
    }
    if status == 0 {
        return Err(ReadError::Internal("引擎没有返回状态".to_string()));
    }
    Ok(body)
}

/// Call an engine route through `--stdio-call`.
pub async fn call(
    data_dir: &Path,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, ReadError> {
    let Some(binary) = engine_binary() else {
        return Err(ReadError::Internal(
            "autotest 引擎可执行文件不存在".to_string(),
        ));
    };
    let mut request = json!({ "method": method, "path": path });
    if let Some(body) = body {
        request["body"] = body.clone();
    }
    let mut command = tokio::process::Command::new(&binary);
    command
        .arg("--stdio-call")
        .current_dir(binary.parent().unwrap_or_else(|| Path::new(".")))
        .env("AUTOTEST_DATA_DIR", data_dir)
        .env("AUTOTEST_REPO_DIR", paths::repo_dir(data_dir))
        .env(
            "AUTOTEST_SETTINGS_FILE",
            data_dir.join("autotest").join("platform-settings.json"),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| ReadError::Internal(format!("启动 autotest 引擎失败: {error}")))?;
    {
        use tokio::io::AsyncWriteExt;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| ReadError::Internal("引擎 stdin 不可用".to_string()))?;
        stdin
            .write_all(request.to_string().as_bytes())
            .await
            .map_err(|error| ReadError::Internal(format!("写入引擎请求失败: {error}")))?;
        // Dropping the handle closes the pipe; the engine reads to EOF.
    }
    let output = child
        .wait_with_output()
        .await
        .map_err(|error| ReadError::Internal(format!("等待引擎返回失败: {error}")))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .rev()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("");
    if line.is_empty() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail = stderr
            .lines()
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        return Err(ReadError::Internal(format!(
            "引擎没有输出（退出码 {:?}）：{tail}",
            output.status.code()
        )));
    }
    let answer: Value = serde_json::from_str(line)
        .map_err(|error| ReadError::Internal(format!("引擎输出不是 JSON: {error}")))?;
    let status = answer.get("status").and_then(Value::as_u64).unwrap_or(0) as u16;
    let body = answer.get("body").cloned().unwrap_or(Value::Null);
    interpret(status, body)
}

/// `POST /api/projects/{project_id}/scripts/{script_id}/check`
pub async fn script_check(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/scripts/{}/check",
        segment(project_id),
        segment(script_id)
    );
    call(data_dir, "POST", &path, None).await
}

/// `POST /api/projects/{project_id}/scripts/{script_id}/gate`
pub async fn script_gate(
    data_dir: &Path,
    project_id: &str,
    script_id: &str,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/scripts/{}/gate",
        segment(project_id),
        segment(script_id)
    );
    call(data_dir, "POST", &path, None).await
}

/// `PUT /api/projects/{project_id}/workflow/prompts/{stage}`
pub async fn prompt_save(
    data_dir: &Path,
    project_id: &str,
    stage: &str,
    body: Option<&str>,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/prompts/{}",
        segment(project_id),
        segment(stage)
    );
    let payload = json!({ "body": body });
    call(data_dir, "PUT", &path, Some(&payload)).await
}

/// `PUT /api/projects/{project_id}/workflow/stages/{stage}/adapter`
pub async fn stage_adapter(
    data_dir: &Path,
    project_id: &str,
    stage: &str,
    adapter: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/stages/{}/adapter",
        segment(project_id),
        segment(stage)
    );
    call(data_dir, "PUT", &path, Some(adapter)).await
}

/// `PUT /api/projects/{project_id}/workflow/stages/{stage}/manual`
pub async fn stage_manual(
    data_dir: &Path,
    project_id: &str,
    stage: &str,
    payload: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/stages/{}/manual",
        segment(project_id),
        segment(stage)
    );
    let body = json!({ "payload": payload });
    call(data_dir, "PUT", &path, Some(&body)).await
}

/// `POST /api/projects/{project_id}/workflow/{slug}` — the generation steps
/// (`prd-parse`, `case-design`, `case-review`, `script-author`, `log-analyze`).
/// The engine still owns these: they call models through the engine's agent
/// bridge and their prompts live under the engine's service root. Forwarding
/// keeps the request body verbatim so the caller sees the engine's own answer.
pub async fn workflow_post(
    data_dir: &Path,
    project_id: &str,
    slug: &str,
    body: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/{}",
        segment(project_id),
        segment(slug)
    );
    call(data_dir, "POST", &path, Some(body)).await
}

/// `PUT /api/projects/{project_id}/workflow/dut-contract`
pub async fn dut_contract_save(
    data_dir: &Path,
    project_id: &str,
    body: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/dut-contract",
        segment(project_id)
    );
    call(data_dir, "PUT", &path, Some(body)).await
}

/// `POST /api/projects/{project_id}/workflow/runs/{run_id}/execute`
pub async fn run_execute(
    data_dir: &Path,
    project_id: &str,
    run_id: &str,
    body: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/runs/{}/execute",
        segment(project_id),
        segment(run_id)
    );
    call(data_dir, "POST", &path, Some(body)).await
}

/// `POST /api/projects/{project_id}/workflow/runs/{run_id}/report`
pub async fn run_report(
    data_dir: &Path,
    project_id: &str,
    run_id: &str,
    body: &Value,
) -> Result<Value, ReadError> {
    let path = format!(
        "/api/projects/{}/workflow/runs/{}/report",
        segment(project_id),
        segment(run_id)
    );
    call(data_dir, "POST", &path, Some(body)).await
}

/// `GET /api/framework/repo/conflicts` — the framework checkout's pending
/// divergence; not project-scoped.
pub async fn repo_conflicts(data_dir: &Path) -> Result<Value, ReadError> {
    call(data_dir, "GET", "/api/framework/repo/conflicts", None).await
}

/// `POST /api/framework/repo/merge`
pub async fn repo_merge(data_dir: &Path, body: &Value) -> Result<Value, ReadError> {
    call(data_dir, "POST", "/api/framework/repo/merge", Some(body)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_cannot_add_a_path_segment() {
        assert_eq!(segment("proj_1"), "proj_1");
        assert_eq!(segment("a/b"), "a%2Fb");
        assert_eq!(segment("x y"), "x%20y");
    }

    #[test]
    fn the_engine_status_becomes_the_host_error_kind() {
        let not_found = interpret(404, json!({ "detail": "脚本不存在" })).unwrap_err();
        assert!(matches!(not_found, ReadError::NotFound(ref text) if text == "脚本不存在"));
        let invalid = interpret(400, json!({ "detail": "非法" })).unwrap_err();
        assert!(matches!(invalid, ReadError::Invalid(_)));
        let internal = interpret(500, json!({ "detail": "炸了" })).unwrap_err();
        assert!(matches!(internal, ReadError::Internal(_)));
        let ok = interpret(200, json!({ "ok": true, "summary": "好" })).unwrap();
        assert_eq!(ok["summary"], "好");
    }
}
