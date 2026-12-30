//! `POST /script-author`: cases → pytest files on disk + rows in `scripts`.
//!
//! Split out of `routes_design` because it carries the contract-driven assertion
//! generation, the "never overwrite a hand-filled script" rule and the vacuity
//! probe — three behaviours that deserve their own file.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{Path as UrlPath, State};
use axum::Json;
use serde_json::{json, Map, Value};

use crate::config;
use crate::error::{ApiError, ApiResult};
use crate::knowledge::{recipe, recipe_citations, script_validate};
use crate::script_state;
use crate::state::AppState;

use super::routes::{
    field_bool, field_text, last_payload_or_empty, require_run, run_envelope, Ctx,
};
use super::{
    action_cache, adapters, assertion_gen, author_prompt, cases as case_service, consistency,
    dut_contract, dut_stub, heal, prompts, recipe_calls, scripts as script_service, store, vacuity,
};

/// The generated fake device's file name in the project's scripts directory.
pub const DUT_STUB_FILE: &str = "dut_stub.py";

/// Insert the derived review annotation into a generated script's docstring,
/// right after the "生成方式：" line. Idempotent: a script that already carries
/// one (regenerated in place) is left untouched. The annotation is a comment
/// line so neither pytest collection nor direct-python execution is affected,
/// and it contains none of the markers `check_scripts` / `script_state` measure.
fn insert_review_annotation(content: &str, annotation: &str) -> String {
    if content.contains("# 机械门禁：") {
        return content.to_string();
    }
    let marker = "生成方式：";
    let mut out = String::with_capacity(content.len() + annotation.len() + 2);
    let mut inserted = false;
    for line in content.split_inclusive('\n') {
        out.push_str(line);
        if !inserted && line.contains(marker) {
            out.push_str(annotation);
            out.push('\n');
            inserted = true;
        }
    }
    if inserted {
        out
    } else {
        // No docstring header (an unusual hand-built script): prepend the note.
        format!("{annotation}\n{content}")
    }
}

/// The interpreter used for the vacuity probe and for container documents.
fn python_executable(service_root: &PathBuf) -> PathBuf {
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTHON") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    config::python_executable(service_root).unwrap_or_else(|| PathBuf::from("python"))
}

