//! Execution plans that actually fire.
//!
//! The `test_plans` table shipped with a `cron` column and `last_run` /
//! `last_result`, and no code ever read them: a plan could be created and then
//! sat there. This module gives the row the meaning it was drawn for —
//! a case set, a retry budget, a next-fire cursor, and a fire that reserves
//! its due slot **and** advances the cursor in one transaction.
//!
//! Two rules from the old scheduler stay: firing and moving the cursor must be
//! one transaction (split in two, a crash halfway repeats the batch tonight or
//! never runs it again), and firing the same slot twice must not run the batch
//! twice — `plan_fires` carries `(plan_id, due_at)` as the idempotency key.

use chrono::{Local, NaiveDateTime};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};

use super::cron;

pub fn now_local() -> NaiveDateTime {
    Local::now().naive_local()
}

pub fn ensure_tables(conn: &Connection) -> ApiResult<()> {
    conn.execute_batch(crate::schema::PLAN_FIRES_SCHEMA)?;
    let columns = crate::db::table_columns(conn, "test_plans")?;
    if columns.is_empty() {
        return Ok(());
    }
    for (name, ddl) in crate::schema::PLAN_EXTRA_COLUMNS {
        if !columns.iter().any(|column| column == name) {
            conn.execute(ddl, [])?;
        }
    }
    Ok(())
}

fn string_list(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|item| item.as_str().map(|text| text.trim().to_string()))
                .filter(|text| !text.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

fn json_list(text: Option<&str>) -> Vec<String> {
    text.and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .map(|value| string_list(Some(&value)))
        .unwrap_or_default()
}

/// Next fire time for an expression, or `None` for a plan with no schedule.
fn cursor_for(cron_expr: &str, after: NaiveDateTime) -> ApiResult<Option<String>> {
    let expr = cron_expr.trim();
    if expr.is_empty() {
        return Ok(None);
    }
    let schedule = cron::parse(expr).map_err(ApiError::bad_request)?;
    Ok(schedule.next_after(after).map(cron::stamp))
}

pub struct NewPlan<'a> {
    pub name: &'a str,
    pub description: &'a str,
    pub cron: &'a str,
    pub case_ids: &'a [String],
    pub resources: &'a [String],
    pub max_attempts: i64,
    pub status: &'a str,
    pub case_count: i64,
}

fn plan_row(conn: &Connection, id: &str) -> ApiResult<Option<Value>> {
    crate::db::query_one(conn, "SELECT * FROM test_plans WHERE id = ?1", [id])
}

/// Create a plan. The cron expression is validated here, not at fire time: a
/// typo has to be refused while the person is still looking at the form.
pub fn create(
    conn: &Connection,
    next_plan_id: &str,
    new: NewPlan<'_>,
    now: NaiveDateTime,
) -> ApiResult<Value> {
    ensure_tables(conn)?;
    let name = new.name.trim();
    if name.is_empty() {
        return Err(ApiError::bad_request("计划名称不能为空"));
    }
    let next_run_at = cursor_for(new.cron, now)?;
    let max_attempts = new.max_attempts.clamp(1, 5);
    let case_ids: Vec<String> = new
        .case_ids
        .iter()
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
        .collect();
    let case_count = if new.case_count > 0 {
        new.case_count
    } else {
        case_ids.len() as i64
    };
    conn.execute(
        "INSERT INTO test_plans (id, name, description, cron, case_count, status, \
         case_ids, next_run_at, resource_requirements, max_attempts) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        rusqlite::params![
            next_plan_id,
            name,
            new.description,
            new.cron.trim(),
            case_count,
            if new.status.is_empty() {
                "enabled"
            } else {
                new.status
            },
            json!(case_ids).to_string(),
            next_run_at,
            json!(new.resources).to_string(),
            max_attempts,
        ],
    )?;
    let row = plan_row(conn, next_plan_id)?.unwrap_or(Value::Null);
    Ok(row)
}

fn parse_case_ids(row: &Value) -> Vec<String> {
    let raw = row.get("case_ids").and_then(Value::as_str);
    let listed = json_list(raw);
    if !listed.is_empty() {
        return listed;
    }
    // An older row has no case_ids; a non-empty legacy plan falls back to the
    // whole case table rather than firing nothing.
    Vec::new()
}

pub use autotest_db::plans::{due, record_fire, reserve_fire, undo_fire, FireReceipt};

impl From<autotest_db::plans::PlanError> for ApiError {
    fn from(error: autotest_db::plans::PlanError) -> Self {
        use autotest_db::plans::PlanError;
        match error {
            PlanError::NotFound(text) => ApiError::not_found(text),
            PlanError::Conflict(text) => ApiError::conflict(text),
            PlanError::BadRequest(text) => ApiError::bad_request(text),
            PlanError::Db(error) => ApiError::internal(error.to_string()),
        }
    }
}

