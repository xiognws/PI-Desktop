//! End-to-end checks against a real llama.cpp runtime and a real GGUF.
//!
//! These are `#[ignore]`d by default: they need `target/llama-runtime/` (see
//! `scripts/fetch-llama-runtime.ps1`) and a model file, neither of which is in
//! the repository. Run them deliberately:
//!
//! ```text
//! cargo test -p llama-sys -- --ignored --nocapture
//! ```
//!
//! Everything here asserts on observable output of the real engine, so a green
//! run means the bindings, the struct layouts, the backend load, and the
//! sampler chain all actually work — not that a mock agreed with itself.

use std::path::{Path, PathBuf};

use llama_sys::Runtime;

fn runtime_dir() -> PathBuf {
    // CARGO_MANIFEST_DIR is <workspace>/crates/llama-sys.
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    manifest
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .join("target")
        .join("llama-runtime")
        .join("bin")
}

fn model_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LLAMA_TEST_MODEL") {
        let p = PathBuf::from(explicit);
        return p.is_file().then_some(p);
    }
    // Default location used by the fetch script's sibling for weights.
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)?
        .join("target")
        .join("llama-runtime")
        .join("Qwen3-1.7B-Q4_K_M.gguf");
    p.is_file().then_some(p)
}

#[test]
fn load_reports_missing_runtime_without_panicking() {
    // A directory that certainly has no DLLs in it. The contract that matters
    // for the product: this returns an error the sidecar can fall back from,
    // and does not abort the process.
    let err = Runtime::load(Path::new("definitely/not/a/runtime"), 4)
        .expect_err("a missing runtime must not load");
    let text = err.to_string();
    assert!(
        text.contains("not found"),
        "error should explain the runtime is absent, got: {text}"
    );
}

#[test]
#[ignore = "needs target/llama-runtime (scripts/fetch-llama-runtime.ps1)"]
fn runtime_loads_and_params_layout_is_correct() {
    let dir = runtime_dir();
    let rt = Runtime::load(&dir, 8).expect("runtime should load from target/llama-runtime/bin");
    // A wrong #[repr(C)] mirror surfaces here as n_gpu_layers != -1; Runtime::load
    // already rejects that, so reaching this point is the assertion.
    assert_eq!(rt.threads(), 8);
}

#[test]
#[ignore = "needs target/llama-runtime and a GGUF"]
fn loads_model_and_reports_vocab() {
    let Some(model) = model_path() else {
        eprintln!("skipping: no GGUF found (set LLAMA_TEST_MODEL)");
        return;
    };
    let rt = Runtime::load(&runtime_dir(), 8).expect("runtime");
    let m = rt.load_model(&model).expect("model should load");
    // Qwen3-1.7B's vocabulary. A wrong params layout would not get this far,
    // and a truncated download would report a different count.
    assert_eq!(m.n_vocab(), 151936, "unexpected vocabulary size");
}

#[test]
#[ignore = "needs target/llama-runtime and a GGUF"]
fn generates_json_for_a_router_shaped_task() {
    let Some(model) = model_path() else {
        eprintln!("skipping: no GGUF found (set LLAMA_TEST_MODEL)");
        return;
    };
    let rt = Runtime::load(&runtime_dir(), 8).expect("runtime");
    let m = rt.load_model(&model).expect("model");

    // Qwen3 keeps thinking on unless told otherwise, and its thinking trace is
    // ~13x the tokens of the answer (measured: 21.5s vs 1.6s). The router runs
    // on a latency budget, so the directive is part of the contract here.
    let prompt = m
        .apply_chat_template(&[
            ("system", "/no_think"),
            (
                "user",
                "Classify this request. Answer with ONLY a JSON object, no prose:\n\
                 {\"route\":\"local\"}\n\nRequest: hello there",
            ),
        ])
        .expect("model should carry a chat template");

    let tokens = m.tokenize(&prompt, false, true);
    assert!(!tokens.is_empty(), "tokenize returned nothing");

    let mut ctx = m.new_context(1024).expect("context");
    ctx.decode(&tokens).expect("prompt decode");
    let sampler = ctx.greedy_sampler();

    let mut out = String::new();
    let mut produced = 0;
    for _ in 0..64 {
        let token = ctx.sample(&sampler);
        if m.is_eog(token) {
            break;
        }
        out.push_str(&m.token_to_piece(token));
        ctx.decode(&[token]).expect("step decode");
        produced += 1;
    }

    eprintln!("generated {produced} tokens: {out}");
    assert!(produced > 0, "engine produced no tokens");
    assert!(
        out.contains('{') && out.contains('}'),
        "expected a JSON object in the output, got: {out}"
    );
    assert!(
        out.contains("route"),
        "expected the routed field in the output, got: {out}"
    );
}
