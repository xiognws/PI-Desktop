//! Bench leases while the host runs a script (ADR 0413 step D5).
//!
//! Same rules as the engine's `workflow::resources` — a lease is exclusive
//! until released or expired, expiry is judged on read, a conflict names the
//! current holder — ported here because the host now owns the run: the engine
//! child skips its own lease gate under `--stdio-exec`. The table is
//! `autotest-db`'s, so both writers see the same rows.
//!
//! A conflicted acquire releases whatever it already took, so a half-taken set
//! never pins a bench nobody is using.

use chrono::{Duration, NaiveDateTime};
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;

use super::read::ReadError;

/// The stamp format the lease columns carry (`cron::stamp` in `autotest-db`).
fn stamp(at: NaiveDateTime) -> String {
    at.format("%Y-%m-%dT%H:%M:%S").to_string()
}

pub fn now_local() -> NaiveDateTime {
    chrono::Local::now().naive_local()
}

/// The benches a script declares (`scripts.resources`, a JSON array of names).
pub fn script_resources(script: &Value) -> Vec<String> {
    let parsed = match script.get("resources") {
        Some(Value::Array(items)) => Some(
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .collect::<Vec<String>>(),
        ),
        Some(Value::String(text)) => serde_json::from_str::<Vec<String>>(text).ok(),
        _ => None,
    };
    parsed
        .unwrap_or_default()
        .into_iter()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .collect()
}

fn conflict_message(name: &str, holder: &str, expires_at: Option<&str>) -> String {
    match expires_at {
        Some(until) => format!("WAITING_RESOURCE：资源 {name} 正被 {holder} 占用（至 {until}）"),
        None => format!("WAITING_RESOURCE：资源 {name} 正被 {holder} 占用（未设到期）"),
    }
}

/// Benches a plan fire in this process already holds. A script the fire
/// launches must not conflict with the fire that launched it (the engine kept
/// the same shortcut in `AppState::held_resources`); anything else — including
/// another single run in this process — is still decided by the lease table.
fn plan_held() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static HELD: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    HELD.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()))
}

fn plan_key(project_id: &str, name: &str) -> String {
    format!("{project_id}:{name}")
}

pub fn mark_plan_held(project_id: &str, names: &[String]) {
    let mut held = plan_held().lock().expect("plan-held lock");
    for name in names {
        held.insert(plan_key(project_id, name));
    }
}

pub fn clear_plan_held(project_id: &str, names: &[String]) {
    let mut held = plan_held().lock().expect("plan-held lock");
    for name in names {
        held.remove(&plan_key(project_id, name));
    }
}

fn is_plan_held(project_id: &str, name: &str) -> bool {
    plan_held()
        .lock()
        .expect("plan-held lock")
        .contains(&plan_key(project_id, name))
}

/// What a script run takes: the benches it names, minus the ones an enclosing
/// plan fire in this process already holds.
pub fn acquire_for_run(
    conn: &Connection,
    project_id: &str,
    names: &[String],
    holder: &str,
    ttl_secs: i64,
    now: NaiveDateTime,
) -> Result<Vec<(String, i64)>, ReadError> {
    let wanted: Vec<String> = names
        .iter()
        .filter(|name| !is_plan_held(project_id, name))
        .cloned()
        .collect();
    acquire(conn, &wanted, holder, ttl_secs, now)
}

/// Take every bench in `names` for `holder`. `409`-shaped conflicts and `404`
/// for an unknown or disabled resource are `ReadError`s, as the engine answers.
pub fn acquire(
    conn: &Connection,
    names: &[String],
    holder: &str,
    ttl_secs: i64,
    now: NaiveDateTime,
) -> Result<Vec<(String, i64)>, ReadError> {
    let mut taken: Vec<(String, i64)> = Vec::new();
    for name in names {
        match acquire_one(conn, name, holder, ttl_secs, now) {
            Ok(lease_id) => taken.push((name.clone(), lease_id)),
            Err(error) => {
                release(conn, &taken, now);
                return Err(error);
            }
        }
    }
    Ok(taken)
}

