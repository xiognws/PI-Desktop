//! JUnit XML export route.
//!
//! The document itself is built by `autotest-db::junit`, shared with the host's
//! result listener (ADR 0413 step D5) so the file a CI system picks up and the
//! one the host writes next to a finished run are the same bytes for the same
//! rows. This module keeps the route, and the two helpers other engine code and
//! tests reach through `api::export`.

use std::sync::Arc;

use axum::extract::{Path as UrlPath, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use rusqlite::Connection;

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

pub use autotest_db::junit::{tally, xml_escape};

/// The document for one execution, or `None` when the execution does not exist.
pub fn junit_xml(conn: &Connection, execution_id: i64) -> ApiResult<Option<String>> {
    autotest_db::junit::document(conn, execution_id)
        .map_err(|error| ApiError::internal(error.to_string()))
}

/// `GET /api/projects/{id}/executions/{execution_id}/junit`
pub async fn execution_junit(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, execution_id)): UrlPath<(String, i64)>,
) -> ApiResult<Response> {
    let paths = state.paths();
    let db_path = paths.project_db(&project_id)?;
    if !db_path.exists() {
        return Err(ApiError::not_found("项目数据库不存在"));
    }
    let conn = db::open(&db_path)?;
    let xml =
        junit_xml(&conn, execution_id)?.ok_or_else(|| ApiError::not_found("执行记录不存在"))?;
    Ok((
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
        xml,
    )
        .into_response())
}
