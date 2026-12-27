//! Bounded, reproducible property-style exploration — but only where the
//! contract already states a numeric threshold.
//!
//! Hypothesis-style random search without an anchor would invent values the
//! document never gave, which this platform refuses by design (`grounding=none`
//! cases are not generated). This module therefore explores *around a real
//! threshold*: for each limit T in `exception_matrix::thresholds`, it proposes
//! `T ± k*step` for k=1..3 plus the boundary T itself, with a small deterministic
//! jitter driven by `seed` so a run can be reproduced exactly.
//!
//! Proposals are marked `grounding=weak` and routed to review — they never
//! become standalone generated cases. A contract with no threshold yields an
//! empty proposal list and an explicit `no_threshold` gap: no material, no
//! exploration.

use serde_json::{json, Value};

use super::exception_matrix;

/// Deterministic jitter in [-0.05, +0.05] of one step, from a seed. No external
/// RNG: a fixed integer hash so the same seed always gives the same probe set.
fn jitter(seed: u64, index: usize) -> f64 {
    let mut h = seed
        .wrapping_mul(0x9E3779B97F4A7C15)
        .wrapping_add((index as u64).wrapping_mul(0xBF58476D1CE4E5B9));
    h ^= h >> 30;
    h = h.wrapping_mul(0x94D049BB133111EB);
    h ^= h >> 31;
    // Map to [-0.05, 0.05].
    ((h % 1001) as f64 / 1000.0 - 0.5) * 0.1
}

/// One reproducible exploration set from the contract's stated thresholds.
///
/// `name` is the function point (used only for labelling), `evidence` is the
/// grounded clause payload, `seed` makes the jitter reproducible, `budget`
/// caps the number of proposals.
pub fn probe(name: &str, evidence: &[Value], seed: u64, budget: usize) -> Value {
    let thresholds = exception_matrix::thresholds(evidence);
    if thresholds.is_empty() {
        return json!({
            "name": name,
            "seed": seed,
            "proposals": [],
            "gap": "no_threshold",
            "reason": "契约没有可探索的数值阈值（期望码不算阈值），不做探索",
        });
    }

    let mut proposals: Vec<Value> = Vec::new();
    let mut index = 0usize;
    for (value, unit) in thresholds {
        let step = exception_matrix::step_for(value);
        let mut points: Vec<(f64, &'static str)> = vec![(value, "boundary")];
        for k in 1..=3 {
            points.push((value + k as f64 * step, "above"));
            points.push((value - k as f64 * step, "below"));
        }
        for (base, side) in points {
            if proposals.len() >= budget {
                break;
            }
            let point = if side == "boundary" {
                base
            } else {
                base + jitter(seed, index) * step
            };
            index += 1;
            proposals.push(json!({
                "value": exception_matrix::py_number(point),
                "unit": unit,
                "side": side,
                "anchor": exception_matrix::py_number(value),
                "source": "threshold",
                "grounding": "weak",
                "review_only": true,
                "note": format!("围绕《条款》阈值 {} 的有界探索点，需人工确认后再入用例", exception_matrix::py_number(value)),
            }));
        }
        if proposals.len() >= budget {
            break;
        }
    }
    json!({
        "name": name,
        "seed": seed,
        "proposals": proposals,
        "gap": "",
        "reason": "",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // Synthetic, neutral fixture: no customer corpus name appears here.
    fn evidence_with_threshold() -> Vec<Value> {
        vec![json!({
            "doc": "合成需求.md",
            "quote": "signal_a 应在 0～250 之内",
            "numbers": [
                {"value": 250.0, "unit": "", "text": "0～250", "kind": "range", "literal": true},
                {"value": 16.0, "unit": "", "text": "0x10", "kind": "code", "literal": true},
            ],
        })]
    }

    fn evidence_code_only() -> Vec<Value> {
        vec![json!({
            "doc": "合成需求.md",
            "quote": "状态码不得为 0x10",
            "numbers": [
                {"value": 16.0, "unit": "", "text": "0x10", "kind": "code", "literal": true},
            ],
        })]
    }

    #[test]
    fn no_threshold_means_no_exploration() {
        let out = probe("SomeCall", &evidence_code_only(), 42, 20);
        assert_eq!(out["gap"], "no_threshold");
        assert!(out["proposals"].as_array().unwrap().is_empty());
    }

    #[test]
    fn proposals_are_bounded_and_review_only() {
        let out = probe("SomeCall", &evidence_with_threshold(), 42, 20);
        let proposals = out["proposals"].as_array().unwrap();
        assert!(!proposals.is_empty());
        for p in proposals {
            assert_eq!(p["source"], "threshold");
            assert_eq!(p["grounding"], "weak");
            assert_eq!(p["review_only"], true);
            assert_eq!(p["anchor"], "250");
        }
        // The boundary point itself has no jitter and is exactly the threshold.
        assert!(proposals
            .iter()
            .any(|p| p["side"] == "boundary" && p["value"] == "250"));
    }

    #[test]
    fn seed_is_reproducible_and_changes_points() {
        let a = probe("SomeCall", &evidence_with_threshold(), 7, 20);
        let b = probe("SomeCall", &evidence_with_threshold(), 7, 20);
        let c = probe("SomeCall", &evidence_with_threshold(), 8, 20);
        assert_eq!(a, b, "same seed must reproduce exactly");
        assert_ne!(a, c, "a different seed must move the jittered points");
    }

    #[test]
    fn budget_caps_proposals() {
        let out = probe("SomeCall", &evidence_with_threshold(), 42, 3);
        assert_eq!(out["proposals"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn no_invention_without_evidence() {
        let out = probe("SomeCall", &[], 42, 20);
        assert_eq!(out["gap"], "no_threshold");
    }
}
