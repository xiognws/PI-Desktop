//! Boot-time recovery for background work that a host restart interrupted.
//!
//! A host restart never replays model turns or plan approvals; `boot_maintenance`
//! settles those as interrupted. Background work additionally gets a durable
//! settlement here (spec 03-runtime/10 §4, ADR `restart-auto-resume`):
//!
//! - every background task that was still running leaves an unread
//!   notification, and its launch spec stays in `background_task_resume` so the
//!   desktop can re-spawn it (`backgroundJobAutoResumeEnabled`, default on);
//! - every subagent delegation whose Task tool result never reached a terminal
//!   state gets that row repaired to a terminal state in the transcript
//!   (mirroring the live sidecar-exit recovery in the desktop) plus an unread
//!   notification, and is offered to the desktop as a restart candidate.
//!
//! This runs once per host start from `AppState::open`, after the regular boot
//! sweeps, and must be safe to re-run: notifications dedupe on a synthetic
//! turn id (`restart:<task-id>` / `restart:<tool-call-id>`) and the transcript
//! repair only touches rows that are still `running`.

use anyhow::{Context, Result};
use rusqlite::OptionalExtension;
use serde::Serialize;
use serde_json::{json, Value};

use crate::db::{ms_to_ts, now_ms, Database};
use crate::notifications;
use crate::transcripts::{self, MessageRecord};

pub const SUBAGENT_RUNTIME_INTERRUPTED: &str = "SUBAGENT_RUNTIME_INTERRUPTED";
pub const RESTART_INTERRUPTED_BACKGROUND_TASK: &str = "RESTART_INTERRUPTED_BACKGROUND_TASK";

/// Mirrors the live sidecar-exit recovery in the desktop
/// (`subagent-recovery.ts`) so a row repaired here renders exactly like one
/// repaired there.
const SUBAGENT_INTERRUPTED_MESSAGE: &str = "The subagent runtime exited before completion.";
const NO_REPORT_RECOVERED: &str = "No usable report was recovered.";

/// A background task that was still running when the host stopped.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingBackgroundResume {
    pub id: String,
    pub session_id: String,
    pub command: String,
    pub command_shell_id: String,
    pub workspace: Option<String>,
    pub scratch_dir: Option<String>,
    pub source_turn: Option<String>,
    pub daemon: bool,
    pub created_at: i64,
}

/// A subagent delegation whose Task tool row never reached a terminal state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDelegationRestart {
    pub tool_call_id: String,
    pub session_id: String,
    pub turn_id: Option<String>,
    pub delegation_id: Option<String>,
    pub agent_name: Option<String>,
    pub tool_args: Option<Value>,
}

/// Sweep interrupted background work. Must run after `boot_maintenance` so the
/// restart tables exist and no turn is still `running`. Returns the number of
/// settled items for the boot log; the pending lists themselves live in the
/// restart tables and are served to the desktop from there.
pub fn recover(db: &Database) -> Result<usize> {
    let mut settled = 0usize;
    let background_resumes = pending_background_resumes(db)?;
    for row in &background_resumes {
        // One unread notification per interrupted task; the dedupe key makes
        // re-running this sweep a no-op.
        notifications::insert_restart_interruption(
            db,
            &row.session_id,
            &format!("restart:{}", row.id),
            RESTART_INTERRUPTED_BACKGROUND_TASK,
        )?;
        settled += 1;
    }
    settled += repair_unsettled_delegations(db)?;
    if settled > 0 {
        tracing::info!(settled, "settled background work interrupted by restart");
    }
    Ok(settled)
}

