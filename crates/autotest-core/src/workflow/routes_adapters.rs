//! `/workflow/stages` — which implementation each step runs, and the result a
//! person supplies for a step taken over by hand.
//!
//! Thin routes on top of `workflow::adapters`: the validation and the tables
//! live there. Every answer uses the workflow envelope like its neighbours.

use std::sync::Arc;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::state::AppState;

use super::adapters;
use super::routes::{envelope, Ctx};

/// `GET /workflow/stages`
pub async fn list(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let data = adapters::describe(&conn)?;
    Ok(Json(envelope("步骤接入方式", data, &project_id, "project")))
}

/// `PUT /workflow/stages/{stage}/adapter`
///
/// Body: `{ "kind": "builtin" | "command" | "manual", "target"?, "args"?, "timeout_s"? }`.
pub async fn set_adapter(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, stage)): UrlPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let spec = adapters::set(&conn, &stage, &body)?;
    let summary = match spec.kind {
        adapters::Kind::Builtin => format!("「{stage}」回到内置实现"),
        adapters::Kind::Command => format!("「{stage}」改由命令接管：{}", spec.target),
        adapters::Kind::Http => format!("「{stage}」改由 HTTP 服务接管：{}", spec.target),
        adapters::Kind::Mcp => format!(
            "「{stage}」改由 MCP 工具 {} 接管：{}",
            spec.args.first().cloned().unwrap_or_default(),
            spec.target
        ),
        adapters::Kind::Manual => format!("「{stage}」改由手工结果接管"),
    };
    Ok(Json(envelope(
        summary,
        json!({ "adapter": spec.to_json() }),
        &project_id,
        "project",
    )))
}

/// `PUT /workflow/stages/{stage}/manual`
///
/// Body: `{ "payload": {…} }`. `null` clears the stored result.
pub async fn set_manual(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, stage)): UrlPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let stored = adapters::set_manual(&conn, &stage, body.get("payload"))?;
    let cleared = stored
        .get("cleared")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let summary = if cleared {
        format!("「{stage}」的手工结果已清除")
    } else {
        format!("「{stage}」的手工结果已保存")
    };
    Ok(Json(envelope(
        summary,
        json!({ "manual": stored }),
        &project_id,
        "project",
    )))
}
