//! `/workflow/flaky` — which cases alternate between pass and fail.
//!
//! Thin route on top of `workflow::flaky`: the rule constants live there and
//! travel in the response so a reader can see what "flaky" meant today.

use std::sync::Arc;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::state::AppState;

use super::flaky;
use super::routes::{envelope, Ctx};

pub async fn list(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let cases = flaky::verdicts(&conn, &flaky::DEFAULT_RULES)?;
    let data = json!({
        "rules": {
            "window": flaky::DEFAULT_RULES.window,
            "min_failures": flaky::DEFAULT_RULES.min_failures,
            // Which triage answers excuse a red run, so the page that explains
            // the rule names the same two kinds the rule uses.
            "dismissive_kinds": flaky::DISMISSIVE_KINDS,
        },
        "total": cases.len(),
        "cases": cases,
    });
    Ok(Json(envelope(
        format!("{} 条用例被判定为 flaky", cases.len()),
        data,
        &project_id,
        "project",
    )))
}
