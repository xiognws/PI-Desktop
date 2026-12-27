//! Stage adapters: let a project plug its own implementation into one step.
//!
//! Three steps in the workbench do real work on their own — generating the
//! contract assertions, running a script, and exporting after a run. When the
//! built-in way does not fit the test item at hand, a project can take that one
//! step over, in either of two ways:
//!
//! * `command` — run a program of yours. The step's input arrives as JSON on
//!   stdin, the result is read back as JSON from stdout. A non-zero exit or an
//!   unparsable body is a failure that names the reason; it is never a pass.
//! * `manual` — you supply the step's result yourself through the API/UI, and
//!   the built-in implementation is skipped for that step.
//!
//! `builtin` is the default and what an absent row means. Choices are per
//! project, opt-in, and stored next to the project's own data — never global.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};

/// The steps that can be taken over, with the contract their adapter must meet.
pub const STAGES: [(&str, &str, &str); 3] = [
    (
        "assert",
        "契约断言生成",
        "输入：用例与契约条目；输出：{\"assertions\": [\"...\"]}",
    ),
    (
        "exec",
        "脚本执行",
        "输入：脚本与用例；输出：{\"status\": \"pass|fail|skip|unavailable\", \"message\": \"...\"}",
    ),
    (
        "report",
        "执行后导出",
        "输入：execution_id、JUnit XML 与用例结果；输出：任意 JSON",
    ),
];

const VERDICTS: [&str; 4] = ["pass", "fail", "skip", "unavailable"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Builtin,
    Command,
    Http,
    Mcp,
    Manual,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Builtin => "builtin",
            Kind::Command => "command",
            Kind::Http => "http",
            Kind::Mcp => "mcp",
            Kind::Manual => "manual",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "builtin" => Some(Kind::Builtin),
            "command" => Some(Kind::Command),
            "http" => Some(Kind::Http),
            "mcp" => Some(Kind::Mcp),
            "manual" => Some(Kind::Manual),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Spec {
    pub stage: String,
    pub kind: Kind,
    pub target: String,
    pub args: Vec<String>,
    pub timeout_s: f64,
}

impl Spec {
    fn builtin(stage: &str) -> Self {
        Self {
            stage: stage.to_string(),
            kind: Kind::Builtin,
            target: String::new(),
            args: Vec::new(),
            timeout_s: 120.0,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "stage": self.stage,
            "kind": self.kind.as_str(),
            "target": self.target,
            "args": self.args,
            "timeout_s": self.timeout_s,
        })
    }
}

fn known_stage(stage: &str) -> ApiResult<&'static str> {
    STAGES
        .iter()
        .find(|(name, _, _)| *name == stage)
        .map(|(_, label, _)| *label)
        .ok_or_else(|| ApiError::not_found(format!("未知阶段: {stage}")))
}

/// Create the two tables if this project database is older than them.
pub fn ensure_tables(conn: &Connection) -> ApiResult<()> {
    conn.execute_batch(crate::schema::STAGE_ADAPTER_SCHEMA)?;
    Ok(())
}

