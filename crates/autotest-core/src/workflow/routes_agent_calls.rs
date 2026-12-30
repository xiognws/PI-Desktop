//! Routes for the model-call ledger — mounted under
//! `/api/projects/:project_id/workflow/runs/:run_id/agent-calls`.
//!
//! Thin on purpose: the rules live in `agent_calls`, and every answer uses the
//! workflow envelope so the plugin forwards it to the model unchanged.

use std::sync::Arc;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde_json::Value;

use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

use super::agent_calls::{self, NewCall};
use super::routes::{field_text, require_run, run_envelope, Ctx};

/// `POST …/agent-calls` — record one completion. A retry with the same
/// `request_id` answers the row already written.
pub async fn record(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, run_id)): UrlPath<(String, String)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    require_run(&conn, &run_id)?;
    agent_calls::ensure(&conn)?;

    let request_id = field_text(&body, "request_id");
    let stage = field_text(&body, "stage");
    let model_key = field_text(&body, "model_key");
    let prompt_hash = field_text(&body, "prompt_hash");
    let output_hash = field_text(&body, "output_hash");
    let tokens_in = body.get("tokens_in").and_then(Value::as_i64).unwrap_or(0);
    let tokens_out = body.get("tokens_out").and_then(Value::as_i64).unwrap_or(0);

    let call = NewCall {
        request_id: &request_id,
        pipeline_id: &run_id,
        stage: &stage,
        model_key: &model_key,
        prompt_hash: &prompt_hash,
        output_hash: &output_hash,
        tokens_in,
        tokens_out,
    };
    let data = agent_calls::record(&conn, &call)?;
    let summary = if data["duplicate"] == Value::Bool(true) {
        "这次调用已记过账，没有重复计数"
    } else {
        "已记账"
    };
    Ok(Json(run_envelope(summary, data, &run_id)))
}

/// `GET …/agent-calls` — every call of the run plus its totals.
pub async fn list(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, run_id)): UrlPath<(String, String)>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    require_run(&conn, &run_id)?;
    agent_calls::ensure(&conn)?;

    let data = agent_calls::list(&conn, &run_id)?;
    let count = data["totals"]["calls"].as_i64().unwrap_or(0);
    let summary = format!("{count} 次模型调用");
    Ok(Json(run_envelope(summary, data, &run_id)))
}

/// `PATCH …/agent-calls/:call_id` — write back whether a person kept the
/// generated artifact. `accepted` is explicit; there is no default, because a
/// missing decision is not a rejection.
pub async fn set_accepted(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, run_id, call_id)): UrlPath<(String, String, i64)>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    require_run(&conn, &run_id)?;
    agent_calls::ensure(&conn)?;

    let accepted = body
        .get("accepted")
        .and_then(Value::as_bool)
        .ok_or_else(|| ApiError::bad_request("accepted 必填：缺失的决定不等于拒绝"))?;
    let reason = field_text(&body, "reason");
    let data = agent_calls::set_accepted(&conn, &run_id, call_id, accepted, &reason)?;
    let summary = if accepted {
        "已记录为采纳"
    } else {
        "已记录为未采纳"
    };
    Ok(Json(run_envelope(summary, data, &run_id)))
}
