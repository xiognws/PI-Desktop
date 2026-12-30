//! Session-scoped model access. Desktop's existing global RPCs stay outside
//! the model-side proxy allowlist.
use super::*;
use crate::background_tasks::jobs;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session_id: String,
    id: Option<String>,
    #[serde(default)]
    timeout_ms: u64,
}

fn authorize(st: &AppState, session_id: &str) -> Result<(), JsonRpcError> {
    let policy = sessions::tool_policy(&st.db, session_id)
        .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?
        .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
    if policy != sessions::ToolPolicy::Agent {
        return Err(rpc_err(
            1001,
            "background job controls require Agent mode",
            "PERMISSION_DENIED",
        ));
    }
    if remote_tools::session_remote_workspace(st, session_id)?.is_some() {
        return Err(rpc_err(
            1002,
            "background job controls require a local workspace",
            "INVALID_PARAMS",
        ));
    }
    Ok(())
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    let request: Request = serde_json::from_value(params)
        .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
    if request.timeout_ms > 1000 {
        return Err(rpc_err(
            1002,
            "timeoutMs must be at most 1000",
            "INVALID_PARAMS",
        ));
    }
    let mut st = state.lock().await;
    authorize(&st, &request.session_id)?;
    match method {
        "backgroundJobs.capabilities" => Ok(json!({"version": 1, "supported": true})),
        "backgroundJobs.list" => {
            let tasks: Vec<_> = st
                .background_tasks
                .tasks
                .values()
                .filter(|task| task.session_id == request.session_id)
                .map(|task| (task.clone(), st.background_tasks.delivery(&task.id)))
                .collect();
            drop(st);
            let mut tasks = tasks;
            tasks.sort_by_key(|(task, _)| task.started_at);
            let mut summaries = Vec::with_capacity(tasks.len());
            for (task, delivery) in tasks {
                let mut summary = jobs::snapshot(&task, false).await;
                summary["delivery"] = delivery.into();
                summaries.push(summary);
            }
            Ok(json!({"tasks": summaries}))
        }
        "backgroundJobs.output" | "backgroundJobs.wait" | "backgroundJobs.stop" => {
            let id = request
                .id
                .as_deref()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let task = jobs::find(&st.background_tasks, &request.session_id, id)
                .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
            // Only a short signal operation may hold the state lock. Waiting
            // for output/exit must leave other sessions and Stop responsive.
            if method == "backgroundJobs.stop" {
                st.background_tasks
                    .cancel_continuations(Some(&request.session_id), None, Some(id));
                jobs::stop(&task)
                    .await
                    .map_err(|e| rpc_err(1000, e, "INTERNAL"))?;
            }
            if method != "backgroundJobs.output" {
                drop(st);
                jobs::wait(&task, request.timeout_ms).await;
                st = state.lock().await;
                authorize(&st, &request.session_id)?;
            }
            let delivery = st.background_tasks.delivery(id);
            drop(st);
            let mut snapshot = jobs::snapshot(&task, true).await;
            snapshot["delivery"] = delivery.into();
            Ok(snapshot)
        }
        _ => Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    }
}

