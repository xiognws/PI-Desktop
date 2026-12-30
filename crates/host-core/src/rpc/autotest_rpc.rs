//! `autotest.*` JSON-RPC methods (ADR 0413, ADR 0495).

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use super::{rpc_err, JsonRpcError};
use crate::state::AppState;

/// A failed AutoTest project read: "no such project" and "the read failed" are
/// different answers, and the caller decides what to show from the code.
fn autotest_project_rpc_err(error: crate::autotest::read::ReadError) -> JsonRpcError {
    let code = match error {
        crate::autotest::read::ReadError::NotFound(_) => "NOT_FOUND",
        crate::autotest::read::ReadError::Invalid(_) => "INVALID_ARGUMENT",
        crate::autotest::read::ReadError::Conflict(_) => "CONFLICT",
        crate::autotest::read::ReadError::Internal(_) => "INTERNAL",
    };
    rpc_err(1000, error.to_string(), code)
}

/// The `runId` the run read methods take.
fn autotest_run_id(params: &Value) -> Result<String, JsonRpcError> {
    params
        .get("runId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| rpc_err(1000, "runId is required", "INVALID_ARGUMENT"))
}

/// The `scriptId` the single-script write methods take.
fn autotest_script_id(params: &Value) -> Result<String, JsonRpcError> {
    params
        .get("scriptId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| rpc_err(1000, "scriptId is required", "INVALID_ARGUMENT"))
}

/// The `caseId` the single-case read methods take.
fn autotest_case_id(params: &Value) -> Result<String, JsonRpcError> {
    params
        .get("caseId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| rpc_err(1000, "caseId is required", "INVALID_ARGUMENT"))
}

/// The `projectId` every AutoTest read method takes.
fn autotest_project_id(params: &Value) -> Result<String, JsonRpcError> {
    params
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| rpc_err(1000, "projectId is required", "INVALID_ARGUMENT"))
}

pub(super) async fn handle(
    state: Arc<Mutex<AppState>>,
    method: &str,
    params: Value,
) -> Result<Value, JsonRpcError> {
    match method {
        // AutoTest storage (ADR 0413, ADR 0495). Host-core owns the platform and
        // project databases; Electron main asks for this before it spawns the
        // engine, so a file from an older build is widened by the host instead
        // of by the process that is about to run the user's tests. Safe at any
        // time: a current file answers without a write, and a file a newer
        // build wrote is reported back rather than forced open.
        "autotest.ensureStorage" => {
            let st = state.lock().await;
            let report = crate::autotest::storage::ensure_storage(&st.data_dir)
                .map_err(|error| rpc_err(1000, error, "INTERNAL"))?;
            Ok(json!(report))
        }
        // Read side of the AutoTest project list (ADR 0413 step B): the files
        // the engine's `GET /api/projects` read, answered without the engine's
        // listener. The shape is the engine's, so the surfaces do not learn a
        // second one; the knowledge RPC is the precedent for reading a project
        // database from the host.
        // Environment readiness for the project footer (ADR 0413 step D6):
        // the engine's `GET /api/projects/{id}/env-status` probes files, the
        // interpreter, basedpyright and the hardware adapters. Host facts, no
        // project rows, so it lives beside the reads.
        "autotest.env.status" => {
            let project_id = autotest_project_id(&params)?;
            let data_dir = { state.lock().await.data_dir.clone() };
            let status = tokio::task::spawn_blocking(move || {
                crate::autotest::env_status::status(&data_dir, &project_id)
            })
            .await
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
            .map_err(autotest_project_rpc_err)?;
            Ok(status)
        }
        "autotest.projects.list" => {
            let st = state.lock().await;
            let projects =
                crate::autotest::projects::list(&st.data_dir).map_err(autotest_project_rpc_err)?;
            Ok(json!({ "projects": projects }))
        }
        "autotest.projects.caseStats" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let stats = crate::autotest::projects::case_stats(&st.data_dir, &project_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(json!(stats))
        }
        // The case and script lists (ADR 0413 step B): same tables, same row
        // shape, same classifier as the engine's routes, answered here.
        "autotest.cases.list" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let listed = crate::autotest::cases::list(&st.data_dir, &project_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.cases.get" => {
            let project_id = autotest_project_id(&params)?;
            let case_id = autotest_case_id(&params)?;
            let st = state.lock().await;
            let case = crate::autotest::cases::get(&st.data_dir, &project_id, &case_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(case)
        }
        "autotest.cases.history" => {
            let project_id = autotest_project_id(&params)?;
            let case_id = autotest_case_id(&params)?;
            let limit = params.get("limit").and_then(Value::as_i64);
            let st = state.lock().await;
            let history =
                crate::autotest::cases::history(&st.data_dir, &project_id, &case_id, limit)
                    .map_err(autotest_project_rpc_err)?;
            Ok(history)
        }
        "autotest.scripts.list" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let listed = crate::autotest::scripts::list(&st.data_dir, &project_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.requirements.list" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let listed = crate::autotest::requirements::list(&st.data_dir, &project_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        // Writes (ADR 0413 step D2): the project registry file plus the
        // database a new project gets, and the requirement file/row pair the
        // pipeline reads as stage-1 input.
        "autotest.projects.create" => {
            let st = state.lock().await;
            let created = crate::autotest::projects::create(&st.data_dir, &params)
                .map_err(autotest_project_rpc_err)?;
            Ok(created)
        }
        "autotest.projects.update" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let updated = crate::autotest::projects::patch(&st.data_dir, &project_id, &params)
                .map_err(autotest_project_rpc_err)?;
            Ok(updated)
        }
        "autotest.projects.delete" => {
            let project_id = autotest_project_id(&params)?;
            let confirm = params.get("confirm").and_then(Value::as_str).unwrap_or("");
            let st = state.lock().await;
            let deleted = crate::autotest::projects::delete(&st.data_dir, &project_id, confirm)
                .map_err(autotest_project_rpc_err)?;
            Ok(deleted)
        }
        "autotest.requirements.upload" => {
            let project_id = autotest_project_id(&params)?;
            let filename = params.get("filename").and_then(Value::as_str).unwrap_or("");
            let content = params
                .get("contentBase64")
                .and_then(Value::as_str)
                .ok_or_else(|| rpc_err(1000, "contentBase64 is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let uploaded =
                crate::autotest::requirements::upload(&st.data_dir, &project_id, filename, content)
                    .map_err(autotest_project_rpc_err)?;
            Ok(uploaded)
        }
        "autotest.requirements.delete" => {
            let project_id = autotest_project_id(&params)?;
            let filename = params
                .get("filename")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .ok_or_else(|| rpc_err(1000, "filename is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let deleted =
                crate::autotest::requirements::delete(&st.data_dir, &project_id, filename)
                    .map_err(autotest_project_rpc_err)?;
            Ok(deleted)
        }
        "autotest.cases.create" => {
            let project_id = autotest_project_id(&params)?;
            let body = params.get("case").cloned().unwrap_or_else(|| json!({}));
            let st = state.lock().await;
            let created = crate::autotest::cases::create(&st.data_dir, &project_id, &body)
                .map_err(autotest_project_rpc_err)?;
            Ok(created)
        }
        "autotest.cases.update" => {
            let project_id = autotest_project_id(&params)?;
            let case_id = autotest_case_id(&params)?;
            let body = params.get("case").cloned().unwrap_or_else(|| json!({}));
            let st = state.lock().await;
            let updated =
                crate::autotest::cases::update(&st.data_dir, &project_id, &case_id, &body)
                    .map_err(autotest_project_rpc_err)?;
            Ok(updated)
        }
        "autotest.cases.delete" => {
            let project_id = autotest_project_id(&params)?;
            let case_id = autotest_case_id(&params)?;
            let st = state.lock().await;
            let deleted = crate::autotest::cases::delete(&st.data_dir, &project_id, &case_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(deleted)
        }
        "autotest.scripts.create" => {
            let project_id = autotest_project_id(&params)?;
            let body = params.get("script").cloned().unwrap_or_else(|| json!({}));
            let st = state.lock().await;
            let created = crate::autotest::scripts::create(&st.data_dir, &project_id, &body)
                .map_err(autotest_project_rpc_err)?;
            Ok(created)
        }
        "autotest.scripts.saveContent" => {
            let project_id = autotest_project_id(&params)?;
            let script_id = autotest_script_id(&params)?;
            let content = params.get("content").and_then(Value::as_str).unwrap_or("");
            let st = state.lock().await;
            let saved = crate::autotest::scripts::save_content(
                &st.data_dir,
                &project_id,
                &script_id,
                content,
            )
            .map_err(autotest_project_rpc_err)?;
            Ok(saved)
        }
        "autotest.scripts.setResources" => {
            let project_id = autotest_project_id(&params)?;
            let script_id = autotest_script_id(&params)?;
            let resources = params
                .get("resources")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let st = state.lock().await;
            let saved = crate::autotest::scripts::set_resources(
                &st.data_dir,
                &project_id,
                &script_id,
                &resources,
            )
            .map_err(autotest_project_rpc_err)?;
            Ok(saved)
        }
        // State writes (ADR 0413 step D3): defect transitions, an approval
        // decision and plan creation. Each mirrors the engine route that wrote
        // the same rows.
        "autotest.bugs.update" => {
            let project_id = autotest_project_id(&params)?;
            let bug_id = params
                .get("bugId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| rpc_err(1000, "bugId is required", "INVALID_ARGUMENT"))?;
            let status = params.get("status").and_then(Value::as_str).unwrap_or("");
            let st = state.lock().await;
            let updated =
                crate::autotest::bugs::update_status(&st.data_dir, &project_id, bug_id, status)
                    .map_err(autotest_project_rpc_err)?;
            Ok(updated)
        }
        "autotest.bugs.updateStatus" => {
            let project_id = autotest_project_id(&params)?;
            let status = params.get("status").and_then(Value::as_str).unwrap_or("");
            let ids: Vec<String> = params
                .get("ids")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let st = state.lock().await;
            let updated =
                crate::autotest::bugs::update_status_batch(&st.data_dir, &project_id, status, &ids)
                    .map_err(autotest_project_rpc_err)?;
            Ok(updated)
        }
        "autotest.pending.decide" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let decision_id = params
                .get("decisionId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| rpc_err(1000, "decisionId is required", "INVALID_ARGUMENT"))?;
            let answer = params.get("answer").and_then(Value::as_str).unwrap_or("");
            let note = params.get("note").and_then(Value::as_str).unwrap_or("");
            let st = state.lock().await;
            let decided = crate::autotest::pending::decide(
                &st.data_dir,
                &project_id,
                &run_id,
                decision_id,
                answer,
                note,
            )
            .map_err(autotest_project_rpc_err)?;
            Ok(decided)
        }
        "autotest.plans.create" => {
            let project_id = autotest_project_id(&params)?;
            let body = params.get("plan").cloned().unwrap_or_else(|| json!({}));
            let st = state.lock().await;
            let created = crate::autotest::plans::create(&st.data_dir, &project_id, &body)
                .map_err(autotest_project_rpc_err)?;
            Ok(created)
        }
        // Forwarded to the engine through `--stdio-call` (ADR 0413 step D4):
        // static checks, prompt overrides and stage adapters need engine-side
        // state the host deliberately does not copy.
        "autotest.scripts.check" => {
            let project_id = autotest_project_id(&params)?;
            let script_id = autotest_script_id(&params)?;
            let data_dir = { state.lock().await.data_dir.clone() };
            let checked =
                crate::autotest::forward::script_check(&data_dir, &project_id, &script_id)
                    .await
                    .map_err(autotest_project_rpc_err)?;
            Ok(checked)
        }
        "autotest.scripts.gate" => {
            let project_id = autotest_project_id(&params)?;
            let script_id = autotest_script_id(&params)?;
            let data_dir = { state.lock().await.data_dir.clone() };
            let gated = crate::autotest::forward::script_gate(&data_dir, &project_id, &script_id)
                .await
                .map_err(autotest_project_rpc_err)?;
            Ok(gated)
        }
        "autotest.prompts.save" => {
            let project_id = autotest_project_id(&params)?;
            let stage = params
                .get("stage")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1000, "stage is required", "INVALID_ARGUMENT"))?;
            let body = params.get("body").and_then(Value::as_str);
            let data_dir = { state.lock().await.data_dir.clone() };
            let saved = crate::autotest::forward::prompt_save(&data_dir, &project_id, stage, body)
                .await
                .map_err(autotest_project_rpc_err)?;
            Ok(saved)
        }
        "autotest.stages.saveAdapter" => {
            let project_id = autotest_project_id(&params)?;
            let stage = params
                .get("stage")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1000, "stage is required", "INVALID_ARGUMENT"))?;
            let adapter = params.get("adapter").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let saved =
                crate::autotest::forward::stage_adapter(&data_dir, &project_id, stage, &adapter)
                    .await
                    .map_err(autotest_project_rpc_err)?;
            Ok(saved)
        }
        "autotest.stages.saveManual" => {
            let project_id = autotest_project_id(&params)?;
            let stage = params
                .get("stage")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| rpc_err(1000, "stage is required", "INVALID_ARGUMENT"))?;
            let payload = params.get("payload").cloned().unwrap_or(Value::Null);
            let data_dir = { state.lock().await.data_dir.clone() };
            let saved =
                crate::autotest::forward::stage_manual(&data_dir, &project_id, stage, &payload)
                    .await
                    .map_err(autotest_project_rpc_err)?;
            Ok(saved)
        }
        // Generation-class workflow calls (ADR 0413 step D4): they call models
        // through the engine's agent bridge and their prompt files live under
        // the engine's service root, so the host forwards the body verbatim and
        // returns the engine's own answer. `autotest.workflow.saveDutContract`
        // goes the same way (the contract is engine-validated).
        "autotest.workflow.prdParse"
        | "autotest.workflow.caseDesign"
        | "autotest.workflow.caseReview"
        | "autotest.workflow.scriptAuthor"
        | "autotest.workflow.logAnalyze" => {
            let project_id = autotest_project_id(&params)?;
            let slug = match method {
                "autotest.workflow.prdParse" => "prd-parse",
                "autotest.workflow.caseDesign" => "case-design",
                "autotest.workflow.caseReview" => "case-review",
                "autotest.workflow.scriptAuthor" => "script-author",
                _ => "log-analyze",
            };
            let body = params.get("body").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer =
                crate::autotest::forward::workflow_post(&data_dir, &project_id, slug, &body)
                    .await
                    .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        "autotest.workflow.saveDutContract" => {
            let project_id = autotest_project_id(&params)?;
            let body = params.get("body").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer = crate::autotest::forward::dut_contract_save(&data_dir, &project_id, &body)
                .await
                .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        // Plugin-tool writes and forwards (ADR 0413 step D4): opening a
        // checkpoint is a plain row write; running a run, reporting on it and
        // the framework repository operations still need the engine and go
        // through `--stdio-call`.
        "autotest.pending.create" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let prompt = params.get("prompt").and_then(Value::as_str).unwrap_or("");
            let options: Vec<String> = params
                .get("options")
                .and_then(Value::as_array)
                .map(|values| {
                    values
                        .iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let step_id = params.get("stepId").and_then(Value::as_i64);
            let st = state.lock().await;
            let created = crate::autotest::pending::create(
                &st.data_dir,
                &project_id,
                &run_id,
                prompt,
                &options,
                step_id,
            )
            .map_err(autotest_project_rpc_err)?;
            Ok(created)
        }
        "autotest.runs.execute" => {
            // ADR 0413 step D5: the batch runs on the host now. Dispatch is
            // synchronous (a refusal must reach the caller before a background
            // batch exists); the scripts run in a blocking task and report
            // through the same workflow steps the engine wrote.
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let body = params.get("body").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let dispatched = {
                let data_dir = data_dir.clone();
                let project = project_id.clone();
                let run = run_id.clone();
                let body = body.clone();
                tokio::task::spawn_blocking(move || {
                    crate::autotest::runs_execute::dispatch(&data_dir, &project, &run, &body)
                })
                .await
                .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
                .map_err(autotest_project_rpc_err)?
            };
            let script_total = dispatched.rows.len();
            let script_ids: Vec<String> = dispatched.script_ids.iter().take(10).cloned().collect();
            let timeout_s = dispatched.timeout_s;
            let rows = dispatched.rows.clone();
            let bg_dir = data_dir.clone();
            let bg_project = project_id.clone();
            let bg_run = run_id.clone();
            tokio::task::spawn_blocking(move || {
                crate::autotest::runs_execute::run_batch(
                    &bg_dir,
                    &bg_project,
                    &bg_run,
                    &rows,
                    timeout_s,
                );
            });
            Ok(json!({
                "ok": true,
                "summary": format!("已投递 {script_total} 个脚本，轮询 run 状态获取结果"),
                "data": {
                    "run_id": run_id,
                    "status": "started",
                    "script_total": script_total,
                    "script_ids": script_ids,
                },
                "refs": [{ "kind": "run", "id": run_id }],
            }))
        }
        "autotest.runs.report" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let body = params.get("body").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer =
                crate::autotest::forward::run_report(&data_dir, &project_id, &run_id, &body)
                    .await
                    .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        "autotest.repo.conflicts" => {
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer = crate::autotest::forward::repo_conflicts(&data_dir)
                .await
                .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        "autotest.repo.merge" => {
            let body = params.get("body").cloned().unwrap_or_else(|| json!({}));
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer = crate::autotest::forward::repo_merge(&data_dir, &body)
                .await
                .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        "autotest.executions.run" | "autotest.scripts.run" => {
            let project_id = autotest_project_id(&params)?;
            let script_id = autotest_script_id(&params)?;
            let timeout_s = params
                .get("timeoutS")
                .and_then(Value::as_u64)
                .unwrap_or(300);
            let background = params
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let data_dir = { state.lock().await.data_dir.clone() };
            let max_attempts = params
                .get("maxAttempts")
                .and_then(Value::as_u64)
                .unwrap_or(1);
            if background {
                let project = project_id.clone();
                let script = script_id.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = if max_attempts > 1 {
                        crate::autotest::executor::run_with_attempts(
                            &data_dir,
                            &project,
                            &script,
                            timeout_s,
                            max_attempts as u32,
                        )
                    } else {
                        crate::autotest::executor::run_script(
                            &data_dir, &project, &script, timeout_s,
                        )
                    };
                });
                return Ok(json!({
                    "status": "started",
                    "script_id": script_id,
                    "project_id": project_id,
                    "max_attempts": max_attempts,
                }));
            }
            tokio::task::spawn_blocking(move || {
                if max_attempts > 1 {
                    crate::autotest::executor::run_with_attempts(
                        &data_dir,
                        &project_id,
                        &script_id,
                        timeout_s,
                        max_attempts as u32,
                    )
                } else {
                    crate::autotest::executor::run_script(
                        &data_dir,
                        &project_id,
                        &script_id,
                        timeout_s,
                    )
                }
            })
            .await
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
            .map_err(autotest_project_rpc_err)
        }
        "autotest.cases.run" => {
            let project_id = autotest_project_id(&params)?;
            let case_id = params
                .get("caseId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .ok_or_else(|| rpc_err(1000, "caseId is required", "INVALID_ARGUMENT"))?;
            let timeout_s = params
                .get("timeoutS")
                .and_then(Value::as_u64)
                .unwrap_or(300);
            // Retry budget, same knob as the engine's `?max_attempts=` (default 1).
            let max_attempts = params
                .get("maxAttempts")
                .and_then(Value::as_u64)
                .map(|value| value.min(u32::MAX as u64) as u32)
                .unwrap_or(1);
            let background = params
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let data_dir = { state.lock().await.data_dir.clone() };
            if background {
                let project = project_id.clone();
                let case = case_id.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = crate::autotest::executor::run_case(
                        &data_dir,
                        &project,
                        &case,
                        timeout_s,
                        max_attempts,
                    );
                });
                return Ok(json!({ "status": "started", "case_id": case_id }));
            }
            tokio::task::spawn_blocking(move || {
                crate::autotest::executor::run_case(
                    &data_dir,
                    &project_id,
                    &case_id,
                    timeout_s,
                    max_attempts,
                )
            })
            .await
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
            .map_err(autotest_project_rpc_err)
        }
        "autotest.plans.fire" => {
            let project_id = autotest_project_id(&params)?;
            let plan_id = params
                .get("planId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .ok_or_else(|| rpc_err(1000, "planId is required", "INVALID_ARGUMENT"))?;
            let manual = params
                .get("manual")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let background = params
                .get("background")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let data_dir = { state.lock().await.data_dir.clone() };
            if background {
                let project = project_id.clone();
                let plan = plan_id.clone();
                tokio::task::spawn_blocking(move || {
                    let _ = crate::autotest::plan_fire::fire(&data_dir, &project, &plan, manual);
                });
                return Ok(json!({
                    "ok": true,
                    "summary": format!("计划 {plan_id} 已在后台触发"),
                    "data": { "duplicate": false, "background": true },
                    "refs": [{ "kind": "plan", "id": plan_id }],
                }));
            }
            tokio::task::spawn_blocking(move || {
                crate::autotest::plan_fire::fire(&data_dir, &project_id, &plan_id, manual)
            })
            .await
            .map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))?
            .map_err(autotest_project_rpc_err)
        }
        "autotest.executions.cancel" => {
            let project_id = autotest_project_id(&params)?;
            let execution_id = params
                .get("executionId")
                .and_then(Value::as_i64)
                .ok_or_else(|| rpc_err(1000, "executionId is required", "INVALID_ARGUMENT"))?;
            let data_dir = { state.lock().await.data_dir.clone() };
            let answer = crate::autotest::executor::cancel(&data_dir, &project_id, execution_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(answer)
        }
        "autotest.executions.list" => {
            let project_id = autotest_project_id(&params)?;
            let st = state.lock().await;
            let listed = crate::autotest::executions::list(&st.data_dir, &project_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.executions.get" => {
            let project_id = autotest_project_id(&params)?;
            let execution_id = params
                .get("executionId")
                .and_then(Value::as_i64)
                .ok_or_else(|| rpc_err(1000, "executionId is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let detail = crate::autotest::executions::get(&st.data_dir, &project_id, execution_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(detail)
        }
        "autotest.executions.cases" => {
            let project_id = autotest_project_id(&params)?;
            let execution_id = params
                .get("executionId")
                .and_then(Value::as_i64)
                .ok_or_else(|| rpc_err(1000, "executionId is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let cases = crate::autotest::executions::cases(&st.data_dir, &project_id, execution_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(cases)
        }
        "autotest.executions.junit" => {
            let project_id = autotest_project_id(&params)?;
            let execution_id = params
                .get("executionId")
                .and_then(Value::as_i64)
                .ok_or_else(|| rpc_err(1000, "executionId is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let xml = crate::autotest::executions::junit(&st.data_dir, &project_id, execution_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(xml)
        }
        "autotest.bugs.list" => {
            let project_id = autotest_project_id(&params)?;
            let status = params.get("status").and_then(Value::as_str);
            let limit = params.get("limit").and_then(Value::as_i64);
            let st = state.lock().await;
            let listed = crate::autotest::bugs::list(&st.data_dir, &project_id, status, limit)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.pending.list" => {
            let project_id = autotest_project_id(&params)?;
            let limit = params.get("limit").and_then(Value::as_i64);
            let st = state.lock().await;
            let listed = crate::autotest::pending::list(&st.data_dir, &project_id, limit)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.runs.list" => {
            let project_id = autotest_project_id(&params)?;
            let limit = params.get("limit").and_then(Value::as_i64);
            let st = state.lock().await;
            let listed = crate::autotest::runs::list(&st.data_dir, &project_id, limit)
                .map_err(autotest_project_rpc_err)?;
            Ok(listed)
        }
        "autotest.runs.status" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = params
                .get("runId")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| rpc_err(1000, "runId is required", "INVALID_ARGUMENT"))?;
            let st = state.lock().await;
            let status = crate::autotest::run_status::status(&st.data_dir, &project_id, run_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(status)
        }
        "autotest.runs.get" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let st = state.lock().await;
            let run = crate::autotest::runs::get(&st.data_dir, &project_id, &run_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(run)
        }
        "autotest.runs.reportContent" => {
            let project_id = autotest_project_id(&params)?;
            let run_id = autotest_run_id(&params)?;
            let st = state.lock().await;
            let report = crate::autotest::runs::report_content(&st.data_dir, &project_id, &run_id)
                .map_err(autotest_project_rpc_err)?;
            Ok(report)
        }
        _ => Err(rpc_err(
            -32601,
            format!("method not found: {method}"),
            "NOT_FOUND",
        )),
    }
}
