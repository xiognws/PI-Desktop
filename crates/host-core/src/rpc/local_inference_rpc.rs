//! `localInference.probe` — availability of the embedded llama.cpp runtime.
//!
//! Availability only. There is no completion path here: this answers whether the
//! runtime library resolves so the renderer can decide whether to offer the
//! feature, and nothing more. Local models still reach the product through the
//! OpenAI-compatible base URL configured in `packages/shared`; a `ready` answer
//! does not switch that default.

use serde_json::{json, Value};

use crate::local_inference;

pub(super) fn handle() -> Result<Value, super::JsonRpcError> {
    // The runtime directory is fixed by the bundle layout, so there is nothing
    // to validate in `params`; a caller that sends any still gets the answer.
    let probe = local_inference::probe(None);

    Ok(json!({
        "status": probe.status,
        "defaultModel": probe.default_model,
        "runtimeDir": probe.runtime_dir.to_string_lossy(),
        "ggufRelPath": local_inference::default_gguf_relpath(),
        "detail": probe.detail,
    }))
}

#[cfg(test)]
#[path = "local_inference_rpc_tests.rs"]
mod tests;