/// What the stage runs today. A stage with no row runs the built-in code.
pub fn spec(conn: &Connection, stage: &str) -> ApiResult<Spec> {
    known_stage(stage)?;
    ensure_tables(conn)?;
    let row: Option<(String, String, String, f64)> = conn
        .query_row(
            "SELECT kind, target, args, timeout_s FROM stage_adapters WHERE stage = ?1",
            [stage],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .ok();
    let Some((kind, target, args, timeout_s)) = row else {
        return Ok(Spec::builtin(stage));
    };
    Ok(Spec {
        stage: stage.to_string(),
        kind: Kind::parse(&kind).unwrap_or(Kind::Builtin),
        target,
        args: json_args(&args),
        timeout_s,
    })
}

fn json_args(text: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(text).unwrap_or_default()
}

/// `PUT …/stages/:stage/adapter`. `kind = builtin` clears the row.
pub fn set(conn: &Connection, stage: &str, body: &Value) -> ApiResult<Spec> {
    let label = known_stage(stage)?;
    ensure_tables(conn)?;
    let kind_text = body
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("builtin")
        .trim()
        .to_lowercase();
    let Some(kind) = Kind::parse(&kind_text) else {
        return Err(ApiError::bad_request(format!(
            "kind 只能是 builtin / command / manual，收到 {kind_text}"
        )));
    };
    let target = body
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let args: Vec<String> = body
        .get("args")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let timeout_s = body
        .get("timeout_s")
        .and_then(Value::as_f64)
        .unwrap_or(120.0)
        .clamp(1.0, 3600.0);
    if kind == Kind::Command && target.is_empty() {
        return Err(ApiError::bad_request(format!(
            "「{label}」用 command 适配器时必须给 target（要执行的命令）"
        )));
    }
    if kind == Kind::Http && !target.starts_with("http://") {
        return Err(ApiError::bad_request(format!(
            "「{label}」用 http 适配器时 target 必须是 http:// 地址（https 请用命令通道转发）"
        )));
    }
    if kind == Kind::Mcp {
        if !target.starts_with("http://") {
            return Err(ApiError::bad_request(format!(
                "「{label}」用 mcp 适配器时 target 必须是 MCP 服务地址（http://…）"
            )));
        }
        if args
            .first()
            .map(|tool| tool.trim().is_empty())
            .unwrap_or(true)
        {
            return Err(ApiError::bad_request(format!(
                "「{label}」用 mcp 适配器时 args[0] 必须是 MCP 工具名"
            )));
        }
    }
    if kind == Kind::Builtin {
        conn.execute("DELETE FROM stage_adapters WHERE stage = ?1", [stage])?;
    } else {
        conn.execute(
            "INSERT INTO stage_adapters (stage, kind, target, args, timeout_s, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(stage) DO UPDATE SET kind = excluded.kind, target = excluded.target, \
             args = excluded.args, timeout_s = excluded.timeout_s, updated_at = excluded.updated_at",
            rusqlite::params![
                stage,
                kind.as_str(),
                target,
                json!(args).to_string(),
                timeout_s,
                now_stamp(),
            ],
        )?;
    }
    spec(conn, stage)
}

pub fn manual(conn: &Connection, stage: &str) -> ApiResult<Option<Value>> {
    known_stage(stage)?;
    ensure_tables(conn)?;
    let payload: Option<String> = conn
        .query_row(
            "SELECT payload FROM stage_manual WHERE stage = ?1",
            [stage],
            |row| row.get(0),
        )
        .ok();
    Ok(payload.and_then(|text| serde_json::from_str::<Value>(&text).ok()))
}

/// `PUT …/stages/:stage/manual`. `null` clears the stored result.
pub fn set_manual(conn: &Connection, stage: &str, payload: Option<&Value>) -> ApiResult<Value> {
    let label = known_stage(stage)?;
    ensure_tables(conn)?;
    let Some(payload) = payload.filter(|value| !value.is_null()) else {
        conn.execute("DELETE FROM stage_manual WHERE stage = ?1", [stage])?;
        return Ok(json!({ "stage": stage, "cleared": true }));
    };
    validate_manual(stage, label, payload)?;
    conn.execute(
        "INSERT INTO stage_manual (stage, payload, updated_at) VALUES (?1, ?2, ?3) \
         ON CONFLICT(stage) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at",
        rusqlite::params![stage, payload.to_string(), now_stamp()],
    )?;
    Ok(json!({ "stage": stage, "cleared": false, "payload": payload }))
}

/// What a stage accepts as a hand-supplied result. Checked on the way in so a
/// typo is a 400 here rather than a wrong verdict in a later run.
fn validate_manual(stage: &str, label: &str, payload: &Value) -> ApiResult<()> {
    let Some(object) = payload.as_object() else {
        return Err(ApiError::bad_request(format!(
            "「{label}」的手工结果必须是一个 JSON 对象"
        )));
    };
    match stage {
        "exec" => {
            let single = object.get("status").is_some();
            let keyed = object.get("results").and_then(Value::as_object).is_some();
            if !single && !keyed {
                return Err(ApiError::bad_request(
                    "exec 的手工结果需要 status（pass/fail/skip/unavailable）或 results 表",
                ));
            }
            if single {
                check_verdict(object.get("status"), object.get("message"))?;
            }
            if let Some(results) = object.get("results").and_then(Value::as_object) {
                for (key, entry) in results {
                    let Some(entry) = entry.as_object() else {
                        return Err(ApiError::bad_request(format!("results.{key} 必须是对象")));
                    };
                    check_verdict(entry.get("status"), entry.get("message"))?;
                }
            }
        }
        "assert" => {
            let list = object.get("assertions").and_then(Value::as_array);
            let keyed = object.get("by_title").and_then(Value::as_object);
            if list.is_none() && keyed.is_none() {
                return Err(ApiError::bad_request(
                    "assert 的手工结果需要 assertions（字符串数组）或 by_title 表",
                ));
            }
            if let Some(list) = list {
                check_assertion_lines(list)?;
            }
            if let Some(map) = keyed {
                for (title, entry) in map {
                    let Some(list) = entry.as_array() else {
                        return Err(ApiError::bad_request(format!(
                            "by_title.{title} 必须是字符串数组"
                        )));
                    };
                    check_assertion_lines(list)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn check_verdict(status: Option<&Value>, message: Option<&Value>) -> ApiResult<()> {
    let Some(status) = status.and_then(Value::as_str) else {
        return Err(ApiError::bad_request(format!(
            "status 必须是 {} 之一",
            VERDICTS.join(" / ")
        )));
    };
    if !VERDICTS.contains(&status) {
        return Err(ApiError::bad_request(format!(
            "status 只能是 {}，收到 {status}",
            VERDICTS.join(" / ")
        )));
    }
    if message.is_some_and(|value| !value.is_string() && !value.is_null()) {
        return Err(ApiError::bad_request("message 必须是字符串"));
    }
    Ok(())
}

fn check_assertion_lines(list: &[Value]) -> ApiResult<()> {
    if list.is_empty() {
        return Err(ApiError::bad_request("assertions 不能是空数组"));
    }
    if list.iter().any(|item| !item.is_string()) {
        return Err(ApiError::bad_request("assertions 里每一项都必须是字符串"));
    }
    Ok(())
}

/// `GET …/workflow/stages`: every stage with its current adapter and whether a
/// hand-supplied result is waiting.
pub fn describe(conn: &Connection) -> ApiResult<Value> {
    ensure_tables(conn)?;
    let mut stages: Vec<Value> = Vec::new();
    for (stage, label, contract) in STAGES {
        let current = spec(conn, stage)?;
        let manual = manual(conn, stage)?;
        stages.push(json!({
            "stage": stage,
            "label": label,
            "contract": contract,
            "adapter": current.to_json(),
            "manual": manual,
        }));
    }
    Ok(json!({ "stages": stages }))
}

fn now_stamp() -> String {
    chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()
}

// ---- running an adapter ----------------------------------------------------

/// Run a `command` adapter: JSON in on stdin, JSON out on stdout.
///
/// Mirrors the command channel's rules so a step adapter cannot be more
/// forgiving than a script: a non-zero exit fails with the stderr tail, a body
/// that is not JSON fails with what came back instead, and a timeout kills the
/// child.
pub fn run_command(spec: &Spec, project_dir: &Path, input: &Value) -> Result<Value, String> {
    if spec.target.trim().is_empty() {
        return Err("command 适配器没有 target".to_string());
    }
    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd");
        command.arg("/C").arg(spec.target.trim());
        command
    } else {
        let mut command = Command::new("sh");
        command.arg("-c").arg(spec.target.trim());
        command
    };
    for arg in &spec.args {
        command.arg(arg);
    }
    if project_dir.is_dir() {
        command.current_dir(project_dir);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("适配器启动失败：{error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input.to_string().as_bytes());
    }
    let stdout_handle = child.stdout.take();
    let stderr_handle = child.stderr.take();
    let read = |handle: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut handle) = handle {
                let _ = handle.read_to_end(&mut bytes);
            }
            String::from_utf8_lossy(&bytes).into_owned()
        })
    };
    let out = read(stdout_handle.map(|handle| Box::new(handle) as Box<dyn Read + Send>));
    let err = read(stderr_handle.map(|handle| Box::new(handle) as Box<dyn Read + Send>));

    let started = Instant::now();
    let limit = Duration::from_secs_f64(spec.timeout_s.clamp(1.0, 3600.0));
    let mut timed_out = false;
    let mut code: Option<i32> = None;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                code = status.code();
                break;
            }
            Ok(None) => {}
            Err(error) => return Err(format!("适配器等待失败：{error}")),
        }
        if started.elapsed() > limit {
            timed_out = true;
            let _ = child.kill();
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let stdout = out.join().unwrap_or_default().replace("\r\n", "\n");
    let stderr = err.join().unwrap_or_default().replace("\r\n", "\n");
    if timed_out {
        return Err(format!("适配器超时（{} 秒）", spec.timeout_s));
    }
    let code = code.unwrap_or(-1);
    if code != 0 {
        let detail = stderr.trim();
        return Err(if detail.is_empty() {
            format!("适配器退出码 {code}")
        } else {
            format!("适配器退出码 {code}：{}", clip(detail, 400))
        });
    }
    let body = stdout.trim();
    serde_json::from_str::<Value>(body).map_err(|error| {
        if body.is_empty() {
            "适配器没有在 stdout 写出 JSON".to_string()
        } else {
            format!("适配器输出不是 JSON（{error}）：{}", clip(body, 200))
        }
    })
}

/// Run a stage adapter whichever way it is wired: a shell command, an HTTP
/// endpoint, or an MCP tool. Every kind answers with the same JSON object the
/// step contract describes.
pub fn run_adapter(spec: &Spec, project_dir: &Path, input: &Value) -> Result<Value, String> {
    match spec.kind {
        Kind::Http => run_http(spec, input),
        Kind::Mcp => run_mcp(spec, input),
        _ => run_command(spec, project_dir, input),
    }
}

/// `http` adapter: POST the step input to `target`, read the JSON body back.
/// Plain `http://` only — the client is a minimal one over `TcpStream` with no
/// TLS; an internal service that speaks https goes through the command adapter.
pub fn run_http(spec: &Spec, input: &Value) -> Result<Value, String> {
    let timeout = Duration::from_secs_f64(spec.timeout_s.clamp(1.0, 3600.0));
    let (status, _, body) = http_post_json(spec.target.trim(), input, &[], timeout)?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "适配器 HTTP 状态 {status}：{}",
            clip(body.trim(), 200)
        ));
    }
    serde_json::from_str::<Value>(body.trim())
        .map_err(|error| format!("适配器响应不是 JSON（{error}）：{}", clip(body.trim(), 200)))
}

