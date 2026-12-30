//! `/workflow/resources` — bench/device registry and exclusive leases.
//!
//! A held resource answers 409 with `WAITING_RESOURCE` in the message and the
//! current holder in it: the caller needs to know who to wait for, not just
//! that it is busy.

use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json;
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

use super::plans::now_local;
use super::resources::{self, LeaseOutcome};
use super::routes::{envelope, Ctx};

pub async fn list(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let rows = resources::list(&conn, now_local())?;
    Ok(Json(envelope(
        format!("{} 个资源", rows.len()),
        json!({ "resources": rows, "total": rows.len() }),
        &project_id,
        "project",
    )))
}

pub async fn create(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let name = body.get("name").and_then(Value::as_str).unwrap_or("");
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("bench");
    let attrs = body.get("attrs").cloned().unwrap_or(json!({}));
    let row = resources::create(&conn, name, kind, &attrs, now_local())?;
    Ok(Json(envelope(
        format!("已创建设备资源 {name}"),
        json!({ "resource": row }),
        &project_id,
        "project",
    )))
}

/// `POST /workflow/resources/{name}/acquire` with `{holder, execution_id?, ttl_secs?}`.
pub async fn acquire(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, name)): UrlPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let execution_id = body.get("execution_id").and_then(Value::as_i64);
    let holder = body
        .get("holder")
        .and_then(Value::as_str)
        .map(|text| text.to_string())
        .unwrap_or_else(|| resources::holder_for_execution(execution_id));
    let ttl_secs = body.get("ttl_secs").and_then(Value::as_i64);
    match resources::acquire(&conn, &name, &holder, execution_id, ttl_secs, now_local())? {
        LeaseOutcome::Acquired {
            lease_id,
            expires_at,
        } => Ok(Json(envelope(
            format!("已占用资源 {name}"),
            json!({
                "acquired": true,
                "resource": name,
                "lease_id": lease_id,
                "holder": holder,
                "expires_at": expires_at,
            }),
            &name,
            "resource",
        ))),
        LeaseOutcome::Conflict {
            holder: current,
            expires_at,
            ..
        } => Err(ApiError::conflict(resources::conflict_message(
            &name,
            &current,
            expires_at.as_deref(),
        ))),
    }
}

/// `POST /workflow/resources/{name}/release` with `{lease_id}`.
pub async fn release(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, name)): UrlPath<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let lease_id = body
        .get("lease_id")
        .and_then(Value::as_i64)
        .or_else(|| {
            query
                .get("lease_id")
                .and_then(|text| text.parse::<i64>().ok())
        })
        .ok_or_else(|| ApiError::bad_request("缺少 lease_id"))?;
    let released = resources::release(&conn, lease_id, now_local())?;
    Ok(Json(envelope(
        if released {
            format!("已释放资源 {name}")
        } else {
            format!("租约 {lease_id} 已释放或不存在")
        },
        json!({ "resource": name, "lease_id": lease_id, "released": released }),
        &name,
        "resource",
    )))
}
