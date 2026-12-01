//! Raw bindings for a bundled llama.cpp runtime (ADR 0417).
//!
//! This crate deliberately binds **only** the calls the local-inference backend
//! makes 鈥?roughly two dozen of the 240-odd C exports 鈥?rather than the whole
//! API. A hand-maintained full surface would be a liability: llama.cpp moves
//! fast, and an unused binding that drifts out of sync with the header is a
//! crash waiting for a future caller. `runtime.rs` carries the safe wrapper.
//!
//! ## Why the symbols are resolved by hand
//!
//! Two properties matter more here than call-site convenience:
//!
//! 1. **A missing runtime must not break process start-up.** The local model is
//!    an optimisation in front of a rule-based router that always works. If the
//!    installer was built without the runtime, or a user deleted it, the sidecar
//!    has to start and fall back 鈥?not fail to load. Link-time binding against
//!    `llama.dll` would turn that into a hard dependency on a binary blob.
//! 2. **The bundle is versioned independently of this crate.** Resolving at run
//!    time lets us report a clear "runtime is b12345, expected b12887" instead
//!    of an opaque loader failure at start-up.
//!
//! ## Struct layout is a correctness requirement
//!
//! `llama_model_default_params()` and friends return their params struct **by
//! value**. A `#[repr(C)]` mirror that is missing a field does not fail to
//! compile 鈥?it corrupts the stack and the process dies with 0xC0000005. The
//! mirrors below are copied field-for-field from `include/llama.h` at the
//! pinned build, and [`crate::runtime`] asserts the layout at run time (a
//! correctly decoded `llama_model_default_params()` reports
//! `n_gpu_layers == -1`).

#![cfg_attr(not(windows), allow(dead_code))]

pub mod runtime;

use std::ffi::c_void;

/// Opaque handle types. These are never constructed by us and never inspected;
/// they exist so the signature calls read as something other than `*mut c_void`.
pub type LlamaModel = c_void;
pub type LlamaContext = c_void;
pub type LlamaVocab = c_void;
pub type LlamaSampler = c_void;
pub type LlamaMemory = c_void;

pub type LlamaToken = i32;

/// A token id that is not a real token (`LLAMA_TOKEN_NULL`).
pub const LLAMA_TOKEN_NULL: LlamaToken = -1;

// ---------------------------------------------------------------------------
// Struct mirrors 鈥?field-for-field with include/llama.h at the pinned build.
// ---------------------------------------------------------------------------

/// `struct llama_model_params`.
///
/// Copied field-for-field from `include/llama.h`. Two traps, both silent:
/// the progress-callback pair belongs to `llama_context_params`, not here, and
/// the trailing `sampler` pointer is easy to miss because it sits after the
/// bools. Getting either wrong shifts the struct and the backend reads garbage.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct LlamaModelParams {
    pub devices: *mut *mut c_void,
    pub tensor_buft_overrides: *const c_void,
    // -1 means "all layers on the GPU"; 0 means CPU only.
    pub n_gpu_layers: i32,
    pub split_mode: i32,
    pub load_mode: i32,
    pub lazy_mode: i32,
    pub main_gpu: i32,
    pub tensor_split: *const f32,
    pub progress_callback: *const c_void,
    pub progress_callback_user_data: *mut c_void,
    pub kv_overrides: *const c_void,
    pub vocab_only: bool,
    pub check_tensors: bool,
    pub use_extra_bufts: bool,
    pub no_host: bool,
    pub no_alloc: bool,
    pub load_mtp: bool,
}

/// `struct llama_context_params`.
///
/// Field order and count are load-bearing: this struct is returned by value and
/// passed by value. A missing `n_rs_seq` or one of the YaRN floats shifts every
/// later field and the backend reads a thread count out of a callback pointer.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct LlamaContextParams {
    pub n_ctx: u32,
    pub n_batch: u32,
    pub n_ubatch: u32,
    pub n_seq_max: u32,
    pub n_rs_seq: u32,
    pub n_outputs_max: u32,
    pub n_outputs_max_per_seq: u32,
    pub n_threads: i32,
    pub n_threads_batch: i32,
    pub ctx_type: i32,
    pub rope_scaling_type: i32,
    pub pooling_type: i32,
    pub attention_type: i32,
    pub flash_attn_type: i32,
    pub rope_freq_base: f32,
    pub rope_freq_scale: f32,
    pub yarn_ext_factor: f32,
    pub yarn_attn_factor: f32,
    pub yarn_beta_fast: f32,
    pub yarn_beta_slow: f32,
    pub yarn_orig_ctx: u32,
    pub cb_eval: *const c_void,
    pub cb_eval_user_data: *mut c_void,
    pub type_k: i32,
    pub type_v: i32,
    pub moe_cache_size: usize,
    pub moe_cache_cpu_share: f32,
    pub abort_callback: *const c_void,
    pub abort_callback_data: *mut c_void,
    pub embeddings: bool,
    pub offload_kqv: bool,
    pub no_perf: bool,
    pub op_offload: bool,
    pub swa_full: bool,
    pub kv_unified: bool,
    // Experimental backend-sampler wiring plus a parent/child context link.
    // Both are present in the pinned build (b12887), so they are part of the
    // struct size: omitting them makes llama_init_from_model read past our
    // stack frame and abort inside llama-hparams.cpp.
    pub samplers: *const c_void,
    pub n_samplers: usize,
    pub ctx_other: *mut LlamaContext,
}

/// `struct llama_batch`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct LlamaBatch {
    pub n_tokens: i32,
    pub token: *mut LlamaToken,
    pub embd: *mut f32,
    pub pos: *mut i32,
    pub n_seq_id: *mut i32,
    pub seq_id: *mut *mut i32,
    pub logits: *mut i8,
}