/// `mcp` adapter: JSON-RPC 2.0 `tools/call` against an MCP server, with
/// `args[0]` as the tool name. `initialize` runs first when the server answers
/// it, and its `Mcp-Session-Id` is carried to the call; a server that answers
/// `tools/call` without a handshake still works. The result is read from
/// `structuredContent`, or from the first text item parsed as JSON.
pub fn run_mcp(spec: &Spec, input: &Value) -> Result<Value, String> {
    let timeout = Duration::from_secs_f64(spec.timeout_s.clamp(1.0, 3600.0));
    let target = spec.target.trim();
    let tool = spec
        .args
        .first()
        .map(|tool| tool.trim().to_string())
        .filter(|tool| !tool.is_empty())
        .ok_or_else(|| "mcp 适配器缺少工具名（args[0]）".to_string())?;
    let mut headers: Vec<(String, String)> = Vec::new();
    let init = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": { "name": "pi-autotest", "version": env!("CARGO_PKG_VERSION") }
        }
    });
    if let Ok((status, response_headers, _)) = http_post_json(target, &init, &[], timeout) {
        if (200..300).contains(&status) {
            for (name, value) in &response_headers {
                if name == "mcp-session-id" {
                    headers.push(("Mcp-Session-Id".to_string(), value.clone()));
                }
            }
        }
    }
    let call = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": tool, "arguments": input }
    });
    let (status, _, body) = http_post_json(target, &call, &headers, timeout)?;
    if !(200..300).contains(&status) {
        return Err(format!(
            "MCP 服务 HTTP {status}：{}",
            clip(body.trim(), 200)
        ));
    }
    let envelope: Value = serde_json::from_str(body.trim())
        .map_err(|error| format!("MCP 响应不是 JSON（{error}）"))?;
    if let Some(error) = envelope.get("error") {
        return Err(format!("MCP 错误：{}", clip(&error.to_string(), 200)));
    }
    let result = envelope.get("result").cloned().unwrap_or(Value::Null);
    if let Some(structured) = result.get("structuredContent") {
        return Ok(structured.clone());
    }
    if let Some(text) = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .find_map(|item| item.get("text").and_then(Value::as_str))
        })
    {
        return serde_json::from_str::<Value>(text.trim())
            .map_err(|error| format!("MCP 返回文本不是 JSON（{error}）：{}", clip(text, 200)));
    }
    Ok(result)
}

