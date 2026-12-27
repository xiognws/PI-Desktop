//! The fire half of execution plans: reserving a due slot, moving the cursor,
//! and recording what the fire produced.
//!
//! Ported out of the engine's `workflow::plans` so the host can fire a plan
//! itself (ADR 0413 step D5) without a second copy of the idempotency rules:
//! firing and moving the cursor are one `BEGIN IMMEDIATE` transaction, and
//! `plan_fires(plan_id, due_at)` is the idempotency key — a second fire of the
//! same slot returns the recorded fire and runs nothing.

use chrono::NaiveDateTime;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::cron;
use crate::rows::{query_one, query_rows};
use crate::{Error, PLAN_FIRES_SCHEMA};

/// The refusals a fire can give, kept separate from any HTTP type so the engine
/// and the host each map them to their own error shape.
#[derive(Debug)]
pub enum PlanError {
    NotFound(String),
    Conflict(String),
    BadRequest(String),
    Db(Error),
}

impl std::fmt::Display for PlanError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PlanError::NotFound(text) | PlanError::Conflict(text) | PlanError::BadRequest(text) => {
                formatter.write_str(text)
            }
            PlanError::Db(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for PlanError {}

impl From<Error> for PlanError {
    fn from(error: Error) -> Self {
        PlanError::Db(error)
    }
}

impl From<rusqlite::Error> for PlanError {
    fn from(error: rusqlite::Error) -> Self {
        PlanError::Db(Error::Sqlite(error))
    }
}

fn ensure_tables(conn: &Connection) -> Result<(), PlanError> {
    conn.execute_batch(PLAN_FIRES_SCHEMA)?;
    Ok(())
}

fn json_list(text: Option<&str>) -> Vec<String> {
    let Some(text) = text else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<Value>>(text)
        .map(|items| {
            items
                .into_iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn plan_row(conn: &Connection, id: &str) -> Result<Option<Value>, PlanError> {
    Ok(query_one(
        conn,
        "SELECT * FROM test_plans WHERE id = ?1",
        [id],
    )?)
}

fn parse_case_ids(row: &Value) -> Vec<String> {
    let raw = row.get("case_ids").and_then(Value::as_str);
    json_list(raw)
}

fn cursor_for(cron_expr: &str, after: NaiveDateTime) -> Result<Option<String>, PlanError> {
    if cron_expr.trim().is_empty() {
        return Ok(None);
    }
    let parsed = cron::parse(cron_expr)
        .map_err(|error| PlanError::BadRequest(format!("非法 cron 表达式：{error}")))?;
    Ok(parsed.next_after(after).map(cron::stamp))
}

/// Truncate to the minute: a due slot is "this minute", not "this instant".
trait MinuteFloor {
    fn with_second_zero(self) -> NaiveDateTime;
}

impl MinuteFloor for NaiveDateTime {
    fn with_second_zero(self) -> NaiveDateTime {
        use chrono::Timelike;
        self.with_second(0)
            .and_then(|value| value.with_nanosecond(0))
            .unwrap_or(self)
    }
}

/// What one `fire` reserved: the due slot, the next cursor, and the case set.
#[derive(Debug, Clone)]
pub struct FireReceipt {
    pub plan_id: String,
    pub due_at: String,
    pub duplicate: bool,
    pub case_ids: Vec<String>,
    pub next_run_at: Option<String>,
    pub max_attempts: i64,
    pub resources: Vec<String>,
    pub execution_ids: Vec<i64>,
    pub previous_cursor: Option<String>,
    pub previous_last_run: Option<String>,
}

impl FireReceipt {
    pub fn to_json(&self) -> Value {
        json!({
            "plan_id": self.plan_id,
            "due_at": self.due_at,
            "duplicate": self.duplicate,
            "case_ids": self.case_ids,
            "next_run_at": self.next_run_at,
            "max_attempts": self.max_attempts,
            "resources": self.resources,
            "execution_ids": self.execution_ids,
        })
    }
}

/// Reserve the due slot: one transaction creates the fire record and moves the
/// plan's cursor. A second call for the same `(plan_id, due_at)` returns the
/// recorded fire instead of running the batch again.
pub fn reserve_fire(
    conn: &Connection,
    plan_id: &str,
    now: NaiveDateTime,
    manual: bool,
) -> Result<FireReceipt, PlanError> {
    ensure_tables(conn)?;
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let outcome = reserve_inner(conn, plan_id, now, manual);
    match outcome {
        Ok(receipt) => {
            conn.execute_batch("COMMIT")?;
            Ok(receipt)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn reserve_inner(
    conn: &Connection,
    plan_id: &str,
    now: NaiveDateTime,
    manual: bool,
) -> Result<FireReceipt, PlanError> {
    let Some(plan) = plan_row(conn, plan_id)? else {
        return Err(PlanError::NotFound(format!("计划不存在: {plan_id}")));
    };
    let status = plan
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("enabled");
    if status != "enabled" {
        return Err(PlanError::Conflict(format!(
            "计划已停用（status={status}），不能触发"
        )));
    }
    let cursor = plan
        .get("next_run_at")
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(|text| text.to_string());
    let stamp_now = cron::stamp(now);
    if !manual {
        if let Some(cursor) = &cursor {
            if cursor.as_str() > stamp_now.as_str() {
                return Err(PlanError::Conflict(format!(
                    "计划尚未到期（下次 {cursor}）；要立刻执行请传 manual=true"
                )));
            }
        }
    }
    let due_at = match &cursor {
        Some(cursor) if !manual => cursor.clone(),
        Some(_) | None => cron::stamp(now.with_second_zero()),
    };
    let case_ids = parse_case_ids(&plan);
    let max_attempts = plan
        .get("max_attempts")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .clamp(1, 5);
    let resources = json_list(plan.get("resource_requirements").and_then(Value::as_str));

    let existing: Option<String> = conn
        .query_row(
            "SELECT execution_ids FROM plan_fires WHERE plan_id = ?1 AND due_at = ?2",
            rusqlite::params![plan_id, due_at],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(recorded) = existing {
        let next_run_at = plan
            .get("next_run_at")
            .and_then(Value::as_str)
            .map(|text| text.to_string());
        return Ok(FireReceipt {
            plan_id: plan_id.to_string(),
            due_at,
            duplicate: true,
            case_ids,
            next_run_at,
            max_attempts,
            resources,
            execution_ids: json_list(Some(recorded.as_str()))
                .iter()
                .filter_map(|text| text.parse::<i64>().ok())
                .collect(),
            previous_cursor: None,
            previous_last_run: None,
        });
    }

    let cron_expr = plan.get("cron").and_then(Value::as_str).unwrap_or("");
    let next_run_at = if manual && cursor.is_some() {
        cursor.clone()
    } else {
        cursor_for(cron_expr, now)?
    };
    conn.execute(
        "INSERT INTO plan_fires (plan_id, due_at, execution_ids, created_at) VALUES (?1, ?2, '[]', ?3)",
        rusqlite::params![plan_id, due_at, cron::stamp(now)],
    )?;
    conn.execute(
        "UPDATE test_plans SET last_run = ?1, next_run_at = ?2 WHERE id = ?3",
        rusqlite::params![cron::stamp(now), next_run_at, plan_id],
    )?;
    Ok(FireReceipt {
        plan_id: plan_id.to_string(),
        due_at,
        duplicate: false,
        case_ids,
        next_run_at,
        max_attempts,
        resources,
        execution_ids: Vec::new(),
        previous_cursor: cursor.clone(),
        previous_last_run: plan
            .get("last_run")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// Give back a reservation that could not start its run (bench conflict): the
/// retry after freeing the bench must not look like a duplicate of a fire that
/// never ran.
pub fn undo_fire(
    conn: &Connection,
    plan_id: &str,
    due_at: &str,
    previous_cursor: Option<&str>,
    previous_last_run: Option<&str>,
) -> Result<bool, PlanError> {
    ensure_tables(conn)?;
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let outcome = (|| -> Result<bool, PlanError> {
        let removed = conn.execute(
            "DELETE FROM plan_fires WHERE plan_id = ?1 AND due_at = ?2 AND execution_ids = '[]'",
            rusqlite::params![plan_id, due_at],
        )?;
        if removed > 0 {
            conn.execute(
                "UPDATE test_plans SET next_run_at = ?1, last_run = ?2 WHERE id = ?3",
                rusqlite::params![previous_cursor, previous_last_run, plan_id],
            )?;
        }
        Ok(removed > 0)
    })();
    match outcome {
        Ok(undone) => {
            conn.execute_batch("COMMIT")?;
            Ok(undone)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

/// Record which executions the fire produced and what the batch came to.
pub fn record_fire(
    conn: &Connection,
    plan_id: &str,
    due_at: &str,
    execution_ids: &[i64],
    last_result: Option<&str>,
) -> Result<(), PlanError> {
    let encoded = json!(execution_ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>())
    .to_string();
    conn.execute(
        "UPDATE plan_fires SET execution_ids = ?1 WHERE plan_id = ?2 AND due_at = ?3",
        rusqlite::params![encoded, plan_id, due_at],
    )?;
    if let Some(result) = last_result {
        conn.execute(
            "UPDATE test_plans SET last_result = ?1 WHERE id = ?2",
            rusqlite::params![result, plan_id],
        )?;
    }
    Ok(())
}

/// Every enabled plan whose cursor is at or before `now`.
pub fn due(conn: &Connection, now: NaiveDateTime) -> Result<Vec<Value>, PlanError> {
    ensure_tables(conn)?;
    let stamp = cron::stamp(now);
    Ok(query_rows(
        conn,
        "SELECT * FROM test_plans WHERE status = 'enabled' \
         AND COALESCE(next_run_at, '') != '' AND next_run_at <= ?1 \
         ORDER BY next_run_at ASC",
        [stamp],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        crate::ensure_project(&conn).expect("schema");
        conn
    }

    fn at(text: &str) -> NaiveDateTime {
        chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S").expect("stamp")
    }

    #[test]
    fn a_fire_advances_the_cursor_once_and_a_second_fire_is_a_duplicate() {
        let conn = project_db();
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, case_ids, max_attempts, resource_requirements) \
             VALUES ('plan_a', '夜间回归', '0 3 * * *', 'enabled', '[\"case_1\"]', 2, '[\"bench_a\"]')",
            [],
        )
        .unwrap();
        let first = reserve_fire(&conn, "plan_a", at("2026-12-16T03:00:10"), false).expect("fire");
        assert!(!first.duplicate);
        assert_eq!(first.case_ids, vec!["case_1".to_string()]);
        assert_eq!(first.max_attempts, 2);
        assert_eq!(first.resources, vec!["bench_a".to_string()]);
        assert_eq!(first.due_at, "2026-12-16T03:00:00");
        assert!(first
            .next_run_at
            .as_deref()
            .unwrap()
            .starts_with("2026-12-17T03:00"));
        record_fire(&conn, "plan_a", &first.due_at, &[7], Some("通过")).expect("record");
        // The cursor moved, so a scheduled fire in the same minute is refused…
        let early = reserve_fire(&conn, "plan_a", at("2026-12-16T03:00:50"), false).unwrap_err();
        assert!(early.to_string().contains("尚未到期"), "{early}");
        // …while the same slot fired again by hand is the recorded fire.
        let again = reserve_fire(&conn, "plan_a", at("2026-12-16T03:00:50"), true).expect("again");
        assert!(again.duplicate, "same slot is the recorded fire");
        assert_eq!(again.execution_ids, vec![7]);
    }

    #[test]
    fn a_manual_fire_keeps_the_schedule_and_undo_gives_the_slot_back() {
        let conn = project_db();
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, next_run_at, case_ids) \
             VALUES ('plan_m', '每周', '0 3 * * *', 'enabled', '2026-12-20T03:00:00', '[\"c\"]')",
            [],
        )
        .unwrap();
        let receipt =
            reserve_fire(&conn, "plan_m", at("2026-12-15T11:22:30"), true).expect("manual fire");
        assert_eq!(receipt.next_run_at.as_deref(), Some("2026-12-20T03:00:00"));
        assert!(undo_fire(
            &conn,
            "plan_m",
            &receipt.due_at,
            Some("2026-12-20T03:00:00"),
            None
        )
        .expect("undo"));
        let after = plan_row(&conn, "plan_m").unwrap().unwrap();
        assert_eq!(
            after.get("next_run_at").and_then(Value::as_str),
            Some("2026-12-20T03:00:00")
        );
        let error =
            reserve_fire(&conn, "plan_missing", at("2026-12-15T11:22:30"), true).unwrap_err();
        assert!(matches!(error, PlanError::NotFound(_)));
        conn.execute(
            "UPDATE test_plans SET status = 'disabled' WHERE id = 'plan_m'",
            [],
        )
        .unwrap();
        let disabled = reserve_fire(&conn, "plan_m", at("2026-12-15T11:22:30"), true).unwrap_err();
        assert!(matches!(disabled, PlanError::Conflict(ref text) if text.contains("计划已停用")));
    }
}
