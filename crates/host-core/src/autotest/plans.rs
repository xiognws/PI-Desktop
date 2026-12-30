//! Plan writes, answered by the host (ADR 0413 step D3).
//!
//! The engine's `POST /api/projects/{id}/plans`: validate the cron expression,
//! compute the next fire time and store the row. Firing (which runs cases) is
//! step D5's; creating a plan is a plain row write plus the shared cron parser
//! (`autotest_db::cron`), so the host validates with exactly what the engine
//! fires with.

use std::path::Path;

use chrono::Local;
use serde_json::{json, Value};

use super::read::{open_or_create_project, ReadError};

fn now_local() -> chrono::NaiveDateTime {
    Local::now().naive_local()
}

fn string_list(body: &Value, key: &str) -> Vec<String> {
    body.get(key)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// Next fire time for an expression, or `None` for a plan with no schedule.
fn cursor_for(cron_expr: &str, after: chrono::NaiveDateTime) -> Result<Option<String>, ReadError> {
    let expr = cron_expr.trim();
    if expr.is_empty() {
        return Ok(None);
    }
    let schedule = autotest_db::cron::parse(expr).map_err(|error| ReadError::Invalid(error))?;
    Ok(schedule.next_after(after).map(autotest_db::cron::stamp))
}

/// `POST /api/projects/{id}/plans`
pub fn create(data_dir: &Path, project_id: &str, body: &Value) -> Result<Value, ReadError> {
    let conn = open_or_create_project(data_dir, project_id)?;
    let plan_id = format!("plan_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let name = body
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if name.is_empty() {
        return Err(ReadError::Invalid("计划名称不能为空".to_string()));
    }
    let cron = body
        .get("cron")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let next_run_at = cursor_for(cron, now_local())?;
    let max_attempts = body
        .get("max_attempts")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .clamp(1, 5);
    let case_ids: Vec<String> = string_list(body, "case_ids")
        .into_iter()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
        .collect();
    let direct = string_list(body, "resource_requirements");
    let resources = if direct.is_empty() {
        string_list(body, "resources")
    } else {
        direct
    };
    let requested_count = body.get("case_count").and_then(Value::as_i64).unwrap_or(0);
    let case_count = if requested_count > 0 {
        requested_count
    } else {
        case_ids.len() as i64
    };
    let status = body
        .get("status")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .unwrap_or("enabled");
    conn.execute(
        "INSERT INTO test_plans (id, name, description, cron, case_count, status, \
         case_ids, next_run_at, resource_requirements, max_attempts) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        rusqlite::params![
            plan_id,
            name,
            body.get("description")
                .and_then(Value::as_str)
                .unwrap_or(""),
            cron,
            case_count,
            status,
            json!(case_ids).to_string(),
            next_run_at,
            json!(resources).to_string(),
            max_attempts,
        ],
    )
    .map_err(|error| ReadError::Internal(format!("test_plans insert: {error}")))?;
    let mut row =
        autotest_db::rows::query_one(&conn, "SELECT * FROM test_plans WHERE id = ?1", [&plan_id])
            .map_err(|error| ReadError::Internal(format!("test_plans: {error}")))?
            .unwrap_or(Value::Null);
    if let Value::Object(ref mut map) = row {
        map.insert("id".to_string(), Value::from(plan_id));
        map.insert("message".to_string(), Value::from("创建成功"));
    }
    Ok(row)
}