/// One POST over plain HTTP/1.1 (no TLS). Enough for a loopback or LAN step
/// service, and it keeps the service free of an HTTP-client dependency.
fn http_post_json(
    url: &str,
    body: &Value,
    extra_headers: &[(String, String)],
    timeout: Duration,
) -> Result<(u16, Vec<(String, String)>, String), String> {
    use std::net::ToSocketAddrs;
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("只支持 http:// 地址：{url}"))?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) => (
            host,
            port.parse::<u16>()
                .map_err(|_| format!("端口不合法：{port}"))?,
        ),
        None => (authority, 80u16),
    };
    if host.is_empty() {
        return Err("地址缺少主机名".to_string());
    }
    let payload = body.to_string();
    let address = (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("解析地址失败（{host}:{port}）：{error}"))?
        .next()
        .ok_or_else(|| format!("地址解析不到：{host}"))?;
    let connect_timeout = timeout.min(Duration::from_secs(15));
    let mut stream = std::net::TcpStream::connect_timeout(&address, connect_timeout)
        .map_err(|error| format!("连接失败（{host}:{port}）：{error}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let mut head = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\n",
        payload.len()
    );
    for (name, value) in extra_headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream
        .write_all(head.as_bytes())
        .and_then(|_| stream.write_all(payload.as_bytes()))
        .map_err(|error| format!("发送失败：{error}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("读取响应失败：{error}"))?;
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (header_part, body_part) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "响应不是合法的 HTTP".to_string())?;
    let status = header_part
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "响应缺少状态行".to_string())?;
    let mut headers: Vec<(String, String)> = Vec::new();
    for line in header_part.lines().skip(1) {
        if let Some((name, value)) = line.split_once(':') {
            headers.push((name.trim().to_lowercase(), value.trim().to_string()));
        }
    }
    let chunked = headers.iter().any(|(name, value)| {
        name == "transfer-encoding" && value.to_lowercase().contains("chunked")
    });
    let body_text = if chunked {
        decode_chunked(body_part)?
    } else {
        body_part.to_string()
    };
    Ok((status, headers, body_text))
}

