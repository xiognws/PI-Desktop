//! Decision data for "one-shot deterministic vs multi-turn model" routing.
//!
//! The platform's log triage (`analysis::analyze_log`) is already deterministic
//! and model-free; the model, when used, is the plugin's `pi.agent.complete`
//! and is charged through the `agent_calls` ledger. This module does not add a
//! second orchestration path. It only folds those two existing facts into a
//! comparable, machine-readable line so the "when to spend model tokens"
//! decision has a number instead of a guess.
//!
//! All fixtures are synthetic and neutral — no customer corpus is embedded.

use serde_json::{json, Value};

/// Fold a deterministic triage result and a model-call ledger summary into one
/// comparison. `model_totals` is the shape `agent_calls::list(...).totals`
/// returns, so the caller passes real data when it has it.
pub fn compare(triage: &Value, model_totals: &Value) -> Value {
    let deterministic_tokens = 0i64; // analyze_log is pure: no completion, no charge.
    let model_tokens_in = model_totals
        .get("tokens_in")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let model_tokens_out = model_totals
        .get("tokens_out")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let model_calls = model_totals
        .get("calls")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let model_tokens = model_tokens_in + model_tokens_out;
    // "Saved" = the share of the model path's tokens avoided by using the
    // deterministic path for the same triage task. Deterministic costs 0, so
    // when a model ledger exists this is 100 % — not 0 % (which would be the
    // deterministic path's *share* of model spend, a misleading metric).
    let saved_pct = if model_tokens > 0 {
        format!(
            "{:.1}",
            100.0 * (model_tokens - deterministic_tokens) as f64 / model_tokens as f64
        )
    } else {
        "n/a".to_string()
    };
    json!({
        "deterministic_tokens": deterministic_tokens,
        "deterministic_calls": 0,
        "model_tokens": model_tokens,
        "model_calls": model_calls,
        "saved_pct_of_model_tokens": saved_pct,
        "triage_error_type": triage["error"]["type"].as_str().unwrap_or(""),
        "triage_summary": triage["summary"].as_str().unwrap_or(""),
        "decision": if model_tokens > deterministic_tokens {
            "deterministic-first"
        } else {
            "no-model-path-recorded"
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::analysis;

    // Synthetic log: a ValueError with a stack frame and an assertion, neutral
    // module name. No customer data.
    fn synthetic_log() -> &'static str {
        "2026-01-01 00:00:00 INFO run\n  File \"probe.py\", line 12, in check\nE   assert 5000 <= 4200\nValueError: synthetic limit mismatch\n"
    }

    #[test]
    fn deterministic_triage_costs_zero_model_tokens() {
        let triage = analysis::analyze_log(synthetic_log(), "synth-trace", "合成模块");
        assert_eq!(triage["error"]["type"], "ValueError");
        // Ledger summary as a model path would report it (synthetic numbers).
        let model_totals = json!({ "calls": 3, "tokens_in": 1200, "tokens_out": 480 });
        let result = compare(&triage, &model_totals);
        assert_eq!(result["deterministic_tokens"], 0);
        assert_eq!(result["deterministic_calls"], 0);
        assert_eq!(result["model_tokens"], 1680);
        assert_eq!(result["model_calls"], 3);
        assert_eq!(result["decision"], "deterministic-first");
        assert_eq!(result["saved_pct_of_model_tokens"], "100.0");
        eprintln!(
            "[MODE-EVAL] deterministic_tokens={} model_tokens={} model_calls={} saved_pct={}",
            result["deterministic_tokens"],
            result["model_tokens"],
            result["model_calls"],
            result["saved_pct_of_model_tokens"]
        );
    }

    #[test]
    fn no_model_ledger_is_reported_not_assumed() {
        let triage = analysis::analyze_log(synthetic_log(), "", "合成模块");
        let result = compare(
            &triage,
            &json!({ "calls": 0, "tokens_in": 0, "tokens_out": 0 }),
        );
        assert_eq!(result["decision"], "no-model-path-recorded");
        assert_eq!(result["saved_pct_of_model_tokens"], "n/a");
    }
}