/// `POST /script-author` — cases → pytest skeletons, plus the scripts table row
/// and the file on disk.
///
/// The executor reads the scripts table (`filepath` points at a real file), so
/// the row has to land before a run can be dispatched.
pub async fn script_author(
    State(state): State<Arc<AppState>>,
    UrlPath(project_id): UrlPath<String>,
    Json(body): Json<Value>,
) -> ApiResult<Json<Value>> {
    let ctx = Ctx::open(&state, &project_id)?;
    let run_id = field_text(&body, "run_id");
    let conn = ctx.conn()?;
    require_run(&conn, &run_id)?;

    let designed = last_payload_or_empty(&conn, &run_id, "autotest_case_design")?;
    let mut cases = match body.get("cases").and_then(Value::as_array) {
        Some(list) => list.clone(),
        None => designed
            .get("cases")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
    };
    if cases.is_empty() {
        return Err(ApiError::conflict("还没有用例，先调用 case-design"));
    }
    // case-design returns "title → case id" after persisting: the script's case_id
    // should point at the real case, and older data (case_id holds a title) keeps
    // working through the title fallback.
    let case_ids: BTreeMap<String, String> = designed
        .get("case_ids")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|text| (key.clone(), text.to_string()))
                })
                .collect()
        })
        .unwrap_or_default();
    // A person's edits live in `test_cases`; the design payload is the snapshot
    // from design time. Overlay the saved rows before anything reads the cases,
    // so an edited title/steps/expected is what the scripts are generated from.
    case_service::overlay_saved_edits(&conn, &mut cases, &case_ids);

    // The recipe the authoring model reads, assembled instead of searched:
    // cases first, then 任务说明 → 契约条目 → 已验证范例 → 规则页, fitted to a
    // character budget. Nothing about the produced scripts changes here; this is
    // what the agent filling the skeletons is given instead of its own search
    // results, and it is recorded with the step so the budget can be measured.
    //
    // Fail-soft on purpose: the recipe is additive context, and a project whose
    // knowledge tables cannot be read must still get its scripts. The warning
    // (and the null in the step payload) is what makes the degradation visible.
    let mut author_context =
        match author_prompt::build(&conn, &project_id, &cases, author_prompt::DEFAULT_BUDGET) {
            Ok(assembled) => Some(assembled),
            Err(error) => {
                tracing::warn!(
                    project_id = %project_id,
                    run_id = %run_id,
                    detail = %error.detail,
                    "author context unavailable; the step continues without the recipe book"
                );
                None
            }
        };
    // A project's edited `script-author` prompt rides along: the author step is
    // told how this project wants scripts written, not only the shipped rules.
    if let Some(local) = prompts::override_body(&conn, "script-author")? {
        author_context = author_context.map(|assembled| assembled.with_local_rules(&local));
    }
    let scripts_dir = ctx.scripts_dir()?;
    // Which documented entries each case's script must cite, built before the
    // template runs so the generated bytes name the contract instead of waiting
    // for a model to remember it. Deterministic and fail-soft: a project whose
    // recipe tables cannot be read still gets its scripts, and the null in the
    // step payload is what makes that visible.
    let recipe_plan = match recipe_calls::plan(&conn, &project_id, &cases) {
        Ok(plan) => Some(plan),
        Err(error) => {
            tracing::warn!(
                project_id = %project_id,
                run_id = %run_id,
                detail = %error.detail,
                "recipe plan unavailable; the scripts are authored without contract references"
            );
            None
        }
    };
    // With a DUT contract the assertions can be generated; cases without one stay
    // skeletons and are reported as "missing an interface".
    let contract = dut_contract::load(&conn, &project_id)?;
    let mut assertions: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut contract_notes: Vec<Value> = Vec::new();
    for case in &cases {
        let function_point = case
            .get("function_point")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let title = case
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let Some(entry) = contract.resolve(&function_point) else {
            contract_notes.push(json!({
                "title": title,
                "function_point": function_point,
                "reason": "missing_contract",
            }));
            continue;
        };
        // Exception cases use the negative polarity: feed an out-of-range value and
        // assert the DUT rejects it. Without a `raises` contract nothing is
        // generated, rather than a fake assertion.
        let polarity = if case.get("case_type").and_then(Value::as_str) == Some("异常") {
            Some("negative")
        } else {
            None
        };
        // A project may take the assertion step over: a command that answers with
        // its own lines, or a hand-written result. `builtin` (the default) keeps
        // the generated assertions below untouched.
        let assert_input = json!({
            "stage": "assert",
            "title": &title,
            "function_point": &function_point,
            "case_type": case.get("case_type").cloned().unwrap_or(Value::Null),
            "case": case,
            "driver": &contract.driver,
            "imports": &contract.imports,
            "polarity": polarity,
            "entry": {
                "factory": &entry.factory,
                "arrange": &entry.arrange,
                "observe": &entry.observe,
                "expect": &entry.expect,
                "tolerance": entry.tolerance,
                "unit": &entry.unit,
                "validators": &entry.validators,
            },
        });
        let adapted = adapters::assertion_override(&conn, &ctx.dir, &title, &assert_input)?;
        let lines: Result<Vec<String>, String> = match adapted {
            Some(result) => result,
            None => {
                assertion_gen::generate(case, entry, &contract.driver, &contract.imports, polarity)
                    .map(|generated| generated.body)
                    .map_err(|problem| problem.0.to_string())
            }
        };
        match lines {
            Ok(lines) => {
                assertions.insert(title, lines);
            }
            Err(reason) => contract_notes.push(json!({
                "title": title,
                "function_point": function_point,
                "reason": reason,
            })),
        }
    }

    let sdk = {
        let value = field_text(&body, "sdk");
        if value.is_empty() {
            "pytest".to_string()
        } else {
            value
        }
    };
    // The fake device. The documented calls the author step drafts have never
    // executed, because there was nothing to call; this module is that something,
    // built from the same contract rows and written next to the scripts so
    // `import dut_stub` resolves. No device, no invented values — see
    // [`dut_stub`] for the rule that decides every answer.
    let (stub, stub_path) = match dut_stub::load(&conn, &project_id) {
        Ok(stub) if !stub.is_empty() => {
            let path = scripts_dir.join(DUT_STUB_FILE);
            match std::fs::write(&path, stub.source()) {
                Ok(()) => (Some(stub), Some(path)),
                Err(error) => {
                    tracing::warn!(
                        project_id = %project_id,
                        run_id = %run_id,
                        detail = %error,
                        "fake device could not be written; the scripts stay skeletons"
                    );
                    (None, None)
                }
            }
        }
        Ok(_) => (None, None),
        Err(error) => {
            tracing::warn!(
                project_id = %project_id,
                run_id = %run_id,
                detail = %error.detail,
                "fake device unavailable; the scripts stay skeletons"
            );
            (None, None)
        }
    };
    // Per case: execute the documented call through the stub and assert whatever the
    // entry documents. A case whose entries document nothing judgeable gets no body
    // and keeps its skip — a body of bare calls would be a green test that checked
    // nothing.
    let mut bodies: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut body_gaps: Vec<Value> = Vec::new();
    if let (Some(stub), Some(plan)) = (stub.as_ref(), recipe_plan.as_ref()) {
        for case in &cases {
            let title = case
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let Some(matched) = plan.matched.get(&title) else {
                continue;
            };
            if assertions.contains_key(&title) {
                // A function-point contract already asserted this case from the
                // requirement's own numbers; the interface-derived body is weaker.
                continue;
            }
            let built = stub.body(matched);
            if built.is_runnable() {
                bodies.insert(title.clone(), built.lines);
            }
            if !built.unanswered.is_empty() {
                body_gaps.push(json!({
                    "title": title,
                    "entries": built.unanswered,
                }));
            }
        }
    }
    let authored = {
        let empty = BTreeMap::new();
        let blocks = recipe_plan
            .as_ref()
            .map(|plan| &plan.blocks)
            .unwrap_or(&empty);
        script_service::author_scripts_with(&cases, &sdk, &assertions, blocks, &bodies)
            .map_err(ApiError::internal)?
    };
    let mut asserted_by_type: Vec<(String, i64)> = Vec::new();
    for case in &cases {
        let title = case.get("title").and_then(Value::as_str).unwrap_or("");
        if assertions.contains_key(title) {
            let key = case
                .get("case_type")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .unwrap_or("功能")
                .to_string();
            if let Some(entry) = asserted_by_type.iter_mut().find(|entry| entry.0 == key) {
                entry.1 += 1;
            } else {
                asserted_by_type.push((key, 1));
            }
        }
    }
    // Only "missing contract" is counted here — a contract that exists but whose
    // clause has no number is a different problem, and mixing them inflates the
    // number the summary reports.
    let missing_notes: Vec<Value> = contract_notes
        .iter()
        .filter(|note| note.get("reason").and_then(Value::as_str) == Some("missing_contract"))
        .cloned()
        .collect();
    let mut missing_points: Vec<String> = missing_notes
        .iter()
        .filter_map(|note| note.get("function_point").and_then(Value::as_str))
        .filter(|value| !value.is_empty())
        .map(|value| value.to_string())
        .collect();
    missing_points.sort();
    missing_points.dedup();
    let no_number_notes: Vec<Value> = contract_notes
        .iter()
        .filter(|note| {
            note.get("reason")
                .and_then(Value::as_str)
                .map(|reason| reason.starts_with("用例没有条款数值"))
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    // Script rules have to be judgeable too: a skeleton written as `assert True`
    // or one that forgets to skip runs green the moment the executor collects it.
    let mut authored_scripts = authored["scripts"].as_array().cloned().unwrap_or_default();

    // Verified-action cache (e2e's `--strict-cache`): with `cache: "strict"` a
    // case whose script is still cached for these exact inputs is answered from
    // the cache, and any miss is 409 CACHE_MISS — never a silent regeneration.
    let cache_mode = field_text(&body, "cache");
    let strict_cache = cache_mode == "strict";
    let contract_signature = format!(
        "{}|{}",
        contract.driver,
        contract
            .entries
            .iter()
            .map(|(key, entry)| format!(
                "{key}={}:{}:{}",
                entry.kind(),
                entry.value_text(),
                entry.tolerance
            ))
            .collect::<Vec<_>>()
            .join(";")
    );
    let case_by_title: BTreeMap<String, Value> = cases
        .iter()
        .filter_map(|case| {
            case.get("title")
                .and_then(Value::as_str)
                .map(|title| (title.to_string(), case.clone()))
        })
        .collect();
    let mut cache_hits = 0usize;
    if strict_cache {
        let mut misses: Vec<String> = Vec::new();
        for item in authored_scripts.iter_mut() {
            let title = item
                .get("case_ref")
                .and_then(|reference| reference.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let case = case_by_title
                .get(&title)
                .cloned()
                .unwrap_or_else(|| json!({}));
            let fingerprint = action_cache::fingerprint(&title, &case, &contract_signature);
            match action_cache::lookup(&scripts_dir, &title, &fingerprint) {
                Some(content) => {
                    cache_hits += 1;
                    if let Value::Object(ref mut map) = item {
                        map.insert("content".to_string(), Value::from(content));
                    }
                }
                None => misses.push(action_cache::miss_reason(
                    &scripts_dir,
                    &title,
                    &fingerprint,
                )),
            }
        }
        if !misses.is_empty() {
            return Err(ApiError::conflict(format!(
                "CACHE_MISS：{} 条用例没有可用的已验证脚本缓存（{}）",
                misses.len(),
                misses.join("；")
            )));
        }
    }
    let script_judgement = consistency::check_scripts(&authored_scripts);

    let overwrite = field_bool(&body, "overwrite", false);
    let allow_weaken = field_bool(&body, "allow_weaken", false);
    let mut created: Vec<Value> = Vec::new();
    let mut preserved: Vec<String> = Vec::new();
    // Replacements refused by the assertion guard: an overwrite that would take an
    // asserted script down to a skeleton keeps the old file and says why.
    let mut weakened: Vec<Value> = Vec::new();
    // What actually ended up on disk, per script — the text the validator reads.
    let mut on_disk: Vec<(String, String)> = Vec::new();
    // `(script id, text)` for the entry → script index, refreshed once after the
    // loop instead of once per file.
    let mut indexed: Vec<(String, String)> = Vec::new();
    for item in &authored_scripts {
        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
        let filepath = scripts_dir.join(name);
        let content = item.get("content").and_then(Value::as_str).unwrap_or("");
        // A script that already carries assertions is not overwritten by a
        // skeleton: re-generating cases would throw away days of hand-filling, and
        // "regenerate" is one click in the pipeline. With `overwrite` the guard
        // still refuses a replacement that is *weaker* than the file it replaces.
        let mut keep_file = false;
        let mut existing_text = String::new();
        if filepath.is_file() {
            existing_text = script_state::read_script_text(&filepath.to_string_lossy());
            let before = script_state::classify(&existing_text);
            if !overwrite {
                keep_file = before.state == "asserted";
            } else if !allow_weaken {
                if let heal::Weakening::Dropped {
                    before: old_asserts,
                    after: new_asserts,
                    skip_added,
                } = heal::assess(&existing_text, content)
                {
                    keep_file = true;
                    weakened.push(json!({
                        "name": name,
                        "before_asserts": old_asserts,
                        "after_asserts": new_asserts,
                        "skip_added": skip_added,
                        "reason": heal::refusal(old_asserts, new_asserts, skip_added),
                    }));
                }
            }
        }
        if keep_file {
            // The file stays, but the association is refreshed: case ids change
            // when cases are re-designed and a stale case_id makes a good script an
            // orphan.
            preserved.push(name.to_string());
            on_disk.push((name.to_string(), existing_text.clone()));
        } else {
            // In-script review annotation, derived from the judgement
            // `check_scripts` already produced for this exact generated text.
            // Comment line inside the docstring: pytest and direct-python both
            // ignore it, and it changes none of the measured fields, so the
            // judgement cannot drift from what the file claims.
            let annotation = consistency::review_annotation(&script_judgement, name);
            let annotated = insert_review_annotation(content, &annotation);
            std::fs::write(&filepath, &annotated)?;
            on_disk.push((name.to_string(), annotated));
        }
        let title = item
            .get("case_ref")
            .and_then(|reference| reference.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let case_ref = case_ids
            .get(title)
            .cloned()
            .unwrap_or_else(|| title.to_string());
        let language = item
            .get("language")
            .and_then(Value::as_str)
            .unwrap_or("python");
        // Upsert by file name rather than inserting again: regenerating one case's
        // script used to leave a second row with the same name, inflating the
        // script count and doubling the assertion coverage.
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM scripts WHERE name = ?1 LIMIT 1",
                [name],
                |row| row.get(0),
            )
            .ok();
        let script_id = match existing {
            Some(script_id) => {
                conn.execute(
                    "UPDATE scripts SET case_id = ?1, language = ?2, status = '就绪', filepath = ?3, \
                     updated_at = CURRENT_TIMESTAMP WHERE id = ?4",
                    rusqlite::params![
                        case_ref,
                        language,
                        filepath.to_string_lossy(),
                        script_id
                    ],
                )?;
                script_id
            }
            None => {
                let script_id =
                    format!("script_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
                conn.execute(
                    "INSERT INTO scripts (id, case_id, name, language, status, filepath) \
                     VALUES (?1, ?2, ?3, ?4, '就绪', ?5)",
                    rusqlite::params![
                        script_id,
                        case_ref,
                        name,
                        language,
                        filepath.to_string_lossy()
                    ],
                )?;
                script_id
            }
        };
        // Collected, not indexed per script: the batch is refreshed in one
        // transaction after the loop (see `refresh_scripts`), because a commit on
        // this host costs ~200 ms and a case set is a dozen files.
        indexed.push((
            script_id.clone(),
            if keep_file {
                existing_text.clone()
            } else {
                item.get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            },
        ));
        created.push(json!({
            "script_id": script_id,
            "name": name,
            "filepath": filepath.to_string_lossy(),
            "case_type": item
                .get("case_ref")
                .and_then(|reference| reference.get("case_type"))
                .cloned()
                .unwrap_or(Value::Null),
            "preserved": keep_file,
        }));
    }

    // Cache what was actually written, keyed by the inputs it was generated from:
    // a later `cache: "strict"` call replays these bytes instead of regenerating.
    let mut cache_written = 0usize;
    for (name, text) in &on_disk {
        let Some(item) = authored_scripts
            .iter()
            .find(|item| item.get("name").and_then(Value::as_str) == Some(name.as_str()))
        else {
            continue;
        };
        let title = item
            .get("case_ref")
            .and_then(|reference| reference.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let case = case_by_title
            .get(title)
            .cloned()
            .unwrap_or_else(|| json!({}));
        let fingerprint = action_cache::fingerprint(title, &case, &contract_signature);
        if action_cache::store(&scripts_dir, title, &fingerprint, name, text).is_ok() {
            cache_written += 1;
        }
    }

    // The scripts are on disk and in `scripts`, so the entry → script index is
    // refreshed from exactly the bytes that were written, in one transaction for the
    // whole batch. Fail-soft for the same reason the validator below is: the column
    // is derived, and a step that stopped authoring because an index write failed
    // would be turned off the first time it was.
    if let Err(error) = recipe_citations::refresh_scripts(&conn, &project_id, &indexed) {
        tracing::warn!(
            project_id = %project_id,
            run_id = %run_id,
            scripts = indexed.len(),
            detail = %error.detail,
            "citation index unavailable; the scripts were still written"
        );
    }

    // Read the citation table back: this is the ruler the step is measured with, so
    // the step reports what the index actually recorded rather than how many blocks
    // it planned. A script with no citation while the contract documents citable
    // entries is the exact failure this unit exists for — it becomes a warning on
    // the step instead of a silently empty column in the wiki.
    let citation_audit = {
        let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
        match recipe_calls::audit(&conn, &project_id, &ids) {
            Ok(report) => Some(report),
            Err(error) => {
                tracing::warn!(
                    project_id = %project_id,
                    run_id = %run_id,
                    detail = %error.detail,
                    "citation audit unavailable; the scripts were still written"
                );
                None
            }
        }
    };
    let citations_ok = citation_audit
        .as_ref()
        .map(|report| report.ok())
        .unwrap_or(true);

    // Unit 4 of the knowledge design: the scripts are on disk, so code — not a
    // model — now checks whether they copied the contract. Fail-soft and
    // non-blocking: an unrunnable script helps nobody, and a validator that stops
    // the step would be turned off the first time it was wrong.
    let mut validation = script_validate::ValidationReport::default();
    for (name, text) in &on_disk {
        match script_validate::validate_script(&conn, &project_id, text) {
            Ok(report) => validation.absorb(name, report),
            Err(error) => tracing::warn!(
                project_id = %project_id,
                run_id = %run_id,
                script = %name,
                detail = %error.detail,
                "script validation unavailable; the script was still written"
            ),
        }
    }
    if !validation.is_clean() {
        tracing::warn!(
            project_id = %project_id,
            run_id = %run_id,
            violations = validation.violations.len(),
            checked = validation.checked,
            kinds = ?validation.kind_counts(),
            "generated scripts disagree with the contract; written anyway"
        );
    }
    let validation_repair = if validation.is_clean() {
        String::new()
    } else {
        match recipe::list_contract(&conn, &project_id, &recipe::ContractFilter::default()) {
            Ok(entries) => script_validate::render_repair(&validation, &entries),
            Err(error) => {
                tracing::warn!(
                    project_id = %project_id,
                    detail = %error.detail,
                    "repair prompt unavailable; violations are in the step payload"
                );
                String::new()
            }
        }
    };
    let mut validation_payload = validation.payload();
    if let Value::Object(map) = &mut validation_payload {
        map.insert("repair".to_string(), json!(validation_repair));
        // The coverage hints ("calls the entry but asserts nothing yet", "pure
        // skeleton, cites nothing") travel with the report: they are the words a
        // reader needs to tell "not finished" apart from "disagrees with the
        // contract", and they are what the step summary counts.
        map.insert(
            "coverage_hints".to_string(),
            json!(validation.coverage_hints()),
        );
    }

    let vacuity_report = if field_bool(&body, "check_vacuity", true) && !assertions.is_empty() {
        let cases_vec = cases.clone();
        vacuity::check(
            &scripts_dir,
            &cases_vec,
            &contract,
            &sdk,
            &python_executable(&ctx.service_root()),
            Duration::from_secs(240),
        )
    } else {
        json!({ "checked": 0, "vacuous": [], "skipped": [], "errors": [] })
    };
    let vacuous_count = vacuity_report["vacuous"]
        .as_array()
        .map(|list| list.len())
        .unwrap_or(0);
    let judgement_ok = script_judgement["ok"].as_bool().unwrap_or(false);
    let script_issues = script_judgement["issues"]
        .as_array()
        .map(|list| list.len())
        .unwrap_or(0);
    let exceptional_asserted = asserted_by_type
        .iter()
        .find(|entry| entry.0 == "异常")
        .map(|entry| entry.1)
        .unwrap_or(0);

    let mut step_summary = format!("生成 {} 个脚本", created.len());
    if let Some(report) = recipe_plan.as_ref() {
        if report.matched_scripts() != 0 {
            step_summary.push_str(&format!(
                "，{} 个脚本引用了 {} 条契约条目",
                report.matched_scripts(),
                report.matched_references()
            ));
        }
        if let Some(reason) = report.skipped_reason {
            let text = match reason {
                "no_contract" => "知识库里没有契约条目，只能出骨架（先导入接口/需求文档）",
                "no_citable_entry" => {
                    "契约条目的名字在 Python 里引用不了（不是标识符、也不是不含空白的单个名字，且没有 0x 标识），脚本无法引用"
                }
                _ => "契约条目不可用，只能出骨架",
            };
            step_summary.push_str(&format!("；{text}"));
        } else if !report.uncovered.is_empty() {
            step_summary.push_str(&format!(
                "；{} 条用例没有对得上的契约条目（脚本仍是骨架）",
                report.uncovered.len()
            ));
        }
    }
    if let Some(report) = citation_audit.as_ref() {
        if !report.ok() {
            step_summary.push_str(&format!(
                "；引用索引里 {}/{} 个脚本一条契约引用都没有",
                report.uncited.len(),
                report.scripts
            ));
        }
    }
    if !assertions.is_empty() {
        step_summary.push_str(&format!("（其中 {} 个带契约断言", assertions.len()));
        if exceptional_asserted != 0 {
            step_summary.push_str(&format!("，异常 {exceptional_asserted} 条"));
        }
        step_summary.push('）');
    }
    if !missing_points.is_empty() {
        step_summary.push_str(&format!(
            "，{} 个功能点还缺被测件契约（{} 条用例只能是骨架）",
            missing_points.len(),
            missing_notes.len()
        ));
    }
    if !no_number_notes.is_empty() {
        step_summary.push_str(&format!(
            "，另有 {} 条用例的条款里没有数值，断言无从生成",
            no_number_notes.len()
        ));
    }
    if !preserved.is_empty() {
        step_summary.push_str(&format!("，保留 {} 个已补断言的脚本", preserved.len()));
    }
    if vacuous_count != 0 {
        step_summary.push_str(&format!("，变异抽查发现 {vacuous_count} 条空断言"));
    }
    if !judgement_ok {
        step_summary.push_str(&format!("，不符合提示词规则 {script_issues} 处"));
    }
    let unasserted_cited = validation
        .advisory_kinds()
        .get("missing-assertion")
        .copied()
        .unwrap_or(0);
    if unasserted_cited != 0 {
        step_summary.push_str(&format!(
            "，{unasserted_cited} 个脚本对上了契约条目但还没有断言"
        ));
    }
    if !bodies.is_empty() {
        step_summary.push_str(&format!(
            "，{} 个脚本带假设备真断言（执行的是契约条目，不是真实 DUT）",
            bodies.len()
        ));
    }
    if !body_gaps.is_empty() {
        step_summary.push_str(&format!(
            "，{} 个脚本的条目没有可判定属性，仍跳过",
            body_gaps.len()
        ));
    }
    if let Some(stub) = stub.as_ref() {
        if !stub.contradictions.is_empty() {
            step_summary.push_str(&format!(
                "，契约条目自相矛盾 {} 处（默认值越界/范围反向）",
                stub.contradictions.len()
            ));
        }
    }

    let prompt = prompts::marker_for(&conn, &ctx.service_root(), "script-author");
    // The step is only `ok` when every deterministic check agrees: the prompt
    // rules, the vacuity probe, the contract validation, and — new here — every
    // script citing at least one documented entry. A zero-citation batch used to
    // be reported as a clean success; that is exactly how 20 skeletons shipped
    // with an empty citation column and nobody noticed.
    let step_status = if judgement_ok && vacuous_count == 0 && validation.is_clean() && citations_ok
    {
        "ok"
    } else {
        "warning"
    };
    store::append_step(
        &conn,
        &run_id,
        "autotest_script_author",
        "authored",
        step_status,
        &step_summary,
        Some(&json!({
            "scripts": created,
            "stats": authored["stats"].clone(),
            "preserved": preserved,
            "contract_missing_total": missing_notes.len(),
            "contract_missing_points": missing_points,
            "prompt": prompt,
            "author_context": author_context
                .as_ref()
                .map(|assembled| assembled.step_payload())
                .unwrap_or(Value::Null),
            "consistency": script_judgement,
            "vacuity": vacuity_report,
            "validation": validation_payload,
            "recipe_contract": recipe_plan
                .as_ref()
                .map(|plan| plan.summary())
                .unwrap_or(Value::Null),
            "citations": citation_audit
                .as_ref()
                .map(|report| report.payload())
                .unwrap_or(Value::Null),
            "dut_stub": json!({
                "file": stub_path.as_ref().map(|path| path.to_string_lossy().to_string()),
                "answers": stub.as_ref().map(|stub| stub.answers.len()).unwrap_or(0),
                "decidable": stub.as_ref().map(|stub| stub.decidable()).unwrap_or(0),
                "contradictions": stub
                    .as_ref()
                    .map(|stub| stub.contradictions.clone())
                    .unwrap_or_default(),
                "scripts_asserted": bodies.len(),
                "scripts_skipped": body_gaps.len(),
            }),
        })),
    )?;
    store::touch_run(&conn, &run_id, Some("authored"), None)?;

    let mut asserted_map = Map::new();
    for (key, value) in &asserted_by_type {
        asserted_map.insert(key.clone(), json!(value));
    }
    let skeleton_remaining = created.len() as i64
        - assertions.len() as i64
        - bodies.len() as i64
        - preserved.len() as i64;
    let stub_payload = json!({
        "file": stub_path.as_ref().map(|path| path.to_string_lossy().to_string()),
        "answers": stub.as_ref().map(|stub| stub.answers.len()).unwrap_or(0),
        "decidable": stub.as_ref().map(|stub| stub.decidable()).unwrap_or(0),
        "unanswered": stub
            .as_ref()
            .map(|stub| stub.unanswered.clone())
            .unwrap_or_default(),
        "contradictions": stub
            .as_ref()
            .map(|stub| stub.contradictions.clone())
            .unwrap_or_default(),
        "scripts_asserted": bodies.len(),
        "scripts_skipped": body_gaps.len(),
        "gaps": body_gaps.iter().take(20).cloned().collect::<Vec<_>>(),
    });
    let data = json!({
        "run_id": run_id,
        "script_total": created.len(),
        "scripts": created.iter().take(10).cloned().collect::<Vec<_>>(),
        "stats": authored["stats"].clone(),
        "preserved": preserved,
        "preserved_total": preserved.len(),
        "weakened": weakened,
        "weakened_total": weakened.len(),
        "cache": {
            "mode": if strict_cache { "strict" } else { "off" },
            "hits": cache_hits,
            "written": cache_written,
        },
        "asserted_generated": assertions.len(),
        "asserted_by_type": Value::Object(asserted_map),
        "skeleton_remaining": skeleton_remaining,
        "dut_stub": stub_payload,
        "contract_notes": contract_notes.iter().take(20).cloned().collect::<Vec<_>>(),
        "contract_missing_cases": missing_notes.len(),
        "contract_missing_points": missing_points,
        "notes_without_numbers": no_number_notes.len(),
        "vacuity": vacuity_report,
        "prompt": prompt,
        "consistency": script_judgement,
        "recipe_contract": recipe_plan
            .as_ref()
            .map(|plan| plan.summary())
            .unwrap_or(Value::Null),
        "citations": citation_audit
            .as_ref()
            .map(|report| report.payload())
            .unwrap_or(Value::Null),
    });

    let mut summary = format!("生成 {} 个 pytest 骨架，已落 scripts 表", created.len());
    if !weakened.is_empty() {
        summary.push_str(&format!(
            "；{} 个重出被断言守卫拦下（会削弱断言，传 allow_weaken=true 才放行）",
            weakened.len()
        ));
    }
    if cache_hits > 0 {
        summary.push_str(&format!("；{cache_hits} 个脚本来自已验证缓存"));
    }
    if !preserved.is_empty() {
        summary.push_str(&format!(
            "；保留 {} 个已补断言的脚本（要重出请传 overwrite=true）",
            preserved.len()
        ));
    }
    if !missing_points.is_empty() {
        // A skeleton that cannot be filled in is stuck here: the summary has to say
        // "missing a DUT contract", not "generated".
        summary.push_str(&format!(
            "；{} 个功能点还缺被测件契约（{} 条用例只能是骨架）",
            missing_points.len(),
            missing_notes.len()
        ));
    }
    if !no_number_notes.is_empty() {
        summary.push_str(&format!(
            "；另有 {} 条用例的条款里没有数值，断言无从生成",
            no_number_notes.len()
        ));
    }
    if let Some(report) = recipe_plan.as_ref() {
        if report.matched_scripts() != 0 {
            summary.push_str(&format!(
                "；{} 个脚本引用了 {} 条契约条目",
                report.matched_scripts(),
                report.matched_references()
            ));
        }
        if report.skipped_reason == Some("no_contract") {
            summary.push_str("；知识库里没有契约条目，全部脚本仍是骨架（先导入接口/需求文档）");
        } else if !report.uncovered.is_empty() {
            summary.push_str(&format!(
                "；{} 条用例没有对得上的契约条目",
                report.uncovered.len()
            ));
        }
    }
    if let Some(report) = citation_audit.as_ref() {
        if !report.ok() {
            summary.push_str(&format!(
                "；引用索引：{}/{} 个脚本没有契约引用",
                report.uncited.len(),
                report.scripts
            ));
        }
    }
    Ok(Json(run_envelope(summary, data, &run_id)))
}

#[cfg(test)]
mod review_annotation_tests;