/// `struct llama_sampler_chain_params`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct LlamaSamplerChainParams {
    pub no_perf: bool,
}

/// `struct llama_chat_message`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct LlamaChatMessage {
    pub role: *const std::ffi::c_char,
    pub content: *const std::ffi::c_char,
}

// ---------------------------------------------------------------------------
// Function signatures. Each is a plain `extern "C"` fn pointer; `runtime.rs`
// only ever calls these after a successful `GetProcAddress`.
// ---------------------------------------------------------------------------

macro_rules! llm_api {
    ( $( fn $name:ident($($arg:ident : $ty:ty),* $(,)?) -> $ret:ty; )* ) => {
        /// Resolved llama.cpp entry points.
        #[allow(non_snake_case)]
        pub struct Api {
            $( pub $name: unsafe extern "C" fn($($ty),*) -> $ret, )*
        }

        impl Api {
            /// Resolve every entry point from `get`, or name the first that is
            /// missing. Naming the symbol matters: a partial resolve that fails
            /// later with a null pointer is much harder to diagnose.
            pub fn resolve(
                get: &dyn Fn(&str) -> Option<*const c_void>,
            ) -> Result<Self, MissingSymbol> {
                $(
                    let $name = match get(stringify!($name)) {
                        Some(p) if !p.is_null() => {
                            // SAFETY: the symbol comes from llama.dll, which
                            // declares exactly this C signature.
                            unsafe { std::mem::transmute::<*const c_void, unsafe extern "C" fn($($ty),*) -> $ret>(p) }
                        }
                        _ => return Err(MissingSymbol(stringify!($name))),
                    };
                )*
                Ok(Self { $($name),* })
            }
        }
    };
}

llm_api! {
    fn llama_backend_init() -> ();
    fn llama_backend_free() -> ();
    fn llama_model_default_params() -> LlamaModelParams;
    fn llama_model_load_from_file(path: *const std::ffi::c_char, params: LlamaModelParams) -> *mut LlamaModel;
    fn llama_model_free(model: *mut LlamaModel) -> ();
    fn llama_model_get_vocab(model: *const LlamaModel) -> *const LlamaVocab;
    fn llama_model_chat_template(model: *const LlamaModel, name: *const std::ffi::c_char) -> *const std::ffi::c_char;
    fn llama_vocab_n_tokens(vocab: *const LlamaVocab) -> i32;
    fn llama_vocab_is_eog(vocab: *const LlamaVocab, token: LlamaToken) -> bool;
    fn llama_chat_apply_template(
        tmpl: *const std::ffi::c_char,
        chat: *const LlamaChatMessage,
        n_msg: usize,
        add_ass: bool,
        buf: *mut std::ffi::c_char,
        length: usize,
    ) -> i32;
    fn llama_context_default_params() -> LlamaContextParams;
    fn llama_init_from_model(model: *mut LlamaModel, params: LlamaContextParams) -> *mut LlamaContext;
    fn llama_free(ctx: *mut LlamaContext) -> ();
    fn llama_set_n_threads(ctx: *mut LlamaContext, n_threads: i32, n_threads_batch: i32) -> ();
    fn llama_tokenize(
        vocab: *const LlamaVocab,
        text: *const std::ffi::c_char,
        text_len: i32,
        tokens: *mut LlamaToken,
        n_tokens_max: i32,
        add_special: bool,
        parse_special: bool,
    ) -> i32;
    fn llama_token_to_piece(
        vocab: *const LlamaVocab,
        token: LlamaToken,
        buf: *mut std::ffi::c_char,
        length: i32,
        lstrip: i32,
        special: bool,
    ) -> i32;
    fn llama_batch_get_one(tokens: *const LlamaToken, n_tokens: i32) -> LlamaBatch;
    fn llama_decode(ctx: *mut LlamaContext, batch: LlamaBatch) -> i32;
    fn llama_get_memory(ctx: *const LlamaContext) -> *mut LlamaMemory;
    fn llama_memory_clear(memory: *mut LlamaMemory, clear_data: bool) -> ();
    fn llama_sampler_chain_default_params() -> LlamaSamplerChainParams;
    fn llama_sampler_chain_init(params: LlamaSamplerChainParams) -> *mut LlamaSampler;
    fn llama_sampler_chain_add(chain: *mut LlamaSampler, smpl: *mut LlamaSampler) -> ();
    fn llama_sampler_init_greedy() -> *mut LlamaSampler;
    fn llama_sampler_sample(smpl: *mut LlamaSampler, ctx: *mut LlamaContext, idx: i32) -> LlamaToken;
    fn llama_sampler_accept(smpl: *mut LlamaSampler, token: LlamaToken) -> ();
    fn llama_sampler_free(smpl: *mut LlamaSampler) -> ();
}

/// `ggml_backend_load_all_from_path` lives in `ggml.dll`, not `llama.dll`.
///
/// Loading the backend is a hard prerequisite for `llama_model_load_from_file`
/// on modern builds; without it the load fails with "no backends are loaded".
pub type GgmlBackendLoadAllFromPath = unsafe extern "C" fn(*const std::ffi::c_char) -> u32;

/// A symbol the loaded runtime does not export.
///
/// This is a version mismatch, not a missing file: the runtime loaded, but it is
/// not the build this crate was written against.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MissingSymbol(pub &'static str);

impl std::fmt::Display for MissingSymbol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "runtime does not export `{}`", self.0)
    }
}

impl std::error::Error for MissingSymbol {}

pub use runtime::{Context, Model, Runtime, RuntimeError, Sampler};