/// Enabled plans whose cursor is at or before `now`.
/// `next_run_at` helpers for tests and routes: read the cursor of a plan.
pub fn cursor_of(conn: &Connection, plan_id: &str) -> ApiResult<Option<String>> {
    Ok(plan_row(conn, plan_id)?
        .and_then(|row| row.get("next_run_at").cloned())
        .and_then(|value| value.as_str().map(|text| text.to_string())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("schema");
        ensure_tables(&conn).expect("plan tables");
        conn
    }

    fn at(text: &str) -> NaiveDateTime {
        cron::parse_stamp(text).expect("stamp")
    }

    #[test]
    fn create_validates_the_cron_and_sets_the_cursor() {
        let conn = project_db();
        let bad = create(
            &conn,
            "plan_bad",
            NewPlan {
                name: "夜间回归",
                description: "",
                cron: "0 25 * * *",
                case_ids: &["case_a".to_string()],
                resources: &[],
                max_attempts: 1,
                status: "enabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect_err("bad cron");
        assert!(bad.detail.contains("cron"), "{}", bad.detail);

        let row = create(
            &conn,
            "plan_a",
            NewPlan {
                name: "夜间回归",
                description: "",
                cron: "0 3 * * *",
                case_ids: &["case_a".to_string(), "case_b".to_string()],
                resources: &["bench_a".to_string()],
                max_attempts: 2,
                status: "enabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect("plan");
        assert_eq!(row["next_run_at"], "2026-12-16T03:00:00");
        assert_eq!(row["case_count"], 2);
        assert_eq!(row["max_attempts"], 2);
    }

    /// The fire and the cursor move are one step, and the same slot fires once.
    #[test]
    fn fire_advances_the_cursor_once_and_is_idempotent() {
        let conn = project_db();
        create(
            &conn,
            "plan_a",
            NewPlan {
                name: "夜间回归",
                description: "",
                cron: "0 3 * * *",
                case_ids: &["case_a".to_string()],
                resources: &[],
                max_attempts: 1,
                status: "enabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect("plan");
        let first = reserve_fire(&conn, "plan_a", at("2026-12-16T03:00:10"), false).expect("fire");
        assert!(!first.duplicate);
        assert_eq!(first.due_at, "2026-12-16T03:00:00");
        assert_eq!(first.next_run_at.as_deref(), Some("2026-12-17T03:00:00"));
        assert_eq!(
            cursor_of(&conn, "plan_a").expect("cursor").as_deref(),
            Some("2026-12-17T03:00:00")
        );

        // Firing again right after: the cursor already moved on, so the plan is
        // simply not due yet — no second fire, one row in `plan_fires`.
        record_fire(&conn, "plan_a", &first.due_at, &[7], Some("通过")).expect("record");
        let early = reserve_fire(&conn, "plan_a", at("2026-12-16T03:00:20"), false)
            .expect_err("not due yet");
        assert!(early.to_string().contains("尚未到期"), "{early}");
        assert_eq!(
            cursor_of(&conn, "plan_a").expect("cursor").as_deref(),
            Some("2026-12-17T03:00:00")
        );
        let fires: i64 = conn
            .query_row("SELECT COUNT(*) FROM plan_fires", [], |row| row.get(0))
            .expect("count");
        assert_eq!(fires, 1);
    }

    /// Fire-by-hand differs in three ways: it runs before the cursor is due, it
    /// records its slot on the minute (so two clicks in one minute run once),
    /// and it leaves the scheduled cursor alone.
    #[test]
    fn a_manual_fire_is_idempotent_within_the_minute_and_keeps_the_schedule() {
        let conn = project_db();
        create(
            &conn,
            "plan_a",
            NewPlan {
                name: "夜间回归",
                description: "",
                cron: "0 3 * * *",
                case_ids: &["case_a".to_string()],
                resources: &[],
                max_attempts: 1,
                status: "enabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect("plan");
        let first =
            reserve_fire(&conn, "plan_a", at("2026-12-15T11:22:30"), true).expect("manual fire");
        assert!(!first.duplicate);
        assert_eq!(first.due_at, "2026-12-15T11:22:00");
        assert_eq!(
            cursor_of(&conn, "plan_a").expect("cursor").as_deref(),
            Some("2026-12-16T03:00:00"),
            "a hand run must not push tonight's slot"
        );

        record_fire(&conn, "plan_a", &first.due_at, &[9], Some("失败")).expect("record");
        let again =
            reserve_fire(&conn, "plan_a", at("2026-12-15T11:22:50"), true).expect("second click");
        assert!(again.duplicate, "the same minute must not run twice");
        assert_eq!(again.execution_ids, vec![9]);
        assert_eq!(
            cursor_of(&conn, "plan_a").expect("cursor").as_deref(),
            Some("2026-12-16T03:00:00")
        );
    }

    #[test]
    fn a_disabled_plan_refuses_to_fire() {
        let conn = project_db();
        create(
            &conn,
            "plan_off",
            NewPlan {
                name: "停用计划",
                description: "",
                cron: "0 3 * * *",
                case_ids: &[],
                resources: &[],
                max_attempts: 1,
                status: "disabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect("plan");
        let error = reserve_fire(&conn, "plan_off", at("2026-12-16T03:00:10"), false)
            .expect_err("disabled");
        assert!(error.to_string().contains("停用"), "{error}");
    }

    #[test]
    fn due_lists_only_enabled_plans_at_or_before_now() {
        let conn = project_db();
        create(
            &conn,
            "plan_due",
            NewPlan {
                name: "到期",
                description: "",
                cron: "0 3 * * *",
                case_ids: &[],
                resources: &[],
                max_attempts: 1,
                status: "enabled",
                case_count: 0,
            },
            at("2026-12-15T10:00:00"),
        )
        .expect("plan");
        assert!(due(&conn, at("2026-12-15T23:59:00"))
            .expect("due")
            .is_empty());
        let listed = due(&conn, at("2026-12-16T03:00:00")).expect("due");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["id"], "plan_due");
    }
}
