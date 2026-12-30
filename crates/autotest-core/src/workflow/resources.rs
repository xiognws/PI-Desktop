//! Bench/device resources and their exclusive leases.
//!
//! Two levels, taken from labgrid's Place/Resource idea and nothing more: a
//! role name (`bench_a`, `ecu_uds`, `serial_com7`) and its instance. A lease is
//! exclusive until it is released or expires; a second acquire on a held
//! resource is a conflict that names the current holder, so "who took my rig"
//! is answerable from the database instead of a person's memory.
//!
//! Expiry is checked on read, not by a background sweeper: a lease whose
//! `expires_at` has passed is free for the next acquire, and the row keeps
//! `released_at` empty so the history stays honest.

use chrono::{Duration, NaiveDateTime};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};

use super::cron;

pub fn ensure_tables(conn: &Connection) -> ApiResult<()> {
    conn.execute_batch(crate::schema::RESOURCE_SCHEMA)?;
    Ok(())
}

pub fn list(conn: &Connection, now: NaiveDateTime) -> ApiResult<Vec<Value>> {
    ensure_tables(conn)?;
    let rows = crate::db::query_rows(conn, "SELECT * FROM resources ORDER BY name ASC", [])?;
    let stamp = cron::stamp(now);
    let mut out = Vec::with_capacity(rows.len());
    for mut row in rows {
        let resource_id = row
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let active: Option<(i64, String, Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT id, holder, execution_id, expires_at FROM resource_leases \
                 WHERE resource_id = ?1 AND released_at IS NULL \
                 AND (expires_at IS NULL OR expires_at > ?2) ORDER BY id LIMIT 1",
                rusqlite::params![resource_id, stamp],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()?;
        if let Value::Object(ref mut map) = row {
            map.insert(
                "lease".to_string(),
                match active {
                    Some((lease_id, holder, execution_id, expires_at)) => json!({
                        "lease_id": lease_id,
                        "holder": holder,
                        "execution_id": execution_id,
                        "expires_at": expires_at,
                    }),
                    None => Value::Null,
                },
            );
        }
        out.push(row);
    }
    Ok(out)
}

pub fn create(
    conn: &Connection,
    name: &str,
    kind: &str,
    attrs: &Value,
    now: NaiveDateTime,
) -> ApiResult<Value> {
    ensure_tables(conn)?;
    let name = name.trim();
    if name.is_empty() || name.contains('/') || name.contains('\\') || name == "." || name == ".." {
        return Err(ApiError::bad_request("资源名称不合法"));
    }
    let id = format!("res_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let kind = if kind.trim().is_empty() {
        "bench"
    } else {
        kind.trim()
    };
    let attrs = if attrs.is_object() {
        attrs.clone()
    } else {
        json!({})
    };
    let exists: Option<String> = conn
        .query_row("SELECT id FROM resources WHERE name = ?1", [name], |row| {
            row.get(0)
        })
        .optional()?;
    if let Some(existing) = exists {
        // The name is the identity a plan refers to; a second row with the same
        // name would make `acquire("bench_a")` ambiguous.
        return Err(ApiError::conflict(format!(
            "资源已存在: {name}（{existing}）"
        )));
    }
    conn.execute(
        "INSERT INTO resources (id, name, kind, attrs, enabled, created_at) \
         VALUES (?1, ?2, ?3, ?4, 1, ?5)",
        rusqlite::params![id, name, kind, attrs.to_string(), cron::stamp(now)],
    )?;
    crate::db::query_one(conn, "SELECT * FROM resources WHERE id = ?1", [&id])?
        .ok_or_else(|| ApiError::internal("资源写入后读不到"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseOutcome {
    Acquired {
        lease_id: i64,
        expires_at: Option<String>,
    },
    Conflict {
        holder: String,
        execution_id: Option<i64>,
        expires_at: Option<String>,
    },
}

fn opt_text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(|text| text.to_string())
        .filter(|text| !text.is_empty())
}

/// Take the resource for `holder` until `expires_at`.
///
/// One `BEGIN IMMEDIATE` transaction: the check and the insert cannot be split
/// by another project's acquire, or two runs would both see it free.
pub fn acquire(
    conn: &Connection,
    name: &str,
    holder: &str,
    execution_id: Option<i64>,
    ttl_secs: Option<i64>,
    now: NaiveDateTime,
) -> ApiResult<LeaseOutcome> {
    ensure_tables(conn)?;
    let holder = holder.trim();
    if holder.is_empty() {
        return Err(ApiError::bad_request("holder 不能为空"));
    }
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let outcome = acquire_inner(conn, name, holder, execution_id, ttl_secs, now);
    match outcome {
        Ok(value) => {
            conn.execute_batch("COMMIT")?;
            Ok(value)
        }
        Err(error) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

fn acquire_inner(
    conn: &Connection,
    name: &str,
    holder: &str,
    execution_id: Option<i64>,
    ttl_secs: Option<i64>,
    now: NaiveDateTime,
) -> ApiResult<LeaseOutcome> {
    let Some(resource_id) = conn
        .query_row(
            "SELECT id FROM resources WHERE name = ?1 AND enabled = 1",
            [name],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    else {
        return Err(ApiError::not_found(format!("资源不存在或已停用: {name}")));
    };
    let stamp = cron::stamp(now);
    let held: Option<(String, Option<i64>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT holder, execution_id, expires_at, released_at FROM resource_leases \
             WHERE resource_id = ?1 AND released_at IS NULL \
             AND (expires_at IS NULL OR expires_at > ?2) ORDER BY id LIMIT 1",
            rusqlite::params![resource_id, stamp],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?;
    if let Some((holder_now, execution_now, expires_now, _)) = held {
        return Ok(LeaseOutcome::Conflict {
            holder: holder_now,
            execution_id: execution_now,
            expires_at: expires_now,
        });
    }
    let expires_at = ttl_secs
        .filter(|secs| *secs > 0)
        .map(|secs| cron::stamp(now + Duration::seconds(secs)));
    conn.execute(
        "INSERT INTO resource_leases (resource_id, execution_id, holder, acquired_at, expires_at) \
         VALUES (?1, ?2, ?3, ?4, ?5)",
        rusqlite::params![resource_id, execution_id, holder, stamp, expires_at],
    )?;
    Ok(LeaseOutcome::Acquired {
        lease_id: conn.last_insert_rowid(),
        expires_at,
    })
}

/// Release one lease by id. Releasing an already-released lease answers `false`
/// rather than rewriting its `released_at`.
pub fn release(conn: &Connection, lease_id: i64, now: NaiveDateTime) -> ApiResult<bool> {
    ensure_tables(conn)?;
    let changed = conn.execute(
        "UPDATE resource_leases SET released_at = ?1 WHERE id = ?2 AND released_at IS NULL",
        rusqlite::params![cron::stamp(now), lease_id],
    )?;
    Ok(changed > 0)
}

/// Release every lease an execution still holds. Called by the listener that
/// runs when a run finishes, so a crash cannot pin a bench forever.
pub fn release_for_execution(
    conn: &Connection,
    execution_id: i64,
    now: NaiveDateTime,
) -> ApiResult<usize> {
    ensure_tables(conn)?;
    let changed = conn.execute(
        "UPDATE resource_leases SET released_at = ?1 WHERE execution_id = ?2 AND released_at IS NULL",
        rusqlite::params![cron::stamp(now), execution_id],
    )?;
    Ok(changed)
}

/// The holder name a route should use when the caller did not name one.
pub fn holder_for_execution(execution_id: Option<i64>) -> String {
    match execution_id {
        Some(id) => format!("execution:{id}"),
        None => "manual".to_string(),
    }
}

/// What the conflict response carries, so the caller can say who holds it.
/// The benches a script declares (`scripts.resources`, a JSON array of names).
/// A row written before the column existed simply declares none.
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

/// Take the benches a run needs, one at a time.
///
/// A bench this process already holds for an enclosing run (a plan fire) is not
/// taken twice — otherwise the script a fire launched would conflict with the
/// fire that launched it. Everything else is acquired here and handed back to
/// the caller, which must give it up with [`release_for_run`]. A conflict gives
/// back whatever this call already took, so a half-taken set never leaks.
pub fn acquire_for_run(
    state: &crate::state::AppState,
    conn: &Connection,
    project_id: &str,
    names: &[String],
    holder: &str,
    ttl_secs: i64,
    now: NaiveDateTime,
) -> ApiResult<Vec<(String, i64)>> {
    ensure_tables(conn)?;
    let mut taken: Vec<(String, i64)> = Vec::new();
    for name in names {
        // A plan fire's lease covers the scripts it launches. Any other holder —
        // including another single run in this same process — is a real
        // conflict, decided by the lease table, not by this shortcut.
        if state
            .held_lease(project_id, name)
            .is_some_and(|(_, holder)| holder == "plan_fire")
        {
            continue;
        }
        match acquire(conn, name, holder, None, Some(ttl_secs), now) {
            Ok(LeaseOutcome::Acquired { lease_id, .. }) => {
                state.hold_resource(project_id, name, lease_id, holder);
                taken.push((name.clone(), lease_id));
            }
            Ok(LeaseOutcome::Conflict {
                holder: owner,
                expires_at,
                ..
            }) => {
                release_for_run(state, conn, project_id, &taken, now);
                return Err(ApiError::conflict(conflict_message(
                    name,
                    &owner,
                    expires_at.as_deref(),
                )));
            }
            Err(error) => {
                release_for_run(state, conn, project_id, &taken, now);
                return Err(error);
            }
        }
    }
    Ok(taken)
}

/// Give back what [`acquire_for_run`] took. A lease that is already gone counts
/// as released.
pub fn release_for_run(
    state: &crate::state::AppState,
    conn: &Connection,
    project_id: &str,
    taken: &[(String, i64)],
    now: NaiveDateTime,
) {
    for (name, lease_id) in taken {
        let _ = release(conn, *lease_id, now);
        state.drop_resource(project_id, name);
    }
}

pub fn conflict_message(name: &str, holder: &str, expires_at: Option<&str>) -> String {
    match expires_at {
        Some(until) => format!("WAITING_RESOURCE：资源 {name} 正被 {holder} 占用（至 {until}）"),
        None => format!("WAITING_RESOURCE：资源 {name} 正被 {holder} 占用（未设到期）"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("schema");
        ensure_tables(&conn).expect("resource tables");
        conn
    }

    fn at(text: &str) -> NaiveDateTime {
        cron::parse_stamp(text).expect("stamp")
    }

    #[test]
    fn a_held_resource_is_a_conflict_that_names_the_holder() {
        let conn = project_db();
        create(
            &conn,
            "bench_a",
            "bench",
            &json!({}),
            at("2026-12-15T10:00:00"),
        )
        .expect("create");
        let first = acquire(
            &conn,
            "bench_a",
            "run_1",
            Some(11),
            Some(600),
            at("2026-12-15T10:00:00"),
        )
        .expect("acquire");
        let lease_id = match first {
            LeaseOutcome::Acquired { lease_id, .. } => lease_id,
            other => panic!("expected acquired, got {other:?}"),
        };
        let second = acquire(
            &conn,
            "bench_a",
            "run_2",
            Some(12),
            None,
            at("2026-12-15T10:01:00"),
        )
        .expect("acquire");
        match second {
            LeaseOutcome::Conflict {
                holder,
                execution_id,
                expires_at,
            } => {
                assert_eq!(holder, "run_1");
                assert_eq!(execution_id, Some(11));
                assert_eq!(expires_at.as_deref(), Some("2026-12-15T10:10:00"));
            }
            other => panic!("expected conflict, got {other:?}"),
        }

        // Releasing frees it for the next holder.
        assert!(release(&conn, lease_id, at("2026-12-15T10:02:00")).expect("release"));
        assert!(!release(&conn, lease_id, at("2026-12-15T10:02:00")).expect("idempotent release"));
        let third = acquire(
            &conn,
            "bench_a",
            "run_2",
            None,
            None,
            at("2026-12-15T10:03:00"),
        )
        .expect("acquire");
        assert!(matches!(third, LeaseOutcome::Acquired { .. }));
    }

    /// An expired lease is free on read — no sweeper needed — and the row stays
    /// for the history.
    #[test]
    fn an_expired_lease_can_be_taken_and_the_row_stays() {
        let conn = project_db();
        create(
            &conn,
            "bench_a",
            "bench",
            &json!({}),
            at("2026-12-15T10:00:00"),
        )
        .expect("create");
        acquire(
            &conn,
            "bench_a",
            "run_1",
            Some(11),
            Some(60),
            at("2026-12-15T10:00:00"),
        )
        .expect("acquire");
        // 10:01:01 is past the 10:01:00 expiry.
        let next = acquire(
            &conn,
            "bench_a",
            "run_2",
            Some(12),
            None,
            at("2026-12-15T10:01:01"),
        )
        .expect("acquire");
        assert!(matches!(next, LeaseOutcome::Acquired { .. }));
        let rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM resource_leases", [], |row| row.get(0))
            .expect("count");
        assert_eq!(rows, 2);
    }

    #[test]
    fn finishing_an_execution_releases_its_leases() {
        let conn = project_db();
        create(
            &conn,
            "ecu_uds",
            "ecu",
            &json!({}),
            at("2026-12-15T10:00:00"),
        )
        .expect("create");
        acquire(
            &conn,
            "ecu_uds",
            "execution:5",
            Some(5),
            None,
            at("2026-12-15T10:00:00"),
        )
        .expect("acquire");
        let released = release_for_execution(&conn, 5, at("2026-12-15T10:00:05")).expect("release");
        assert_eq!(released, 1);
        let again = release_for_execution(&conn, 5, at("2026-12-15T10:00:06")).expect("release");
        assert_eq!(again, 0);
    }

    #[test]
    fn the_same_name_cannot_be_created_twice_and_names_are_validated() {
        let conn = project_db();
        create(
            &conn,
            "bench_a",
            "bench",
            &json!({}),
            at("2026-12-15T10:00:00"),
        )
        .expect("create");
        let duplicate = create(
            &conn,
            "bench_a",
            "bench",
            &json!({}),
            at("2026-12-15T10:00:00"),
        )
        .expect_err("duplicate");
        assert!(
            duplicate.detail.contains("资源已存在"),
            "{}",
            duplicate.detail
        );
        assert!(create(&conn, " ", "bench", &json!({}), at("2026-12-15T10:00:00")).is_err());
        assert!(create(
            &conn,
            "../x",
            "bench",
            &json!({}),
            at("2026-12-15T10:00:00")
        )
        .is_err());
    }
}
