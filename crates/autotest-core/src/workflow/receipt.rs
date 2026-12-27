//! Verification receipt: one machine-readable verdict over the four columns.
//!
//! The execution layer already measures pass/fail/skip/unavailable and the
//! script layer already classifies asserted/skeleton/missing. Neither answer
//! "can I trust this as a pass?" on its own — that needs all three fields:
//!
//! 1. **coverage** — did it run, and against which snapshot;
//! 2. **result** — did it pass, with assertions separated from skips;
//! 3. **evidence** — where the proof lives (failure text / execution id).
//!
//! Downgrades are the whole point of a receipt, not decoration:
//!
//! * `zero_assertion_pass` → `UNVERIFIED` (all skeletons, nothing asserted);
//! * `stale_result` → `STALE` (result snapshot differs from the current one);
//! * `missing_failure_evidence` → `NEEDS_HUMAN_REVIEW` (fail/error with no
//!   failure text to show).
//!
//! Pure on purpose: no I/O, no clock, no executor. The caller supplies the
//! snapshots and the failure rows; this module only folds them into a verdict
//! so a green-looking summary can never be read as verified by accident.

use serde_json::Value;

/// The five verdicts. Three are downgrades of a superficially green or red
/// summary; a bare pass/fail would lose exactly the cases that matter.
pub const VERDICTS: [&str; 5] = ["PASS", "FAIL", "UNVERIFIED", "STALE", "NEEDS_HUMAN_REVIEW"];

fn int(value: Option<&Value>) -> i64 {
    match value {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
        Some(Value::String(s)) => s.parse::<i64>().unwrap_or(0),
        _ => 0,
    }
}

/// A stable id for a result batch: `run_id` plus a digest of the facts that
/// define it. Two runs never share one; a re-read of the same facts gets the
/// same id. Built from an explicit, ordered list of fields so serde's map
/// iteration order can never change the digest.
pub fn snapshot_of(run_id: &str, payload: &Value) -> String {
    let stats = payload.get("stats");
    let mut canon = format!("run:{run_id}");
    for key in [
        "total",
        "pass",
        "fail",
        "skip",
        "error",
        "cancelled",
        "unavailable",
        "duration_ms",
    ] {
        if let Some(value) = stats.and_then(|s| s.get(key)) {
            canon.push('|');
            canon.push_str(key);
            canon.push('=');
            canon.push_str(&value.to_string());
        }
    }
    if let Some(results) = payload.get("results").and_then(Value::as_array) {
        for row in results {
            canon.push('|');
            canon.push_str(
                &row.get("execution_id")
                    .map(crate::workflow::pyrepr::repr_value)
                    .unwrap_or_default(),
            );
            canon.push(':');
            canon.push_str(row.get("status").and_then(Value::as_str).unwrap_or(""));
        }
    }
    let digest = crate::workflow::hashes::sha256_hex(canon.as_bytes());
    format!("{}:{}", run_id, &digest[..12])
}

/// Inputs the verdict needs, all already computed by the execution layer.
pub struct ReceiptInput<'a> {
    pub run_id: &'a str,
    pub payload: &'a Value,
    /// Snapshot the result was produced against (`snapshot_of` output).
    pub result_snapshot: &'a str,
    /// Snapshot the reviewer believes is current. Empty ⇒ skip the STALE check.
    pub current_snapshot: &'a str,
    /// Failure rows (status != pass), same shape `execution::failed_results` uses.
    pub failures: &'a [Value],
}

