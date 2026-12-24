//! Embedded local inference: availability probe only.
//!
//! The fork (ADR 0417) runs a small instruct model in-process through
//! llama.cpp so the Super Agent router can answer high-frequency, low-stakes
//! judgements without a remote round-trip. Its implementation lives in
//! `agent-core`'s provider module, where the backend is written against that
//! crate's `Provider` trait, its `StreamEvent` vocabulary, `CancelToken`
//! turn-cancellation and its `AgentError` mapping. None of that machinery
//! exists in `host-core`, and reproducing it here would mean rebuilding a
//! second provider boundary. So this module deliberately carries **only** the
//! part of the feature that does not depend on it: the answer to "can this
//! machine run embedded local inference at all".
//!
//! That question is cheap and self-contained. `llama_sys::Runtime::load` resolves
//! the bundled `llama.dll` / `ggml.dll` from a directory and returns
//! [`llama_sys::RuntimeError::Missing`] when they are not there; it never touches
//! model weights. An install without the runtime bundle — which is the normal
//! development machine, where `crates/llama-sys/build.rs` already warns that no
//! import library was found — therefore reports `runtimeMissing` instead of
//! failing.
//!
//! ## Why upstream keeps local inference off by default
//!
//! Upstream reaches local models through an OpenAI-compatible base URL
//! (`packages/shared/src/types/providers.ts`, `type: "native" |
//! "openai_compatible" | "custom"`). Nothing here changes that: this module
//! reports an *option*, it does not enable anything, and no request shape or
//! default moves because it exists.

use std::path::PathBuf;

use serde::Serialize;

/// Model the local backend would run.
///
/// Qwen3-1.7B is the smallest quantisation of this family that reliably returns
/// a well-formed JSON object for a router prompt; smaller models were tried and
/// produced prose. Kept verbatim from the fork so both halves of the feature
/// name the same weights.
pub const DEFAULT_LOCAL_MODEL: &str = "qwen3-1.7b";

/// Bundle-relative directory of the llama.cpp runtime DLLs.
///
/// Same relative path the fork resolves against `resourcesRoot`.
const DEFAULT_RUNTIME_RELPATH: &str = "llama";

/// Bundle-relative path of the GGUF weights.
const DEFAULT_GGUF_RELPATH: &str = "models/Qwen3-1.7B-Q4_K_M.gguf";

/// Whether this install can run embedded local inference.
///
/// A value, not an error: absent runtime is the expected state for a normal
/// install, so the probe always succeeds and the caller decides what to do with
/// the answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalInferenceProbe {
    /// `"ready"` when the runtime library resolved, `"runtimeMissing"` when it
    /// did not. The only two states this probe can report.
    pub status: &'static str,
    /// Identifier of the model a ready runtime would run.
    pub default_model: &'static str,
    /// Directory the runtime would be loaded from.
    pub runtime_dir: PathBuf,
    /// Why the runtime is unavailable. `None` when `status` is `"ready"`.
    pub detail: Option<String>,
}

/// Probe the bundled runtime under `resources_root`.
///
/// Pass `None` to use the default bundle-relative runtime path. Never errors:
/// a missing runtime is the answer, not a failure.
pub fn probe(resources_root: Option<&std::path::Path>) -> LocalInferenceProbe {
    let runtime_dir = match resources_root {
        Some(root) => root.join(DEFAULT_RUNTIME_RELPATH),
        None => PathBuf::from(DEFAULT_RUNTIME_RELPATH),
    };

    // threads is unused unless the runtime actually loads; a probe that gets
    // this far only asks whether the DLLs and entry points resolve.
    match llama_sys::Runtime::load(&runtime_dir, 4) {
        Ok(_) => LocalInferenceProbe {
            status: "ready",
            default_model: DEFAULT_LOCAL_MODEL,
            runtime_dir,
            detail: None,
        },
        Err(error) => LocalInferenceProbe {
            // `RuntimeError::Missing` covers "no DLL" and "wrong platform"; both
            // mean the same thing to a caller deciding whether to offer the
            // feature. Any other variant (symbol mismatch, layout, model load)
            // can only surface after a successful load path, but is folded in
            // here so a future variant cannot escape as a panic.
            status: "runtimeMissing",
            default_model: DEFAULT_LOCAL_MODEL,
            runtime_dir,
            detail: Some(error.to_string()),
        },
    }
}

/// GGUF path a ready runtime would load, relative to `resourcesRoot`.
pub fn default_gguf_relpath() -> &'static str {
    DEFAULT_GGUF_RELPATH
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_reports_runtime_missing_when_the_bundle_is_absent() {
        // A directory that certainly holds no llama.dll/ggml.dll. This is the
        // branch a normal development machine takes: `build.rs` warns that no
        // import library was found, so nothing was linked and nothing to load.
        let missing = tempfile::tempdir().expect("tempdir");
        let probe = probe(Some(missing.path()));

        assert_eq!(probe.status, "runtimeMissing");
        assert_eq!(probe.default_model, DEFAULT_LOCAL_MODEL);
        assert_eq!(probe.runtime_dir, missing.path().join("llama"));
        // The reason has to survive into the payload: "unavailable" without a
        // "why" is not actionable from the renderer.
        assert!(probe.detail.is_some());
        assert!(probe
            .detail
            .unwrap()
            .to_lowercase()
            .contains("local inference"));
    }

    #[test]
    fn probe_does_not_error_on_a_nonexistent_root() {
        // Callers pass a configured resources root that may not exist yet on a
        // fresh profile; the probe must still answer rather than fail.
        let probe = probe(Some(std::path::Path::new("Z:/definitely/not/a/bundle")));
        assert_eq!(probe.status, "runtimeMissing");
        assert!(probe.detail.is_some());
    }

    #[test]
    fn probe_falls_back_to_the_default_relative_path() {
        let probe = probe(None);
        assert_eq!(probe.runtime_dir, PathBuf::from("llama"));
        assert_eq!(probe.status, "runtimeMissing");
    }

    #[test]
    fn default_model_and_gguf_path_are_stable() {
        // Renaming either silently changes which weights an install loads.
        assert_eq!(DEFAULT_LOCAL_MODEL, "qwen3-1.7b");
        assert_eq!(default_gguf_relpath(), "models/Qwen3-1.7B-Q4_K_M.gguf");
    }
}