fn decode_chunked(body: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let Some((size_line, after)) = rest.split_once("\r\n") else {
            break;
        };
        let size_text = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16)
            .map_err(|_| format!("分块长度不合法：{size_line}"))?;
        if size == 0 {
            break;
        }
        if after.len() < size {
            return Err("分块响应被截断".to_string());
        }
        out.push_str(&after[..size]);
        rest = after[size..].strip_prefix("\r\n").unwrap_or(&after[size..]);
    }
    Ok(out)
}

fn clip(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    text.chars().take(limit).collect::<String>() + "…"
}

// ---- stage helpers used by the built-in steps ------------------------------

/// The adapter `exec` runs with, read straight from the project database.
pub fn exec_spec(db_path: &Path) -> ApiResult<Spec> {
    // A plain read: under `--stdio-exec` this is the read-only handle, so the
    // executor never brings the project database up writable.
    let conn = crate::exec::config_conn(db_path)?;
    spec(&conn, "exec")
}

/// A verdict from the `manual` payload: `results[<key>]` first, then the
/// single-result form. A missing entry names what is missing instead of
/// pretending the step passed.
pub fn manual_verdict(payload: &Value, key: &str) -> Result<(String, Option<String>), String> {
    let entry = payload
        .get("results")
        .and_then(Value::as_object)
        .and_then(|map| map.get(key))
        .or_else(|| {
            payload
                .get("results")
                .and_then(Value::as_object)
                .and_then(|map| map.get("default"))
        })
        .or_else(|| payload.get("status").map(|_| payload));
    let Some(entry) = entry else {
        return Err(format!(
            "手工结果里没有 {key} 的判定（results 需要这一项或 default）"
        ));
    };
    let status = entry
        .get("status")
        .and_then(Value::as_str)
        .ok_or_else(|| "手工结果缺少 status".to_string())?
        .to_string();
    if !VERDICTS.contains(&status.as_str()) {
        return Err(format!("手工结果的 status 不合法：{status}"));
    }
    let message = entry
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string);
    Ok((status, message))
}

