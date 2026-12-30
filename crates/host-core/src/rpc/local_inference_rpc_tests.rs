//! `localInference.probe` through the module handler.
//!
//! The interesting branch is the one that runs on a normal development machine:
//! no runtime bundle, no import library, so the probe must answer
//! `runtimeMissing` with a reason rather than erroring the request.

use serde_json::Value;

use super::handle;

#[test]
fn probe_reports_runtime_missing_with_a_reason() {
    let value: Value = handle().expect("an absent runtime is an answer, not an error");

    assert_eq!(value["status"], "runtimeMissing");
    assert_eq!(value["defaultModel"], "qwen3-1.7b");
    assert_eq!(value["ggufRelPath"], "models/Qwen3-1.7B-Q4_K_M.gguf");
    // A null detail would leave the renderer with an unusable "unavailable".
    assert!(
        value["detail"].as_str().is_some(),
        "expected a human-readable reason, got {}",
        value["detail"]
    );
}