/// Read every resume intent that survived the restart. Rows for sessions that
/// no longer exist are dropped; the rest stay in the table until the desktop
/// resumes or dismisses them via RPC.
pub fn pending_background_resumes(db: &Database) -> Result<Vec<PendingBackgroundResume>> {
    let mut statement = db.conn().prepare_cached(
        "SELECT id, session_id, command, command_shell_id, workspace, scratch_dir,
                source_turn, daemon, created_at
         FROM background_task_resume
         ORDER BY created_at, id",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(PendingBackgroundResume {
            id: row.get(0)?,
            session_id: row.get(1)?,
            command: row.get(2)?,
            command_shell_id: row.get(3)?,
            workspace: row.get(4)?,
            scratch_dir: row.get(5)?,
            source_turn: row.get(6)?,
            daemon: row.get::<_, i64>(7)? != 0,
            created_at: row.get(8)?,
        })
    })?;
    let mut pending = Vec::new();
    for row in rows {
        let row = row?;
        let session_exists: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            [&row.session_id],
            |exists| exists.get(0),
        )?;
        if !session_exists {
            db.conn().execute(
                "DELETE FROM background_task_resume WHERE id = ?1",
                [&row.id],
            )?;
            continue;
        }
        pending.push(row);
    }
    Ok(pending)
}

/// Repair every Task tool row that was left `running` by the restart, record
/// it as a restart candidate in `subagent_task_restart`, and return how many
/// rows were repaired. Notifications go in before the repair so a crash
/// mid-repair still re-runs it on the next boot without losing the settlement.
fn repair_unsettled_delegations(db: &Database) -> Result<usize> {
    let mut session_statement = db.conn().prepare_cached(
        "SELECT DISTINCT session_id FROM messages
         WHERE tool_name = 'Task'
         ORDER BY session_id",
    )?;
    let session_ids = session_statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;

    let mut repaired = 0usize;
    for session_id in session_ids {
        let records = transcripts::read_transcript_with_compactions(db.data_dir(), &session_id)
            .with_context(|| format!("read transcript for restart repair ({session_id})"))?
            .messages;
        // A transcript rewrite leaves the old and new line of one id in the
        // file; keep-last is the house read rule, so only the authoritative
        // line is scanned (otherwise a repaired row would be "repaired" again
        // on every boot, appending a line each time).
        let mut latest: std::collections::HashMap<String, MessageRecord> =
            std::collections::HashMap::new();
        for record in records {
            latest.insert(record.id.clone(), record);
        }
        let mut records: Vec<MessageRecord> = latest.into_values().collect();
        records.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        for mut record in records {
            if record.role != "tool" || record.tool_name.as_deref() != Some("Task") {
                continue;
            }
            let Some((tool_call_id, tool_args, details)) = unsettled_task_block(&record) else {
                continue;
            };
            let completed_at = ms_to_ts(now_ms());
            let turn_id = message_turn_id(db, &session_id, &record.id)?;
            let agent_name = record
                .meta
                .as_ref()
                .and_then(|meta| meta.get("agentName"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let delegation_id = details
                .get("delegationId")
                .and_then(Value::as_str)
                .map(str::to_string);

            // The notification leads the repair: if anything below fails, the
            // next boot sees the row still `running`, repairs it, and the
            // dedupe key keeps this notification single.
            notifications::insert_restart_interruption(
                db,
                &session_id,
                &format!("restart:{tool_call_id}"),
                SUBAGENT_RUNTIME_INTERRUPTED,
            )?;
            repair_task_block(&mut record, &tool_call_id, details, completed_at)?;
            if transcripts::update_message(db.data_dir(), &session_id, &record)? {
                refresh_index_text(db, &session_id, &record)?;
                record_delegation_restart(
                    db,
                    PendingDelegationRestart {
                        tool_call_id,
                        session_id: session_id.clone(),
                        turn_id,
                        delegation_id,
                        agent_name,
                        tool_args,
                    },
                )?;
                tracing::info!(
                    session_id = %session_id,
                    "repaired delegation interrupted by restart"
                );
                repaired += 1;
            }
        }
    }
    Ok(repaired)
}

/// Persist a repaired delegation as a restart candidate. The row stays until
/// the desktop resumes or dismisses it, so a refused resume turn retries on
/// the next boot instead of silently dropping the work.
fn record_delegation_restart(db: &Database, restart: PendingDelegationRestart) -> Result<()> {
    db.conn().execute(
        "INSERT OR IGNORE INTO subagent_task_restart
            (tool_call_id, session_id, turn_id, delegation_id, agent_name, tool_args, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            restart.tool_call_id,
            restart.session_id,
            restart.turn_id,
            restart.delegation_id,
            restart.agent_name,
            restart.tool_args.as_ref().map(|args| args.to_string()),
            now_ms(),
        ],
    )?;
    Ok(())
}

/// Read the restart candidates this boot (or a previous one) recorded. Rows
/// for sessions that no longer exist are dropped.
pub fn pending_delegation_restarts(db: &Database) -> Result<Vec<PendingDelegationRestart>> {
    let mut statement = db.conn().prepare_cached(
        "SELECT tool_call_id, session_id, turn_id, delegation_id, agent_name, tool_args
         FROM subagent_task_restart
         ORDER BY created_at, tool_call_id",
    )?;
    let rows = statement
        .query_map([], |row| {
            let tool_args: Option<String> = row.get(5)?;
            Ok(PendingDelegationRestart {
                tool_call_id: row.get(0)?,
                session_id: row.get(1)?,
                turn_id: row.get(2)?,
                delegation_id: row.get(3)?,
                agent_name: row.get(4)?,
                tool_args: tool_args.and_then(|args| serde_json::from_str(&args).ok()),
            })
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut pending = Vec::new();
    for row in rows {
        let session_exists: bool = db.conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM sessions WHERE id = ?1)",
            [&row.session_id],
            |exists| exists.get(0),
        )?;
        if !session_exists {
            db.conn().execute(
                "DELETE FROM subagent_task_restart WHERE tool_call_id = ?1",
                [&row.tool_call_id],
            )?;
            continue;
        }
        pending.push(row);
    }
    Ok(pending)
}

/// Drop restart candidates the desktop resumed or dismissed.
pub fn clear_delegation_restarts(db: &Database, tool_call_ids: &[String]) -> Result<usize> {
    let mut cleared = 0usize;
    {
        let mut statement = db
            .conn()
            .prepare_cached("DELETE FROM subagent_task_restart WHERE tool_call_id = ?1")?;
        for tool_call_id in tool_call_ids {
            cleared += statement.execute([tool_call_id])?;
        }
    }
    Ok(cleared)
}

/// Find the still-running Task tool call inside a canonical tool message:
/// returns `(callId, args, details)` when its `details.status` is `running`.
fn unsettled_task_block(record: &MessageRecord) -> Option<(String, Option<Value>, Value)> {
    let blocks = record.blocks.as_array()?;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_call") {
            continue;
        }
        let Some(result) = block.get("result") else {
            continue;
        };
        let details = result.get("details")?;
        if details.get("status").and_then(Value::as_str) != Some("running") {
            continue;
        }
        return Some((
            block.get("callId").and_then(Value::as_str)?.to_string(),
            block.get("args").cloned(),
            details.clone(),
        ));
    }
    None
}