fn acquire_one(
    conn: &Connection,
    name: &str,
    holder: &str,
    ttl_secs: i64,
    now: NaiveDateTime,
) -> Result<i64, ReadError> {
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|error| ReadError::Internal(format!("resource lease: {error}")))?;
    let outcome = (|| -> Result<i64, ReadError> {
        let resource_id: Option<String> = conn
            .query_row(
                "SELECT id FROM resources WHERE name = ?1 AND enabled = 1",
                [name],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| ReadError::Internal(format!("resources: {error}")))?;
        let Some(resource_id) = resource_id else {
            return Err(ReadError::NotFound(format!("资源不存在或已停用: {name}")));
        };
        let at = stamp(now);
        let held: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT holder, expires_at FROM resource_leases \
                 WHERE resource_id = ?1 AND released_at IS NULL \
                 AND (expires_at IS NULL OR expires_at > ?2) ORDER BY id LIMIT 1",
                rusqlite::params![resource_id, at],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(|error| ReadError::Internal(format!("resource_leases: {error}")))?;
        if let Some((holder_now, expires_now)) = held {
            return Err(ReadError::Conflict(conflict_message(
                name,
                &holder_now,
                expires_now.as_deref(),
            )));
        }
        let expires_at = if ttl_secs > 0 {
            Some(stamp(now + Duration::seconds(ttl_secs)))
        } else {
            None
        };
        conn.execute(
            "INSERT INTO resource_leases (resource_id, execution_id, holder, acquired_at, expires_at) \
             VALUES (?1, NULL, ?2, ?3, ?4)",
            rusqlite::params![resource_id, holder, at, expires_at],
        )
        .map_err(|error| ReadError::Internal(format!("resource_leases: {error}")))?;
        Ok(conn.last_insert_rowid())
    })();
    match outcome {
        Ok(lease_id) => {
            let _ = conn.execute_batch("COMMIT");
            Ok(lease_id)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

/// Give back the leases a run took. Errors are dropped on purpose: a lease
/// that cannot be released now is still bounded by its expiry.
pub fn release(conn: &Connection, taken: &[(String, i64)], now: NaiveDateTime) {
    for (_, lease_id) in taken {
        let _ = conn.execute(
            "UPDATE resource_leases SET released_at = ?1 WHERE id = ?2 AND released_at IS NULL",
            rusqlite::params![stamp(now), lease_id],
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        // `ensure_project` is what installs the resource tables beside the
        // project schema, the same preparation every open runs.
        autotest_db::ensure_project(&conn).expect("schema");
        conn
    }

    fn at(text: &str) -> NaiveDateTime {
        chrono::NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S").expect("stamp")
    }

    #[test]
    fn a_held_bench_is_a_conflict_naming_the_holder_and_release_frees_it() {
        let conn = project_db();
        conn.execute(
            "INSERT INTO resources (id, name, kind, enabled, created_at) VALUES ('res_a', 'bench_a', 'bench', 1, '2026-12-15T10:00:00')",
            [],
        )
        .unwrap();
        let now = at("2026-12-15T10:00:00");
        let taken =
            acquire(&conn, &["bench_a".to_string()], "script_run", 600, now).expect("taken");
        assert_eq!(taken.len(), 1);
        let conflict = acquire(&conn, &["bench_a".to_string()], "other_run", 600, now).unwrap_err();
        assert!(
            matches!(conflict, ReadError::Conflict(ref text) if text.starts_with("WAITING_RESOURCE：资源 bench_a 正被 script_run 占用（至 2026-12-15T10:10:00）")),
            "{conflict}"
        );
        // A half-taken set gives everything back: bench_b stays free.
        conn.execute(
            "INSERT INTO resources (id, name, kind, enabled, created_at) VALUES ('res_b', 'bench_b', 'bench', 1, '2026-12-15T10:00:00')",
            [],
        )
        .unwrap();
        let err = acquire(
            &conn,
            &["bench_b".to_string(), "bench_a".to_string()],
            "third_run",
            600,
            now,
        )
        .unwrap_err();
        assert!(matches!(err, ReadError::Conflict(_)));
        let free: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM resource_leases WHERE released_at IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(free, 1, "only the first run's lease is still open");
        release(&conn, &taken, at("2026-12-15T10:01:00"));
        acquire(&conn, &["bench_a".to_string()], "other_run", 600, now).expect("free again");
    }

    #[test]
    fn an_unknown_bench_is_not_found_and_resources_parse_both_shapes() {
        let conn = project_db();
        let error = acquire(
            &conn,
            &["missing".to_string()],
            "run",
            60,
            at("2026-12-15T10:00:00"),
        )
        .unwrap_err();
        assert!(
            matches!(error, ReadError::NotFound(ref text) if text == "资源不存在或已停用: missing")
        );
        assert_eq!(
            script_resources(&serde_json::json!({"resources": "[\"bench_a\",\" bench_b \"]"})),
            vec!["bench_a".to_string(), "bench_b".to_string()]
        );
        assert!(script_resources(&serde_json::json!({"resources": null})).is_empty());
    }
}
