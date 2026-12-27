//! The run-status view: what the pipeline overview shows for one run.
//!
//! Pure functions over values the caller already read, moved here from the
//! engine's `workflow/routes_runs.rs` so host-core answers the same view with
//! one implementation (ADR 0413 step B): the step/pending projection, the
//! executed-stats split, the failure excerpt, and the summary line — Chinese,
//! because the panel prints it. The engine's route and the host RPC both call
//! [`view`]; only the queries that feed it differ (each reads its own
//! connection).

use serde_json::{json, Map, Value};

/// How many failures the view carries, and how much of each failure's text.
const FAILURES_SHOWN: usize = 5;
const FAILURE_CHARS: usize = 200;

/// Failure rows from an execution payload: everything whose status is not
/// `pass`. Used by the run status, the report and the receipt alike, so it has
/// one definition.
pub fn failed_results(payload: &Value) -> Vec<Value> {
    payload
        .get("results")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter(|item| item.get("status").and_then(Value::as_str) != Some("pass"))
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

/// Add the "real assertions / skeletons" split to the execution stats.
///
/// The convention is `total = pass + fail + skip` with `pass` counting only cases
/// that actually passed — a skeleton that never asserted is a skip here, in the
/// `executions` row and in the report. The panel still needs to say "N of them
/// actually ran an assertion", which is what this adds.
pub fn assertion_counts(stats: &Value) -> Value {
    if stats.as_object().map(|map| map.is_empty()).unwrap_or(true) {
        return stats.clone();
    }
    let total = stats.get("total").and_then(Value::as_i64).unwrap_or(0);
    let skipped = stats.get("skip").and_then(Value::as_i64).unwrap_or(0);
    let mut enriched = match stats {
        Value::Object(map) => map.clone(),
        _ => Map::new(),
    };
    enriched.insert(
        "asserted_cases".to_string(),
        json!((total - skipped).max(0)),
    );
    enriched.insert("skeleton_cases".to_string(), json!(skipped));
    Value::Object(enriched)
}

fn stage_text(value: &Value) -> String {
    match value {
        Value::Null => "None".to_string(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    }
}

fn clip_chars(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// `{ ok, summary, data, refs }` for `GET /workflow/runs/{id}/status` and the
/// host's `autotest.runs.status`.
///
/// `run` is the assembled run (its `steps` and `pending` arrays are what the
/// view projects), `executed` the last `autotest_run_result` payload, and
/// `bug_count` the number of bugs linked to this run.
pub fn view(run_id: &str, run: &Value, executed: &Value, bug_count: i64) -> Value {
    let steps: Vec<Value> = run
        .get("steps")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|step| {
                    json!({
                        "seq": step.get("seq").cloned().unwrap_or(Value::Null),
                        "tool": step.get("tool").cloned().unwrap_or(Value::Null),
                        "stage": step.get("stage").cloned().unwrap_or(Value::Null),
                        "status": step.get("status").cloned().unwrap_or(Value::Null),
                        "summary": step.get("summary").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let pending: Vec<Value> = run
        .get("pending")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .map(|item| {
                    json!({
                        "decision_id": item.get("id").cloned().unwrap_or(Value::Null),
                        "prompt": item.get("prompt").cloned().unwrap_or(Value::Null),
                        "options": item.get("options").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let stats = executed.get("stats").cloned().unwrap_or_else(|| json!({}));
    let failures: Vec<Value> = failed_results(executed)
        .iter()
        .take(FAILURES_SHOWN)
        .map(|item| {
            json!({
                "script_name": item.get("script_name").cloned().unwrap_or(Value::Null),
                "status": item.get("status").cloned().unwrap_or(Value::Null),
                "failure": clip_chars(
                    item.get("failure").and_then(Value::as_str).unwrap_or(""),
                    FAILURE_CHARS,
                ),
            })
        })
        .collect();

    let stage = run.get("stage").cloned().unwrap_or(Value::Null);
    let status = run.get("status").cloned().unwrap_or(Value::Null);
    let data = json!({
        "run_id": run_id,
        "stage": stage,
        "status": status,
        "steps": steps,
        "pending": pending,
        "execution": assertion_counts(&stats),
        "failures": failures,
        "bugs": bug_count,
    });

    let mut summary = format!(
        "阶段 {} / 状态 {} / 步骤 {} 条",
        stage_text(&stage),
        stage_text(&status),
        steps.len()
    );
    if stats
        .as_object()
        .map(|map| !map.is_empty())
        .unwrap_or(false)
    {
        summary.push_str(&format!(
            " / 通过 {}/{}",
            stats
                .get("pass")
                .map(render)
                .unwrap_or_else(|| "None".to_string()),
            stats
                .get("total")
                .map(render)
                .unwrap_or_else(|| "None".to_string())
        ));
    }

    json!({
        "ok": true,
        "summary": summary,
        "data": data,
        "refs": [{ "kind": "run", "id": run_id }],
    })
}

fn render(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "None".to_string(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_summary_names_the_stage_status_and_step_count() {
        let run = json!({
            "stage": "executed",
            "status": "running",
            "steps": [
                { "seq": 1, "tool": "autotest_run", "stage": "executed", "status": "ok", "summary": "开始" },
                { "seq": 2, "tool": "autotest_run_result", "stage": "executed", "status": "ok", "summary": "4/4" }
            ],
            "pending": [{ "id": "d1", "prompt": "继续?", "options": ["yes", "no"] }]
        });
        let executed = json!({
            "stats": { "total": 4, "pass": 3, "fail": 1, "skip": 0, "scripts": 2 },
            "results": [
                { "script_name": "a.py", "status": "pass" },
                { "script_name": "b.py", "status": "fail", "failure": "boom" }
            ]
        });
        let view = view("wf-1", &run, &executed, 2);
        assert_eq!(view["ok"], true);
        assert_eq!(
            view["summary"],
            "阶段 executed / 状态 running / 步骤 2 条 / 通过 3/4"
        );
        assert_eq!(view["refs"][0], json!({ "kind": "run", "id": "wf-1" }));
        assert_eq!(view["data"]["steps"].as_array().unwrap().len(), 2);
        assert_eq!(view["data"]["pending"][0]["decision_id"], "d1");
        assert_eq!(view["data"]["pending"][0]["options"], json!(["yes", "no"]));
        assert_eq!(view["data"]["bugs"], 2);
        // Only non-passing results are failures, and the asserted/skeleton
        // split comes from the stats.
        let failures = view["data"]["failures"].as_array().unwrap();
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0]["script_name"], "b.py");
        assert_eq!(failures[0]["failure"], "boom");
        assert_eq!(view["data"]["execution"]["asserted_cases"], 4);
        assert_eq!(view["data"]["execution"]["skeleton_cases"], 0);
    }

    #[test]
    fn an_unexecuted_run_has_no_stats_and_no_counts() {
        let run = json!({ "stage": "created", "status": "running" });
        let view = view("wf-2", &run, &json!({}), 0);
        assert_eq!(view["summary"], "阶段 created / 状态 running / 步骤 0 条");
        assert_eq!(view["data"]["execution"], json!({}));
        assert!(view["data"]["failures"].as_array().unwrap().is_empty());
        assert_eq!(view["data"]["bugs"], 0);
    }

    #[test]
    fn long_failures_are_clipped_and_only_the_first_five_are_shown() {
        let results: Vec<Value> = (0..7)
            .map(|index| {
                json!({
                    "script_name": format!("s{index}.py"),
                    "status": "fail",
                    "failure": "x".repeat(500)
                })
            })
            .collect();
        let executed =
            json!({ "stats": { "total": 7, "pass": 0, "fail": 7, "skip": 0 }, "results": results });
        let view = view(
            "wf-3",
            &json!({ "stage": "executed", "status": "done" }),
            &executed,
            0,
        );
        let failures = view["data"]["failures"].as_array().unwrap();
        assert_eq!(failures.len(), 5);
        assert_eq!(
            failures[0]["failure"].as_str().unwrap().chars().count(),
            200
        );
        // `asserted_cases` never goes negative when a skip count exceeds total.
        assert_eq!(failed_results(&executed).len(), 7);
        let odd = assertion_counts(&json!({ "total": 1, "skip": 3 }));
        assert_eq!(odd["asserted_cases"], 0);
        assert_eq!(odd["skeleton_cases"], 3);
    }
}