pub(super) async fn handle_background_task(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "backgroundTasks.list" => {
            let st = state.lock().await;
            Ok(json!({
                "tasks": st.background_tasks.summaries(),
                "version": crate::background_tasks::change_counter(),
            }))
        }
        "backgroundTasks.output" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let stdout_offset = params.get("stdoutOffset").and_then(Value::as_u64);
            let stderr_offset = params.get("stderrOffset").and_then(Value::as_u64);
            let task = state
                .lock()
                .await
                .background_tasks
                .tasks
                .get(id)
                .cloned()
                .ok_or_else(|| rpc_err(1007, "task not found", "NOT_FOUND"))?;
            Ok(
                crate::background_tasks::output::read_output(&task, stdout_offset, stderr_offset)
                    .await,
            )
        }
        "backgroundTasks.stop" => {
            let id = params
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "id required", "INVALID_PARAMS"))?;
            let suppress = params
                .get("suppressDelivery")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let mut st = state.lock().await;
            if suppress {
                st.background_tasks
                    .cancel_continuations(None, None, Some(id));
            }
            let found = crate::background_tasks::stop_task(&st.background_tasks, id)
                .await
                .map_err(|message| rpc_err(1000, message, "INTERNAL"))?;
            Ok(json!({ "ok": true, "found": found }))
        }
        "backgroundTasks.stopSession" => {
            let session_id = params
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
            let suppress = params
                .get("suppressDelivery")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let mut st = state.lock().await;
            let stopped = crate::background_tasks::output::stop_session_tasks(
                &mut st.background_tasks,
                session_id,
                suppress,
            );
            Ok(json!({ "ok": true, "stopped": stopped }))
        }
        "backgroundTasks.pendingResume" => {
            let st = state.lock().await;
            let tasks = crate::restart_recovery::pending_background_resumes(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "tasks": tasks }))
        }
        "backgroundTasks.resumePending" => {
            let mut st = state.lock().await;
            // The setting gates the re-spawn here so the decision stays
            // host-authoritative: with it off this call only clears the
            // pending intents (the reports were already written at boot).
            let auto_resume = st
                .db
                .get_setting("app")
                .ok()
                .flatten()
                .and_then(|settings| {
                    settings
                        .get("backgroundJobAutoResumeEnabled")
                        .and_then(Value::as_bool)
                })
                .unwrap_or(true);
            let pending = crate::restart_recovery::pending_background_resumes(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let mut resumed = Vec::new();
            for task in &pending {
                // Remove the intent first: a crash mid-resume then re-runs the
                // sweep on the next boot without double-spawning this command.
                if let Err(error) = st.db.conn().execute(
                    "DELETE FROM background_task_resume WHERE id = ?1",
                    [&task.id],
                ) {
                    tracing::warn!(task_id = %task.id, %error, "failed to clear resume intent");
                    continue;
                }
                if !auto_resume {
                    continue;
                }
                let Some(workspace) = task.workspace.as_deref().map(std::path::Path::new) else {
                    tracing::warn!(task_id = %task.id, "resume intent without workspace; dropping");
                    continue;
                };
                let scratch = task.scratch_dir.as_deref().map(std::path::Path::new);
                let launch = crate::background_tasks::Launch {
                    source_turn: task.source_turn.as_deref(),
                    capture: None,
                };
                match crate::background_tasks::spawn_background_task_locked(
                    &mut st,
                    &task.session_id,
                    &task.command,
                    &task.command_shell_id,
                    workspace,
                    scratch,
                    launch,
                )
                .await
                {
                    Ok(new_id) => {
                        if let Some(turn_id) = task.source_turn.as_deref() {
                            if let Some(spawned) = st.background_tasks.tasks.get(&new_id).cloned() {
                                crate::background_tasks::continuations::register_resumed(
                                    &mut st,
                                    &spawned,
                                    Some(turn_id),
                                );
                            }
                        }
                        tracing::info!(
                            interrupted_task_id = %task.id,
                            task_id = %new_id,
                            session_id = %task.session_id,
                            "resumed background task interrupted by restart"
                        );
                        resumed.push(json!({
                            "interruptedTaskId": task.id,
                            "taskId": new_id,
                            "sessionId": task.session_id,
                        }));
                    }
                    Err((code, message)) => {
                        tracing::warn!(
                            task_id = %task.id,
                            code = %code,
                            message = %message,
                            "failed to resume background task interrupted by restart"
                        );
                    }
                }
            }
            let skipped = pending.len().saturating_sub(resumed.len());
            Ok(json!({ "resumed": resumed, "skipped": skipped, "autoResume": auto_resume }))
        }
        "backgroundTasks.dismissPendingResume" => {
            let st = state.lock().await;
            let pending = crate::restart_recovery::pending_background_resumes(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            let mut dismissed = 0usize;
            for task in &pending {
                if let Ok(count) = st.db.conn().execute(
                    "DELETE FROM background_task_resume WHERE id = ?1",
                    [&task.id],
                ) {
                    dismissed += count;
                }
            }
            Ok(json!({ "dismissed": dismissed }))
        }
        _ => Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    }
}

/// Restart-recovery surface for subagent delegations: what this boot repaired,
/// and clearing entries once the desktop resumed or dismissed them. The
/// delegation repair itself (transcript rewrite + notification) already ran in
/// `restart_recovery::recover` before any RPC was served.
pub(super) async fn handle_restart_recovery(
    state: &Arc<Mutex<AppState>>,
    method: &str,
    params: &Value,
) -> Result<Value, JsonRpcError> {
    match method {
        "subagentTasks.pendingRestart" => {
            let st = state.lock().await;
            let tasks = crate::restart_recovery::pending_delegation_restarts(&st.db)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "tasks": tasks }))
        }
        "subagentTasks.clearPendingRestart" => {
            let ids: Vec<String> = params
                .get("ids")
                .and_then(Value::as_array)
                .map(|ids| {
                    ids.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .ok_or_else(|| rpc_err(1002, "ids required", "INVALID_PARAMS"))?;
            let st = state.lock().await;
            let cleared = crate::restart_recovery::clear_delegation_restarts(&st.db, &ids)
                .map_err(|e| rpc_err(1000, e.to_string(), "INTERNAL"))?;
            Ok(json!({ "cleared": cleared }))
        }
        _ => Err(rpc_err(-32601, "method not found", "METHOD_NOT_FOUND")),
    }
}