/// What the `assert` step should produce for one case, or `None` for built-in.
pub fn assertion_override(
    conn: &Connection,
    project_dir: &Path,
    title: &str,
    input: &Value,
) -> ApiResult<Option<Result<Vec<String>, String>>> {
    let current = spec(conn, "assert")?;
    match current.kind {
        Kind::Builtin => Ok(None),
        Kind::Manual => {
            let Some(payload) = manual(conn, "assert")? else {
                return Ok(Some(Err(
                    "手工结果还没填（assert 阶段由手工接管）".to_string()
                )));
            };
            let lines = payload
                .get("by_title")
                .and_then(Value::as_object)
                .and_then(|map| map.get(title))
                .or_else(|| {
                    payload
                        .get("by_title")
                        .and_then(Value::as_object)
                        .and_then(|map| map.get("default"))
                })
                .or_else(|| payload.get("assertions"));
            let Some(lines) = lines.and_then(Value::as_array) else {
                return Ok(Some(Err(format!(
                    "手工结果里没有「{title}」的断言（by_title 需要这一项或 default）"
                ))));
            };
            let lines: Vec<String> = lines
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect();
            if lines.is_empty() {
                return Ok(Some(Err(format!("手工结果里「{title}」的断言是空的"))));
            }
            Ok(Some(Ok(lines)))
        }
        Kind::Command | Kind::Http | Kind::Mcp => {
            let result = run_adapter(&current, project_dir, input)
                .map_err(|error| format!("assert 适配器失败：{error}"));
            Ok(Some(result.and_then(|value| {
                let lines = value.get("assertions").and_then(Value::as_array);
                let Some(lines) = lines else {
                    return Err("assert 适配器输出缺少 assertions 数组".to_string());
                };
                let lines: Vec<String> = lines
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect();
                if lines.is_empty() {
                    return Err("assert 适配器输出的 assertions 是空的".to_string());
                }
                Ok(lines)
            })))
        }
    }
}