/// Rewrite the tool call's result in place to the terminal interrupted state
/// the live sidecar-exit recovery produces.
fn repair_task_block(
    record: &mut MessageRecord,
    tool_call_id: &str,
    mut details: Value,
    completed_at: String,
) -> Result<()> {
    let blocks = record
        .blocks
        .as_array_mut()
        .context("tool message blocks are not an array")?;
    for block in blocks {
        if block.get("type").and_then(Value::as_str) != Some("tool_call")
            || block.get("callId").and_then(Value::as_str) != Some(tool_call_id)
        {
            continue;
        }
        if !details.is_object() {
            details = json!({});
        }
        let object = details
            .as_object_mut()
            .context("tool result details are not an object")?;
        object.insert("status".into(), json!("failed"));
        object.insert(
            "error".into(),
            json!({
                "code": SUBAGENT_RUNTIME_INTERRUPTED,
                "message": SUBAGENT_INTERRUPTED_MESSAGE,
            }),
        );
        object.insert("completedAt".into(), json!(completed_at));
        object
            .entry("reportKind".to_string())
            .or_insert_with(|| json!("diagnostic"));
        object.insert("report".into(), json!(NO_REPORT_RECOVERED));
        if let Some(result) = block.get_mut("result").and_then(Value::as_object_mut) {
            result.insert("details".into(), details);
        }
        return Ok(());
    }
    Err(anyhow::anyhow!(
        "tool call block {tool_call_id} not found in message {}",
        record.id
    ))
}

