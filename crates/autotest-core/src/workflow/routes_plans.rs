//! `/plans/{id}/fire` and `/plans/due` — the scheduler's two operations.
//!
//! Firing reserves the due slot and moves the cursor in one transaction (see
//! `workflow::plans`), then runs the plan's case scripts. A plan that needs a
//! bench acquires it first: the fire either holds every resource it named or it
//! answers 409 `WAITING_RESOURCE` naming the holder — it never runs half a plan
//! on a rig somebody else is using.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as UrlPath, Query, State};
use axum::Json;
use serde_json::{json, Value};

use crate::db;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

use super::plans::{self, FireReceipt};
use super::resources;
use super::retry;
use super::routes::{envelope, Ctx};

fn run_cases(
    state: &AppState,
    db_path: &Path,
    project_id: &str,
    receipt: &FireReceipt,
) -> ApiResult<Value> {
    let conn = db::open(db_path)?;
    let mut executions: Vec<Value> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut statuses: Vec<String> = Vec::new();
    for case_id in &receipt.case_ids {
        let scripts = db::query_rows(
            &conn,
            "SELECT * FROM scripts WHERE case_id = ?1 ORDER BY created_at ASC",
            [case_id],
        )?;
        if scripts.is_empty() {
            missing.push(case_id.clone());
            continue;
        }
        for script in &scripts {
            let outcome = retry::run_with_attempts(
                state,
                db_path,
                project_id,
                script,
                Duration::from_secs(300),
                receipt.max_attempts as u32,
            )?;
            let mut recorded_any = false;
            for attempt in outcome
                .get("attempts")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
            {
                let Some(execution_id) = attempt.get("execution_id").and_then(Value::as_i64) else {
                    continue;
                };
                if execution_id == 0 {
                    continue;
                }
                recorded_any = true;
                conn.execute(
                    "UPDATE executions SET plan_id = ?1 WHERE id = ?2",
                    rusqlite::params![receipt.plan_id, execution_id],
                )?;
                executions.push(json!({
                    "case_id": case_id,
                    "execution_id": execution_id,
                    "attempt": attempt.get("attempt").cloned().unwrap_or(json!(1)),
                    "status": attempt.get("status").cloned().unwrap_or(json!("")),
                }));
            }
            if !recorded_any {
                missing.push(case_id.clone());
            }
            statuses.push(
                outcome
                    .get("final_status")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            );
        }
    }
    let execution_ids: Vec<i64> = executions
        .iter()
        .filter_map(|item| item.get("execution_id").and_then(Value::as_i64))
        .collect();
    let last_result = statuses.last().cloned();
    plans::record_fire(
        &conn,
        &receipt.plan_id,
        &receipt.due_at,
        &execution_ids,
        last_result.as_deref(),
    )?;
    Ok(json!({
        "executions": executions,
        "missing_cases": missing,
        "statuses": statuses,
        "execution_ids": execution_ids,
    }))
}

/// `POST /api/projects/{id}/plans/{plan_id}/fire?background=`
pub async fn fire(
    State(state): State<Arc<AppState>>,
    UrlPath((project_id, plan_id)): UrlPath<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let db_path = ctx.db_path();
    let conn = ctx.conn()?;
    let now = plans::now_local();
    // `manual=true` is "run it now": the due check is skipped and the scheduled
    // cursor stays where it was.
    let manual = query
        .get("manual")
        .map(|value| value == "true" || value == "1")
        .unwrap_or(false);

    let receipt = plans::reserve_fire(&conn, &plan_id, now, manual)?;
    if receipt.duplicate {
        return Ok(Json(envelope(
            format!("计划 {plan_id} 这一轮已经触发过，不重复执行"),
            json!({ "duplicate": true, "fire": receipt.to_json(), "executions": [],
                    "missing_cases": [], "statuses": [] }),
            &plan_id,
            "plan",
        )));
    }

    // Take every bench the plan named. A bench this process already holds is
    // skipped inside `acquire_for_run`; the leases stay registered on the state
    // so a script the fire launches does not take the same bench a second time.
    let held: Vec<(String, i64)> = match resources::acquire_for_run(
        &state,
        &conn,
        &project_id,
        &receipt.resources,
        "plan_fire",
        1800,
        now,
    ) {
        Ok(taken) => taken,
        Err(error) => {
            // The reservation was written before the leases were checked; give it
            // back so the retry after freeing the bench is not mistaken for a
            // duplicate of a fire that never ran.
            if let Err(undo) = plans::undo_fire(
                &conn,
                &plan_id,
                &receipt.due_at,
                receipt.previous_cursor.as_deref(),
                receipt.previous_last_run.as_deref(),
            ) {
                tracing::warn!(plan = %plan_id, detail = %undo, "fire undo failed");
            }
            return Err(error);
        }
    };

    let background = query
        .get("background")
        .map(|value| value == "true" || value == "1")
        .unwrap_or(false);

    if background {
        let state_clone = Arc::clone(&state);
        let db_clone = db_path.clone();
        let project_clone = project_id.clone();
        let receipt_clone = receipt.clone();
        tokio::task::spawn_blocking(move || {
            let _ = run_cases(&state_clone, &db_clone, &project_clone, &receipt_clone);
            if let Ok(conn) = db::open(&db_clone) {
                resources::release_for_run(
                    &state_clone,
                    &conn,
                    &project_clone,
                    &held,
                    plans::now_local(),
                );
            }
        });
        return Ok(Json(envelope(
            format!("计划 {plan_id} 已在后台触发"),
            json!({ "duplicate": false, "background": true, "fire": receipt.to_json() }),
            &plan_id,
            "plan",
        )));
    }

    let state_clone = Arc::clone(&state);
    let db_clone = db_path.clone();
    let project_clone = project_id.clone();
    let receipt_clone = receipt.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        run_cases(&state_clone, &db_clone, &project_clone, &receipt_clone)
    })
    .await
    .map_err(|error| ApiError::internal(error.to_string()))?;

    resources::release_for_run(&state, &conn, &project_id, &held, plans::now_local());

    match outcome {
        Ok(run) => Ok(Json(envelope(
            format!(
                "计划 {plan_id} 已触发：{} 个执行",
                run.get("execution_ids")
                    .and_then(Value::as_array)
                    .map(|ids| ids.len())
                    .unwrap_or(0)
            ),
            json!({
                "duplicate": false,
                "fire": receipt.to_json(),
                "executions": run.get("executions").cloned().unwrap_or(json!([])),
                "missing_cases": run.get("missing_cases").cloned().unwrap_or(json!([])),
                "statuses": run.get("statuses").cloned().unwrap_or(json!([])),
            }),
            &plan_id,
            "plan",
        ))),
        Err(error) => Err(error),
    }
}

/// `GET /api/projects/{id}/plans/due`
pub async fn due(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let conn = ctx.conn()?;
    let now = plans::now_local();
    let rows = plans::due(&conn, now)?;
    Ok(Json(envelope(
        format!("{} 个计划到期", rows.len()),
        json!({ "now": super::cron::stamp(now), "plans": rows, "total": rows.len() }),
        &project_id,
        "project",
    )))
}
