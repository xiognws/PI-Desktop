//! `autotest.plans.fire`: one fire reserves its due slot, takes the plan's
//! benches, runs every case's scripts with the plan's retry budget and records
//! what it produced.
//!
//! The reservation rules (`reserve_fire`, `undo_fire`, `record_fire`) live in
//! `autotest-db::plans`, shared with the engine route, so the idempotency key
//! (`plan_fires(plan_id, due_at)`) and the cursor move are one implementation.
//! A bench conflict gives the reservation back before answering 409 — the retry
//! after freeing the rig must not look like a duplicate of a fire that never
//! ran.

use std::path::Path;

use serde_json::{json, Value};

use super::executor::run_with_attempts;
use super::leases;
use super::read::{open_project, ReadError};

fn plan_error(error: autotest_db::plans::PlanError) -> ReadError {
    use autotest_db::plans::PlanError;
    match error {
        PlanError::NotFound(text) => ReadError::NotFound(text),
        PlanError::Conflict(text) => ReadError::Conflict(text),
        PlanError::BadRequest(text) => ReadError::Invalid(text),
        PlanError::Db(error) => ReadError::Internal(error.to_string()),
    }
}

fn now_local() -> chrono::NaiveDateTime {
    chrono::Local::now().naive_local()
}

fn run_plan(
    data_dir: &Path,
    project_id: &str,
    receipt: &autotest_db::plans::FireReceipt,
) -> Result<(Vec<Value>, Vec<String>, Vec<String>), ReadError> {
    let mut executions: Vec<Value> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    let mut statuses: Vec<String> = Vec::new();
    for case_id in &receipt.case_ids {
        let Some(conn) = open_project(data_dir, project_id)? else {
            missing.push(case_id.clone());
            continue;
        };
        let scripts = autotest_db::rows::query_rows(
            &conn,
            "SELECT * FROM scripts WHERE case_id = ?1 ORDER BY created_at ASC",
            [case_id],
        )
        .map_err(|error| ReadError::Internal(format!("scripts: {error}")))?;
        if scripts.is_empty() {
            missing.push(case_id.clone());
            continue;
        }
        for script in &scripts {
            let Some(script_id) = script.get("id").and_then(Value::as_str) else {
                continue;
            };
            let outcome = run_with_attempts(
                data_dir,
                project_id,
                script_id,
                300,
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
                )
                .map_err(|error| ReadError::Internal(format!("executions: {error}")))?;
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
    Ok((executions, missing, statuses))
}

/// Fire one plan. `manual` is "run it now": the due check is skipped and the
/// scheduled cursor stays where it was.
pub fn fire(
    data_dir: &Path,
    project_id: &str,
    plan_id: &str,
    manual: bool,
) -> Result<Value, ReadError> {
    let Some(conn) = open_project(data_dir, project_id)? else {
        return Err(ReadError::NotFound("项目数据库不存在".to_string()));
    };
    let now = now_local();
    let receipt =
        autotest_db::plans::reserve_fire(&conn, plan_id, now, manual).map_err(plan_error)?;
    if receipt.duplicate {
        return Ok(json!({
            "ok": true,
            "summary": format!("计划 {plan_id} 这一轮已经触发过，不重复执行"),
            "data": {
                "duplicate": true,
                "fire": receipt.to_json(),
                "executions": [],
                "missing_cases": [],
                "statuses": [],
            },
            "refs": [{ "kind": "plan", "id": plan_id }],
        }));
    }

    // Take every bench the plan named before running anything: a plan either
    // holds all of them or answers 409 naming the holder, never half a plan.
    let held = match leases::acquire(&conn, &receipt.resources, "plan_fire", 1800, now) {
        Ok(taken) => taken,
        Err(error) => {
            if let Err(undo) = autotest_db::plans::undo_fire(
                &conn,
                plan_id,
                &receipt.due_at,
                receipt.previous_cursor.as_deref(),
                receipt.previous_last_run.as_deref(),
            ) {
                tracing::warn!(plan = %plan_id, detail = %undo, "fire undo failed");
            }
            return Err(error);
        }
    };
    // The scripts this fire launches run in this process and must not conflict
    // with the fire's own leases.
    leases::mark_plan_held(project_id, &receipt.resources);
    let outcome = run_plan(data_dir, project_id, &receipt);
    leases::clear_plan_held(project_id, &receipt.resources);
    leases::release(&conn, &held, now_local());
    let (executions, missing, statuses) = outcome?;

    let execution_ids: Vec<i64> = executions
        .iter()
        .filter_map(|item| item.get("execution_id").and_then(Value::as_i64))
        .collect();
    let last_result = statuses.last().cloned();
    autotest_db::plans::record_fire(
        &conn,
        plan_id,
        &receipt.due_at,
        &execution_ids,
        last_result.as_deref(),
    )
    .map_err(plan_error)?;

    Ok(json!({
        "ok": true,
        "summary": format!("计划 {plan_id} 已触发：{} 个执行", execution_ids.len()),
        "data": {
            "duplicate": false,
            "fire": receipt.to_json(),
            "executions": executions,
            "missing_cases": missing,
            "statuses": statuses,
        },
        "refs": [{ "kind": "plan", "id": plan_id }],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::autotest::paths;

    fn setup(dir: &Path, id: &str) -> (std::path::PathBuf, rusqlite::Connection) {
        let project = paths::projects_dir(dir).join(id);
        std::fs::create_dir_all(project.join("scripts")).unwrap();
        std::fs::write(
            project.join("project.json"),
            format!(r#"{{"name":"{id}"}}"#),
        )
        .unwrap();
        let db_path = project.join("data.db");
        let conn = autotest_db::open(&db_path).unwrap();
        autotest_db::ensure_project(&conn).unwrap();
        (project, conn)
    }

    #[test]
    fn a_fire_without_an_engine_is_refused_before_anything_runs() {
        let dir = tempfile::tempdir().unwrap();
        let (_project, conn) = setup(dir.path(), "proj_pf");
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, case_ids) VALUES ('plan_x', 'x', '', 'enabled', '[]')",
            [],
        )
        .unwrap();
        // No engine binary: planning a case that has no script still answers a
        // duplicate-free envelope, and a missing plan is NotFound.
        let missing = fire(dir.path(), "proj_pf", "plan_missing", true).unwrap_err();
        assert!(
            matches!(missing, ReadError::NotFound(ref text) if text == "计划不存在: plan_missing")
        );
        let empty = fire(dir.path(), "proj_pf", "plan_x", true).expect("empty plan");
        assert_eq!(empty["data"]["duplicate"], json!(false));
        assert_eq!(empty["data"]["executions"], json!([]));
        let again = fire(dir.path(), "proj_pf", "plan_x", true).expect("again");
        assert_eq!(
            again["data"]["duplicate"],
            json!(true),
            "same minute is the recorded slot"
        );
    }

    /// Real child: retry attempts, plan fire, bench inheritance and duplicate.
    /// Runs only when `PI_AUTOTEST_ENGINE` points at an engine binary.
    #[test]
    fn attempts_and_a_plan_fire_share_the_same_bench_and_slot_rules() {
        let Some(engine) = std::env::var_os("PI_AUTOTEST_ENGINE") else {
            return;
        };
        assert!(Path::new(&engine).is_file());
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path();
        let (project, conn) = setup(data_dir, "proj_pf2");
        conn.execute(
            "INSERT INTO test_cases (id, title, status) VALUES ('case_p', '计划用例', '未执行')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO resources (id, name, kind, enabled, created_at) VALUES ('res_p', 'bench_p', 'bench', 1, '2026-12-15T10:00:00')",
            [],
        )
        .unwrap();
        let bad_path = project.join("scripts").join("bad.txt");
        std::fs::write(
            &bad_path,
            if cfg!(windows) { "exit /b 3" } else { "exit 3" },
        )
        .unwrap();
        conn.execute(
            "INSERT INTO scripts (id, case_id, name, language, filepath, resources) VALUES ('s_bad', 'case_p', 'bad', 'command', ?1, '[\"bench_p\"]')",
            [bad_path.to_string_lossy().to_string()],
        )
        .unwrap();

        // Three attempts of a failing script: three rows, attempt 1/2/3.
        let retried =
            crate::autotest::executor::run_with_attempts(data_dir, "proj_pf2", "s_bad", 30, 3)
                .expect("retry");
        assert_eq!(retried["attempts_used"], json!(3), "{retried}");
        assert_eq!(retried["final_status"], json!("fail"));
        assert_eq!(retried["flaky_within_run"], json!(false));
        let attempts: Vec<i64> = conn
            .prepare("SELECT attempt FROM execution_cases WHERE case_id = 'case_p' ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(attempts, vec![1, 2, 3], "each row keeps its attempt");

        // A plan that names the same bench its script declares: the fire holds
        // it, the script inherits it, and the bench is free afterwards.
        conn.execute(
            "UPDATE scripts SET resources = '[\"bench_p\"]' WHERE id = 's_bad'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, case_ids, max_attempts, resource_requirements)              VALUES ('plan_p', '计划', '', 'enabled', '[\"case_p\"]', 1, '[\"bench_p\"]')",
            [],
        )
        .unwrap();
        let fired = fire(data_dir, "proj_pf2", "plan_p", true).expect("fire");
        assert_eq!(fired["data"]["duplicate"], json!(false), "{fired}");
        assert_eq!(
            fired["data"]["executions"].as_array().map(Vec::len),
            Some(1),
            "{fired}"
        );
        // Run with a passing script instead for the happy path.
        let ok_path = project.join("scripts").join("ok.txt");
        std::fs::write(&ok_path, "echo plan-ok").unwrap();
        conn.execute(
            "UPDATE scripts SET filepath = ?1 WHERE id = 's_bad'",
            [ok_path.to_string_lossy().to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, case_ids, max_attempts, resource_requirements)              VALUES ('plan_q', '计划二', '', 'enabled', '[\"case_p\"]', 2, '[\"bench_p\"]')",
            [],
        )
        .unwrap();
        let second = fire(data_dir, "proj_pf2", "plan_q", true).expect("fire 2");
        assert_eq!(second["data"]["statuses"], json!(["pass"]), "{second}");
        let plan_id: Option<String> = conn
            .query_row(
                "SELECT plan_id FROM executions WHERE id = ?1",
                [second["data"]["executions"][0]["execution_id"]
                    .as_i64()
                    .unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(plan_id.as_deref(), Some("plan_q"));
        let open: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resource_leases WHERE released_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(open, 0, "fire releases its bench");

        // Someone else holds the plan's bench: 409 naming the holder and the
        // reservation is undone, so a later fire is not a duplicate.
        conn.execute(
            "INSERT INTO test_plans (id, name, cron, status, case_ids, resource_requirements)              VALUES ('plan_r', '计划三', '', 'enabled', '[\"case_p\"]', '[\"bench_p\"]')",
            [],
        )
        .unwrap();
        let held = crate::autotest::leases::acquire(
            &conn,
            &["bench_p".to_string()],
            "nightly_fire",
            600,
            chrono::Local::now().naive_local(),
        )
        .unwrap();
        let blocked = fire(data_dir, "proj_pf2", "plan_r", true).unwrap_err();
        assert!(
            matches!(blocked, ReadError::Conflict(ref text) if text.contains("bench_p") && text.contains("nightly_fire")),
            "{blocked}"
        );
        crate::autotest::leases::release(&conn, &held, chrono::Local::now().naive_local());
        let retried_fire = fire(data_dir, "proj_pf2", "plan_r", true).expect("fire after release");
        assert_eq!(retried_fire["data"]["duplicate"], json!(false));
    }
}