fn message_turn_id(db: &Database, session_id: &str, message_id: &str) -> Result<Option<String>> {
    Ok(db
        .conn()
        .query_row(
            "SELECT turn_id FROM messages WHERE session_id = ?1 AND id = ?2",
            [session_id, message_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

fn refresh_index_text(db: &Database, session_id: &str, record: &MessageRecord) -> Result<()> {
    let Some(result) = record
        .blocks
        .as_array()
        .and_then(|blocks| {
            blocks
                .iter()
                .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_call"))
        })
        .and_then(|block| block.get("result"))
    else {
        return Ok(());
    };
    let text = serde_json::to_string(result)?;
    db.conn().execute(
        "UPDATE messages SET text = ?3 WHERE session_id = ?1 AND id = ?2",
        rusqlite::params![session_id, record.id, text],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::TempDir;

    fn open_db() -> (TempDir, Database) {
        let dir = TempDir::new().expect("temp dir");
        let db =
            crate::db::Database::open(&dir.path().join("host.sqlite")).expect("open test database");
        db.boot_maintenance().expect("boot maintenance");
        (dir, db)
    }

    fn seed_running_task_row(db: &Database, session_id: &str, tool_call_id: &str) {
        let message: crate::sessions::UiMessage = serde_json::from_value(json!({
            "id": format!("msg-{tool_call_id}"),
            "role": "tool",
            "turnId": "turn-1",
            "toolCallId": tool_call_id,
            "toolName": "Task",
            "agentName": "explorer",
            "toolArgs": { "task": "sweep the module for regressions" },
            "createdAt": "1700000000000",
            "content": "running",
            "toolResult": {
                "content": [],
                "details": {
                    "status": "running",
                    "turns": 2,
                    "toolCalls": 5,
                    "modelId": "test-model",
                    "delegationId": "del-1",
                },
            },
        }))
        .expect("ui message");
        crate::sessions::append_message_with_receipt(db, session_id, &message, None)
            .expect("seed running task row");
    }

    fn read_task_details(db: &Database, session_id: &str, tool_call_id: &str) -> Value {
        let records =
            crate::transcripts::read_transcript_with_compactions(db.data_dir(), session_id)
                .expect("read transcript back")
                .messages;
        // keep-last per id, mirroring the production read rule.
        let mut latest: std::collections::HashMap<String, crate::transcripts::MessageRecord> =
            std::collections::HashMap::new();
        for record in records {
            latest.insert(record.id.clone(), record);
        }
        let record = latest
            .into_values()
            .find(|record| record.tool_name.as_deref() == Some("Task"))
            .expect("Task message after repair");
        record
            .blocks
            .as_array()
            .and_then(|blocks| {
                blocks
                    .iter()
                    .find(|block| block.get("callId").and_then(Value::as_str) == Some(tool_call_id))
                    .cloned()
            })
            .and_then(|block| block.get("result").cloned())
            .and_then(|result| result.get("details").cloned())
            .expect("task details after repair")
    }

    #[test]
    fn repairs_running_task_rows_and_records_restart_candidates() {
        let (_dir, db) = open_db();
        seed_running_task_row(&db, "sess-1", "call-1");

        let repaired = recover(&db).expect("recover");
        assert_eq!(repaired, 1);

        let details = read_task_details(&db, "sess-1", "call-1");
        assert_eq!(
            details.get("status").and_then(Value::as_str),
            Some("failed")
        );
        assert_eq!(
            details.pointer("/error/code").and_then(Value::as_str),
            Some(SUBAGENT_RUNTIME_INTERRUPTED)
        );
        assert_eq!(
            details.get("report").and_then(Value::as_str),
            Some(NO_REPORT_RECOVERED)
        );
        // Live-update fields survive the repair so the row still renders its
        // turn/tool usage.
        assert_eq!(details.get("turns").and_then(Value::as_i64), Some(2));

        let pending = pending_delegation_restarts(&db).expect("pending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].tool_call_id, "call-1");
        assert_eq!(pending[0].session_id, "sess-1");
        assert_eq!(pending[0].agent_name.as_deref(), Some("explorer"));
        assert_eq!(pending[0].delegation_id.as_deref(), Some("del-1"));

        let (notifications, unread) =
            crate::notifications::list(&db, false, 10).expect("list notifications");
        assert_eq!(notifications.len(), 1);
        assert_eq!(unread, 1);
        assert_eq!(
            notifications[0].error_code.as_deref(),
            Some(SUBAGENT_RUNTIME_INTERRUPTED)
        );
    }

    #[test]
    fn recovery_is_idempotent_across_boots() {
        let (_dir, db) = open_db();
        seed_running_task_row(&db, "sess-1", "call-1");

        assert_eq!(recover(&db).expect("first recover"), 1);
        // A second boot re-runs the sweep: the row is already terminal, the
        // candidate is already recorded, the notification dedupes.
        assert_eq!(recover(&db).expect("second recover"), 0);
        let pending = pending_delegation_restarts(&db).expect("pending");
        assert_eq!(pending.len(), 1);
        let (notifications, _) = crate::notifications::list(&db, false, 10).expect("notifications");
        assert_eq!(notifications.len(), 1);

        // Once the desktop resumes or dismisses, the candidate disappears.
        assert_eq!(
            clear_delegation_restarts(&db, &["call-1".to_string()]).expect("clear"),
            1
        );
        assert!(pending_delegation_restarts(&db)
            .expect("pending")
            .is_empty());
    }

    #[test]
    fn drops_candidates_for_deleted_sessions() {
        let (_dir, db) = open_db();
        seed_running_task_row(&db, "sess-1", "call-1");
        // Remove the session row: the transcript survives, but the settlement
        // has no session to attach to.
        db.conn()
            .execute("DELETE FROM sessions WHERE id = 'sess-1'", [])
            .expect("delete session");

        let pending = pending_delegation_restarts(&db).expect("pending");
        assert!(pending.is_empty());
    }

    #[test]
    fn background_resume_intents_report_and_notify() {
        let (_dir, db) = open_db();
        // An intent for an existing session and one for a deleted session.
        seed_running_task_row(&db, "sess-1", "call-1");
        db.conn()
            .execute(
                "INSERT INTO background_task_resume
                    (id, session_id, command, command_shell_id, workspace, scratch_dir,
                     source_turn, daemon, created_at)
                 VALUES
                    ('task-1', 'sess-1', 'pnpm build', 'shell-default', 'C:/work', NULL,
                     'turn-1', 1, 1),
                    ('task-2', 'sess-gone', 'pnpm dev', 'shell-default', 'C:/work', NULL,
                     'turn-2', 1, 2)",
                [],
            )
            .expect("seed resume intents");
        db.conn()
            .execute("DELETE FROM sessions WHERE id = 'sess-gone'", [])
            .expect("delete stale session");

        let pending = pending_background_resumes(&db).expect("pending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].id, "task-1");
        assert_eq!(pending[0].command, "pnpm build");
        assert_eq!(pending[0].source_turn.as_deref(), Some("turn-1"));

        recover(&db).expect("recover");
        let (notifications, unread) =
            crate::notifications::list(&db, false, 10).expect("notifications");
        assert_eq!(unread, 2); // the interrupted delegation + the interrupted task
        assert!(notifications.iter().any(|notification| {
            notification.error_code.as_deref() == Some(RESTART_INTERRUPTED_BACKGROUND_TASK)
        }));
    }
}