/// Fold already-measured facts into a single receipt. Pure: identical input
/// always yields identical output.
pub fn build(input: ReceiptInput<'_>) -> Value {
    let stats = input.payload.get("stats");
    let total = int(stats.and_then(|s| s.get("total")));
    let passed = int(stats.and_then(|s| s.get("pass")));
    let skipped = int(stats.and_then(|s| s.get("skip")));
    let failed = int(stats.and_then(|s| s.get("fail")));
    let errored = int(stats.and_then(|s| s.get("error")));
    let cancelled = int(stats.and_then(|s| s.get("cancelled")));
    let unavailable = int(stats.and_then(|s| s.get("unavailable")));
    let asserted = (total - skipped).max(0);

    // Evidence: a failure/error row is only usable if it carries its own text.
    // An empty failure on a red row is exactly the "missing_failure_evidence"
    // case — a human has to look, because the machine has nothing to show.
    let mut with_text = 0usize;
    let mut without_text = 0usize;
    for row in input.failures {
        let has_text = ["failure", "stderr_tail", "stderr", "message"]
            .iter()
            .any(|k| {
                row.get(*k)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .len()
                    > 0
            });
        if has_text {
            with_text += 1;
        } else {
            without_text += 1;
        }
    }

    // Verdict, in priority order. STALE is checked first: evidence from a
    // different snapshot cannot support any conclusion, green or red.
    let verdict =
        if !input.current_snapshot.is_empty() && input.result_snapshot != input.current_snapshot {
            "STALE"
        } else if total == 0 {
            // Nothing ran. And "all unavailable" is the honest sub-case of this.
            "UNVERIFIED"
        } else if asserted == 0 {
            // Everything skipped: zero real assertions behind a green summary.
            "UNVERIFIED"
        } else if failed + errored > 0 {
            if without_text > 0 {
                "NEEDS_HUMAN_REVIEW"
            } else {
                "FAIL"
            }
        } else {
            "PASS"
        };

    let downgraded = verdict != "PASS" && verdict != "FAIL";
    serde_json::json!({
        "verdict": verdict,
        "downgraded": downgraded,
        "snapshot_id": input.result_snapshot,
        "coverage": {
            "run_id": input.run_id,
            "total": total,
            "asserted": asserted,
            "skeleton": skipped,
            "unavailable": unavailable,
        },
        "result": {
            "status": if failed + errored > 0 { "fail" } else { "pass" },
            "passed": passed,
            "failed": failed,
            "errored": errored,
            "skipped": skipped,
            "cancelled": cancelled,
        },
        "evidence": {
            "failures_with_text": with_text,
            "failures_without_text": without_text,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn payload(total: i64, pass: i64, skip: i64, fail: i64) -> Value {
        json!({ "stats": {
            "total": total, "pass": pass, "skip": skip, "fail": fail,
            "error": 0, "cancelled": 0, "unavailable": 0,
        }})
    }

    #[test]
    fn zero_assertion_pass_is_unverified_not_pass() {
        // The exact false-pass the external harness names: 4/4 "passed" while
        // every case is a skeleton. The four columns alone say pass.
        let p = payload(4, 4, 4, 0);
        let snap = snapshot_of("run_a", &p);
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: &snap,
            current_snapshot: "",
            failures: &[],
        });
        assert_eq!(r["verdict"], "UNVERIFIED");
        assert_eq!(r["downgraded"], true);
        assert_eq!(r["coverage"]["asserted"], 0);
        assert_eq!(r["result"]["status"], "pass");
    }

    #[test]
    fn stale_snapshot_wins_over_everything() {
        let p = payload(4, 4, 0, 0);
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: "snap:old",
            current_snapshot: "snap:new",
            failures: &[],
        });
        assert_eq!(r["verdict"], "STALE");
    }

    #[test]
    fn failure_without_evidence_needs_human_review() {
        let p = payload(4, 3, 0, 1);
        let failures = [json!({"status": "fail", "failure": ""})];
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: "snap:1",
            current_snapshot: "",
            failures: &failures,
        });
        assert_eq!(r["verdict"], "NEEDS_HUMAN_REVIEW");
        assert_eq!(r["evidence"]["failures_without_text"], 1);
    }

    #[test]
    fn failure_with_evidence_is_a_real_fail() {
        let p = payload(4, 3, 0, 1);
        let failures = [json!({"status": "fail", "failure": "assert 1 == 2"})];
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: "snap:1",
            current_snapshot: "",
            failures: &failures,
        });
        assert_eq!(r["verdict"], "FAIL");
        assert_eq!(r["downgraded"], false);
        assert_eq!(r["evidence"]["failures_with_text"], 1);
    }

    #[test]
    fn clean_asserted_pass_stays_pass() {
        let p = payload(4, 4, 0, 0);
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: "snap:1",
            current_snapshot: "",
            failures: &[],
        });
        assert_eq!(r["verdict"], "PASS");
        assert_eq!(r["coverage"]["asserted"], 4);
    }

    #[test]
    fn nothing_ran_is_unverified_not_pass() {
        let p = json!({ "stats": {
            "total": 0, "pass": 0, "skip": 0, "fail": 0, "unavailable": 2,
        }});
        let r = build(ReceiptInput {
            run_id: "run_a",
            payload: &p,
            result_snapshot: "snap:1",
            current_snapshot: "",
            failures: &[],
        });
        assert_eq!(r["verdict"], "UNVERIFIED");
        assert_eq!(r["coverage"]["unavailable"], 2);
    }

    #[test]
    fn snapshot_of_is_stable_and_run_scoped() {
        let p = payload(4, 3, 1, 0);
        let a = snapshot_of("run_a", &p);
        let a2 = snapshot_of("run_a", &p);
        let b = snapshot_of("run_b", &p);
        assert_eq!(a, a2, "same facts + run must give the same snapshot");
        assert_ne!(a, b, "different runs must not share a snapshot");
        let changed = payload(4, 2, 1, 1);
        assert_ne!(a, snapshot_of("run_a", &changed));
    }

    #[test]
    fn all_five_verdicts_are_reachable() {
        assert_eq!(VERDICTS.len(), 5);
        let cases = [
            ("PASS", payload(1, 1, 0, 0), &[][..], "snap", ""),
            (
                "FAIL",
                payload(1, 0, 0, 1),
                &[json!({"failure":"x"})][..],
                "snap",
                "",
            ),
            ("UNVERIFIED", payload(1, 1, 1, 0), &[][..], "snap", ""),
            ("STALE", payload(1, 1, 0, 0), &[][..], "old", "new"),
            (
                "NEEDS_HUMAN_REVIEW",
                payload(1, 0, 0, 1),
                &[json!({"status":"fail"})][..],
                "snap",
                "",
            ),
        ];
        for (expected, p, failures, result_snap, current) in cases {
            let got = build(ReceiptInput {
                run_id: "r",
                payload: &p,
                result_snapshot: result_snap,
                current_snapshot: current,
                failures,
            });
            assert_eq!(got["verdict"], expected, "expected {expected}");
        }
    }

    /// Fault-injection eval harness: known false-pass / false-fail modes fed to
    /// the receipt projection, with a machine-readable detection line. This is
    /// the same shape as the external harness's "N/N failure modes detected":
    /// a regression in the verdict rules makes the count drop.
    ///
    /// Scope is honest: this measures only the verdict layer's own downgrades.
    /// Contract hallucination (invented path/method) is already caught upstream
    /// by `script_validate` (unknown-callable / unknown-field), and assertion
    /// weakening by `heal::assess` — neither is re-tested here.
    #[test]
    fn fault_injection_eval() {
        struct Case {
            mode: &'static str,
            payload: Value,
            failures: Vec<Value>,
            current: &'static str,
            expect: &'static str,
        }
        let cases = vec![
            Case {
                mode: "zero_assertion_pass",
                payload: payload(6, 6, 6, 0), // all skeletons, "6/6 passed"
                failures: vec![],
                current: "",
                expect: "UNVERIFIED",
            },
            Case {
                mode: "stale_result",
                payload: payload(4, 4, 0, 0),
                failures: vec![],
                current: "snap:newer",
                expect: "STALE",
            },
            Case {
                mode: "missing_failure_evidence",
                payload: payload(4, 3, 0, 1),
                failures: vec![json!({"status":"fail", "failure":"", "stderr_tail":""})],
                current: "",
                expect: "NEEDS_HUMAN_REVIEW",
            },
            Case {
                mode: "evidence_present_real_fail",
                payload: payload(4, 3, 0, 1),
                failures: vec![json!({"status":"fail", "failure":"assert 7 == 8"})],
                current: "",
                expect: "FAIL",
            },
            Case {
                mode: "nothing_ran",
                payload: json!({"stats": {"total":0,"pass":0,"skip":0,"fail":0,"unavailable":3}}),
                failures: vec![],
                current: "",
                expect: "UNVERIFIED",
            },
            Case {
                mode: "clean_pass_not_downgraded",
                payload: payload(5, 5, 0, 0),
                failures: vec![],
                current: "",
                expect: "PASS",
            },
        ];
        let mut detected = 0usize;
        for case in &cases {
            let got = build(ReceiptInput {
                run_id: "eval",
                payload: &case.payload,
                result_snapshot: "snap:eval",
                current_snapshot: case.current,
                failures: &case.failures,
            });
            let verdict = got["verdict"].as_str().unwrap_or("");
            let ok = verdict == case.expect;
            if ok {
                detected += 1;
            }
            eprintln!(
                "[receipt-eval] {} -> {} (expected {}) {}",
                case.mode,
                verdict,
                case.expect,
                if ok { "OK" } else { "MISS" }
            );
            assert_eq!(verdict, case.expect, "mode {}", case.mode);
        }
        eprintln!(
            "[receipt-eval] DETECTION {}/{} failure modes",
            detected,
            cases.len()
        );
        assert_eq!(detected, cases.len());
    }
}
