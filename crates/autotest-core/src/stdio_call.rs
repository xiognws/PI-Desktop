//! `--stdio-call`: one HTTP-shaped request in on stdin, one JSON answer out.
//!
//! The host answers most AutoTest reads and writes itself (ADR 0413); the few
//! that still need engine-side state — static checks, prompt files under the
//! service root, adapter validation — are forwarded here instead of being
//! copied. The request goes through the engine's real router in process
//! (`oneshot`), so the forwarded call runs exactly the handler the loopback
//! route runs, with no port bound and no auth token involved.
//!
//! Request line:  `{"method":"POST","path":"/api/projects/p/scripts/s/check"}`
//!                (`body` optional, JSON)
//! Answer line:   `{"status":200,"body":{...}}` — the handler's own status and
//!                JSON body; errors arrive as the engine's `{"detail": …}`.

use axum::body::Body;
use axum::http::{header, Request};
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

/// Run one request through the router and wrap the outcome in the stdio answer.
pub async fn dispatch(app: &Router, method: &str, path: &str, body: Option<Value>) -> Value {
    let mut builder = Request::builder().method(method).uri(path);
    let payload = match body {
        Some(value) if !value.is_null() => {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
            Body::from(value.to_string())
        }
        _ => Body::empty(),
    };
    let request = match builder.body(payload) {
        Ok(request) => request,
        Err(error) => {
            return json!({ "status": 400, "body": { "detail": format!("bad request: {error}") } })
        }
    };
    let response = match app.clone().oneshot(request).await {
        Ok(response) => response,
        Err(error) => {
            return json!({ "status": 500, "body": { "detail": format!("dispatch failed: {error}") } })
        }
    };
    let status = response.status().as_u16();
    let bytes = match axum::body::to_bytes(response.into_body(), 32 * 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(error) => {
            return json!({ "status": 500, "body": { "detail": format!("body read failed: {error}") } })
        }
    };
    let body = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => value,
        Err(_) => Value::String(String::from_utf8_lossy(&bytes).into_owned()),
    };
    json!({ "status": status, "body": body })
}

/// Read one request from stdin, answer once on stdout, and return.
pub async fn serve(app: Router) -> anyhow::Result<()> {
    use std::io::{Read, Write};

    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let mut out = std::io::stdout();
    let request = match serde_json::from_str::<Value>(input.trim()) {
        Ok(request) => request,
        Err(error) => {
            writeln!(
                out,
                "{}",
                json!({ "status": 400, "body": { "detail": format!("stdio-call 请求不是 JSON: {error}") } })
            )?;
            out.flush()?;
            return Ok(());
        }
    };
    let method = request
        .get("method")
        .and_then(Value::as_str)
        .unwrap_or("GET")
        .to_uppercase();
    let path = request.get("path").and_then(Value::as_str).unwrap_or("/");
    let body = request.get("body").cloned();
    let answer = dispatch(&app, &method, path, body).await;
    writeln!(out, "{}", answer)?;
    out.flush()?;
    Ok(())
}