/// The `report` step after an execution: `None` for built-in, otherwise the
/// adapter's result (or the reason it failed, which the caller records as a
/// listener warning).
pub fn report_override(
    conn: &Connection,
    project_dir: &Path,
    input: &Value,
) -> ApiResult<Option<Result<Value, String>>> {
    let current = spec(conn, "report")?;
    match current.kind {
        Kind::Builtin => Ok(None),
        Kind::Manual => Ok(Some(Ok(manual(conn, "report")?.unwrap_or_else(
            || json!({ "note": "report 阶段由手工接管，没有填写结果" }),
        )))),
        Kind::Command | Kind::Http | Kind::Mcp => Ok(Some(
            run_adapter(&current, project_dir, input)
                .map_err(|error| format!("report 适配器失败：{error}")),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        ensure_tables(&conn).expect("tables");
        conn
    }

    #[test]
    fn a_stage_runs_builtin_until_something_else_is_saved() {
        let conn = project_db();
        assert_eq!(spec(&conn, "exec").expect("spec").kind, Kind::Builtin);

        let saved = set(
            &conn,
            "exec",
            &json!({ "kind": "command", "target": "python run.py" }),
        )
        .expect("save");
        assert_eq!(saved.kind, Kind::Command);
        assert_eq!(saved.target, "python run.py");
        assert_eq!(spec(&conn, "exec").expect("spec").kind, Kind::Command);

        // `builtin` is how a project gives the step back.
        set(&conn, "exec", &json!({ "kind": "builtin" })).expect("clear");
        assert_eq!(spec(&conn, "exec").expect("spec").kind, Kind::Builtin);
    }

    #[test]
    fn an_unknown_stage_or_kind_is_refused() {
        let conn = project_db();
        let error = spec(&conn, "deploy").expect_err("unknown stage");
        assert_eq!(error.status, axum::http::StatusCode::NOT_FOUND);
        let error = set(&conn, "exec", &json!({ "kind": "magic" })).expect_err("unknown kind");
        assert_eq!(error.status, axum::http::StatusCode::BAD_REQUEST);
        let error = set(&conn, "exec", &json!({ "kind": "command" })).expect_err("no target");
        assert!(error.detail.contains("target"), "{}", error.detail);
    }

    #[test]
    fn a_manual_result_is_checked_when_it_is_saved_not_when_it_is_used() {
        let conn = project_db();
        let error =
            set_manual(&conn, "exec", Some(&json!({ "status": "maybe" }))).expect_err("bad status");
        assert!(error.detail.contains("pass"), "{}", error.detail);
        let error = set_manual(&conn, "assert", Some(&json!({ "assertions": [] })))
            .expect_err("empty assertions");
        assert!(error.detail.contains("空"), "{}", error.detail);

        set_manual(
            &conn,
            "exec",
            Some(&json!({ "status": "pass", "message": "手工判定" })),
        )
        .expect("save");
        let payload = manual(&conn, "exec").expect("read").expect("payload");
        assert_eq!(payload["status"], "pass");
        set_manual(&conn, "exec", None).expect("clear");
        assert!(manual(&conn, "exec").expect("read").is_none());
    }

    #[test]
    fn a_manual_verdict_reads_one_script_then_the_default() {
        let payload = json!({
            "results": {
                "script_a": { "status": "fail", "message": "第 2 步溢出" },
                "default": { "status": "pass" }
            }
        });
        let (status, message) = manual_verdict(&payload, "script_a").expect("a");
        assert_eq!(status, "fail");
        assert_eq!(message.as_deref(), Some("第 2 步溢出"));
        let (status, message) = manual_verdict(&payload, "script_b").expect("default");
        assert_eq!(status, "pass");
        assert!(message.is_none());

        let single = json!({ "status": "skip" });
        assert_eq!(manual_verdict(&single, "any").expect("single").0, "skip");

        let missing = json!({ "results": { "script_a": { "status": "pass" } } });
        let error = manual_verdict(&missing, "script_b").expect_err("missing");
        assert!(error.contains("script_b"), "{error}");
    }

    #[test]
    fn a_command_adapter_reads_json_from_stdout_and_fails_loudly_otherwise() {
        let dir = std::env::temp_dir().join(format!(
            "autotest-adapter-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).expect("scratch");
        let spec_for = |target: &str| Spec {
            stage: "exec".to_string(),
            kind: Kind::Command,
            target: target.to_string(),
            args: Vec::new(),
            timeout_s: 20.0,
        };

        // Round trip: the input arrives on stdin, the verdict leaves on stdout.
        // A script file rather than \`-c\`: the target goes through the platform
        // shell, and nested quotes do not survive \`cmd /C\`.
        let python = ["python", "python3"]
            .into_iter()
            .map(std::path::PathBuf::from)
            .find(|path| !crate::exec::doctor(path).version.is_empty());
        if let Some(python) = python {
            let adapter = dir.join("adapter_echo.py");
            std::fs::write(
                &adapter,
                "import json, sys
data = json.load(sys.stdin)
print(json.dumps({'status': 'pass', 'seen': data['who']}))
",
            )
            .expect("adapter file");
            let target = format!("{} {}", python.display(), adapter.display());
            let value =
                run_command(&spec_for(&target), &dir, &json!({ "who": "u1" })).expect("run");
            assert_eq!(value["status"], "pass", "{value}");
            assert_eq!(value["seen"], "u1", "{value}");
        }

        // Non-zero exit: the message carries the exit code, not a verdict.
        let failing = if cfg!(windows) { "exit 4" } else { "exit 4" };
        let error = run_command(&spec_for(failing), &dir, &json!({})).expect_err("exit 4");
        assert!(error.contains('4'), "{error}");

        // A body that is not JSON is an error, never a pass.
        let garbage = if cfg!(windows) {
            "echo not-json"
        } else {
            "echo not-json"
        };
        let error = run_command(&spec_for(garbage), &dir, &json!({})).expect_err("garbage");
        assert!(error.contains("JSON"), "{error}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
