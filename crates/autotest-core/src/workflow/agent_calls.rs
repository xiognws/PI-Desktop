//! The model-call ledger: one row per completion the workflow asked for.
//!
//! The table shipped with the executor work and nothing ever wrote to it, so the
//! platform could not answer the only question it exists for: what did this run
//! spend on the model, and which answers did a human keep. This module is the
//! write path.
//!
//! Records are keyed by a caller-supplied `request_id`. A plugin that retries a
//! completion after a timeout sends the same id and gets the same row back instead
//! of a second charge in the ledger — the answer to "did this already run" must
//! never be a duplicate count. `accepted` starts false and is written later, when
//! a person decides whether the generated case or script is kept; recording it up
//! front would let the generator grade its own homework.

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::db;
use crate::error::{ApiError, ApiResult};

/// One completion the caller is about to be charged for.
pub struct NewCall<'a> {
    /// Caller-supplied idempotency key. Required: without it a retry cannot be
    /// told from a second call, and the ledger would double-count.
    pub request_id: &'a str,
    pub pipeline_id: &'a str,
    pub stage: &'a str,
    pub model_key: &'a str,
    pub prompt_hash: &'a str,
    pub output_hash: &'a str,
    pub tokens_in: i64,
    pub tokens_out: i64,
}

/// Bring an existing project database up to the ledger's current shape.
///
/// `agent_calls` predates the idempotency column in installations that ran an
/// older build, so the column is added before the index that depends on it. Both
/// steps are idempotent; `ensure` runs on every connection the routes open.
pub fn ensure(conn: &Connection) -> ApiResult<()> {
    conn.execute_batch(crate::schema::AGENT_CALL_SCHEMA)?;
    let columns = db::table_columns(conn, "agent_calls")?;
    if !columns.is_empty() && !columns.iter().any(|column| column == "request_id") {
        conn.execute("ALTER TABLE agent_calls ADD COLUMN request_id TEXT", [])?;
    }
    conn.execute_batch(
        "DROP INDEX IF EXISTS idx_agent_calls_request;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_calls_request_id
           ON agent_calls (request_id);",
    )?;
    Ok(())
}

/// Append one call, or answer with the row a retry already wrote.
pub fn record(conn: &Connection, call: &NewCall<'_>) -> ApiResult<Value> {
    if call.request_id.trim().is_empty() {
        return Err(ApiError::bad_request(
            "request_id 必填：重试要与第二次调用区分开",
        ));
    }
    if call.model_key.trim().is_empty() {
        return Err(ApiError::bad_request("model_key 必填"));
    }
    if call.tokens_in < 0 || call.tokens_out < 0 {
        return Err(ApiError::bad_request("token 数量不能为负"));
    }

    let changed = conn.execute(
        "INSERT INTO agent_calls
            (request_id, pipeline_id, stage, model_key, prompt_hash, output_hash, tokens_in, tokens_out)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (request_id) DO NOTHING",
        params![
            call.request_id,
            call.pipeline_id,
            call.stage,
            call.model_key,
            call.prompt_hash,
            call.output_hash,
            call.tokens_in,
            call.tokens_out,
        ],
    )?;

    let row = db::query_one(
        conn,
        "SELECT * FROM agent_calls WHERE request_id = ?1",
        params![call.request_id],
    )?
    .ok_or_else(|| ApiError::internal("刚写入的调用记录读不回来"))?;

    let recorded = changed == 1;
    // A retry that reuses the id but describes a different call is a caller bug,
    // not a duplicate: the ledger would then stand for something that never ran.
    if !recorded {
        let same = row["prompt_hash"] == json!(call.prompt_hash)
            && row["output_hash"] == json!(call.output_hash)
            && row["model_key"] == json!(call.model_key);
        if !same {
            return Err(ApiError::conflict(format!(
                "request_id 已用于另一条不同的调用: {}",
                call.request_id
            )));
        }
    }

    Ok(json!({
        "recorded": recorded,
        "duplicate": !recorded,
        "call": row,
    }))
}

/// Write back whether a person kept the generated artifact.
pub fn set_accepted(
    conn: &Connection,
    pipeline_id: &str,
    call_id: i64,
    accepted: bool,
    reason: &str,
) -> ApiResult<Value> {
    let changed = conn.execute(
        "UPDATE agent_calls SET accepted = ?1, reason = ?2
          WHERE id = ?3 AND pipeline_id = ?4",
        params![accepted as i64, reason, call_id, pipeline_id],
    )?;
    if changed == 0 {
        return Err(ApiError::not_found(format!("调用记录不存在: {call_id}")));
    }
    let row = db::query_one(
        conn,
        "SELECT * FROM agent_calls WHERE id = ?1",
        params![call_id],
    )?
    .ok_or_else(|| ApiError::internal("更新后的调用记录读不回来"))?;
    Ok(json!({ "call": row }))
}

/// Every call of one run, oldest first, plus the totals the report quotes.
pub fn list(conn: &Connection, pipeline_id: &str) -> ApiResult<Value> {
    let rows = db::query_rows(
        conn,
        "SELECT * FROM agent_calls WHERE pipeline_id = ?1 ORDER BY id",
        params![pipeline_id],
    )?;
    let totals = db::query_one(
        conn,
        "SELECT COUNT(*) AS calls,
                COALESCE(SUM(tokens_in), 0) AS tokens_in,
                COALESCE(SUM(tokens_out), 0) AS tokens_out,
                COALESCE(SUM(accepted), 0) AS accepted
           FROM agent_calls WHERE pipeline_id = ?1",
        params![pipeline_id],
    )?
    .unwrap_or_else(|| json!({ "calls": 0, "tokens_in": 0, "tokens_out": 0, "accepted": 0 }));

    Ok(json!({ "calls": rows, "totals": totals }))
}
