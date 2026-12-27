//! Locate a llama.cpp runtime for the linker.
//!
//! The engine ships as a prebuilt DLL bundle (ADR 0417), not as source we
//! compile, so there is nothing for CMake to build here. What the linker needs
//! is the import library, and the upstream archive does not contain one — it
//! ships `llama.dll` and friends only. Those `.lib` files are generated from the
//! DLL export tables by `scripts/fetch-llama-runtime.ps1` and cached outside the
//! tree.
//!
//! Resolution order, first hit wins:
//!
//! 1. `LLAMA_SYS_LINK_DIR` — explicit override, used by CI and by a developer
//!    who keeps the runtime somewhere unusual.
//! 2. `<workspace>/target/llama-runtime` — where the fetch script puts it.
//!
//! When neither exists we emit nothing. That is deliberate: the runtime is
//! resolved at *run* time through `LoadLibrary`, so a build on a machine with no
//! runtime still succeeds; the local model simply degrades to the rule path.
//! Failing the build here would make every developer build depend on a 25 MB
//! download that most changes never exercise.

use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-env-changed=LLAMA_SYS_LINK_DIR");

    let candidates = link_dir_candidates();
    for dir in &candidates {
        if dir.join("llama.lib").is_file() {
            println!("cargo:rustc-link-search=native={}", dir.display());
            // Import libraries only; the DLLs themselves are resolved at run
            // time by `runtime.rs`, which also reports a clean error when they
            // are absent instead of aborting process start-up.
            println!("cargo:rustc-link-lib=dylib=llama");
            println!("cargo:rustc-link-lib=dylib=ggml");
            println!("cargo:rustc-cfg=llama_runtime_linked");
            return;
        }
    }

    println!(
        "cargo:warning=no llama.cpp import library found; local inference will \
         report `RuntimeMissing` until scripts/fetch-llama-runtime.ps1 is run"
    );
}

fn link_dir_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(explicit) = std::env::var("LLAMA_SYS_LINK_DIR") {
        if !explicit.trim().is_empty() {
            out.push(PathBuf::from(explicit));
        }
    }
    // CARGO_MANIFEST_DIR is <workspace>/crates/llama-sys.
    if let Some(manifest) = std::env::var_os("CARGO_MANIFEST_DIR") {
        let manifest = PathBuf::from(manifest);
        if let Some(workspace) = manifest.parent().and_then(|p| p.parent()) {
            out.push(workspace.join("target").join("llama-runtime"));
            out.push(workspace.join("target").join("llama-runtime").join("bin"));
        }
    }
    out
}
