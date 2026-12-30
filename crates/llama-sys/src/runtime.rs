//! Load a bundled llama.cpp runtime and hold its handles safely.
//!
//! Everything here is about two failure modes that a naive binding gets wrong:
//!
//! * **The runtime is not installed.** [`Runtime::load`] returns
//!   [`RuntimeError::Missing`] rather than panicking, so the caller can fall
//!   back to the rule-based router.
//! * **The runtime is the wrong build.** [`Runtime::load`] returns
//!   [`RuntimeError::MissingSymbol`] naming the symbol, which turns an
//!   otherwise inscrutable 0xC0000005 into "this runtime is older than we need".
//!
//! Model and context handles are wrapped in types that free on drop, because a
//! leaked 1.2 GB model mapping per request is not a theoretical concern here:
//! the router calls this backend repeatedly for the life of the sidecar.

#[cfg(windows)]
use std::ffi::c_void;
use std::ffi::{c_char, CString};
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::Once;

#[cfg(windows)]
use crate::GgmlBackendLoadAllFromPath;
use crate::{
    Api, LlamaContext, LlamaContextParams, LlamaModel, LlamaModelParams, LlamaSampler, LlamaToken,
    LlamaVocab, MissingSymbol,
};

/// Why the local inference engine could not be used.
#[derive(Debug)]
pub enum RuntimeError {
    /// No runtime bundle at the expected location. Not an error condition for
    /// the product: the router degrades to rules.
    Missing { dir: PathBuf, detail: String },
    /// The runtime loaded but does not export a symbol this crate needs.
    MissingSymbol(MissingSymbol),
    /// The runtime loaded but rejected our params layout. Always a bug in the
    /// `#[repr(C)]` mirrors in `lib.rs`.
    LayoutMismatch { detail: String },
    /// `llama_model_load_from_file` returned null.
    ModelLoadFailed { path: PathBuf },
    /// `llama_init_from_model` returned null.
    ContextInitFailed { n_ctx: u32 },
    /// `llama_decode` returned a non-zero status.
    DecodeFailed { status: i32 },
}

impl std::fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing { dir, detail } => write!(
                f,
                "local inference runtime not found in {}: {detail}",
                dir.display()
            ),
            Self::MissingSymbol(e) => write!(f, "incompatible llama.cpp runtime: {e}"),
            Self::LayoutMismatch { detail } => {
                write!(f, "llama.cpp params layout mismatch: {detail}")
            }
            Self::ModelLoadFailed { path } => {
                write!(f, "could not load model weights from {}", path.display())
            }
            Self::ContextInitFailed { n_ctx } => {
                write!(f, "could not create a llama context with n_ctx={n_ctx}")
            }
            Self::DecodeFailed { status } => write!(f, "llama_decode failed with status {status}"),
        }
    }
}

impl std::error::Error for RuntimeError {}

impl From<MissingSymbol> for RuntimeError {
    fn from(value: MissingSymbol) -> Self {
        Self::MissingSymbol(value)
    }
}

/// A loaded llama.cpp runtime: the two DLLs, the resolved entry points, and the
/// process-wide one-time backend initialisation.
pub struct Runtime {
    api: Api,
    /// Kept alive for the process lifetime; dropping the library while a model
    /// mapping still points into it would be a use-after-free. Windows only: the
    /// bundled runtime is a Windows build (ADR 0466).
    #[cfg(windows)]
    _llama: Library,
    #[cfg(windows)]
    _ggml: Library,
    threads: i32,
}

impl std::fmt::Debug for Runtime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Deliberately omits the raw module handles and the fn-pointer table:
        // they are noise in a failure message, and a formatted pointer says
        // nothing about which runtime actually loaded.
        f.debug_struct("Runtime")
            .field("threads", &self.threads)
            .finish_non_exhaustive()
    }
}

impl Runtime {
    /// Load `llama.dll` and `ggml.dll` from `dir` and resolve the entry points.
    ///
    /// `dir` is the directory holding the runtime DLLs (and the `ggml-cpu-*.dll`
    /// variants the backend loader picks from).
    pub fn load(dir: &Path, threads: i32) -> Result<Self, RuntimeError> {
        #[cfg(not(windows))]
        {
            // The bundle is `llama.dll`/`ggml.dll`, so there is nothing to load
            // here. Saying so beats a link failure or a DLL name that could only
            // ever be missing: the caller falls back to the rule-based router,
            // exactly as it does for an installer built without the runtime
            // (ADR 0466).
            let _ = threads;
            return Err(RuntimeError::Missing {
                dir: dir.to_path_buf(),
                detail: "the bundled llama.cpp runtime is a Windows build; local inference is unavailable on this platform"
                    .to_string(),
            });
        }
        #[cfg(windows)]
        Self::load_windows(dir, threads)
    }

    #[cfg(windows)]
    fn load_windows(dir: &Path, threads: i32) -> Result<Self, RuntimeError> {
        let llama = Library::open(dir, "llama.dll").map_err(|detail| RuntimeError::Missing {
            dir: dir.to_path_buf(),
            detail,
        })?;
        let ggml = Library::open(dir, "ggml.dll").map_err(|detail| RuntimeError::Missing {
            dir: dir.to_path_buf(),
            detail,
        })?;

        let api = Api::resolve(&|name| {
            // llama.dll first; the handful of ggml entry points we need live in
            // ggml.dll and are looked up separately below.
            llama.symbol(name).or_else(|| ggml.symbol(name))
        })?;

        // Loading the backend registers the ggml-cpu-* variants. Modern builds
        // refuse to load a model without this ("no backends are loaded"), and
        // the call returns 0 even on success, so the return value is ignored.
        let load_all: GgmlBackendLoadAllFromPath = {
            let raw = ggml
                .symbol("ggml_backend_load_all_from_path")
                .ok_or(MissingSymbol("ggml_backend_load_all_from_path"))?;
            // SAFETY: exported by ggml.dll with exactly this signature.
            unsafe { std::mem::transmute(raw) }
        };
        let dir_c =
            CString::new(dir.to_string_lossy().as_bytes()).map_err(|_| RuntimeError::Missing {
                dir: dir.to_path_buf(),
                detail: "runtime path contains an interior NUL".to_string(),
            })?;
        // SAFETY: valid NUL-terminated path, and the libraries outlive the call.
        unsafe { load_all(dir_c.as_ptr()) };

        static BACKEND_INIT: Once = Once::new();
        BACKEND_INIT.call_once(|| {
            // SAFETY: idempotent by construction (guarded by `Once`), and the
            // libraries are alive for the process lifetime.
            unsafe { (api.llama_backend_init)() };
        });

        // Probe the params layout: a correctly decoded mirror reports -1 here.
        // Catching it now beats catching it as 0xC0000005 inside a load.
        // SAFETY: pure constructor, no arguments.
        let probe = unsafe { (api.llama_model_default_params)() };
        if probe.n_gpu_layers != -1 {
            return Err(RuntimeError::LayoutMismatch {
                detail: format!(
                    "llama_model_default_params().n_gpu_layers was {}, expected -1",
                    probe.n_gpu_layers
                ),
            });
        }

        Ok(Self {
            api,
            _llama: llama,
            _ggml: ggml,
            threads: threads.max(1),
        })
    }

    /// Number of threads used for both prompt processing and generation.
    pub fn threads(&self) -> i32 {
        self.threads
    }

    /// Load a GGUF file as a CPU-only model.
    pub fn load_model(&self, path: &Path) -> Result<Model, RuntimeError> {
        let c_path = CString::new(path.to_string_lossy().as_bytes()).map_err(|_| {
            RuntimeError::ModelLoadFailed {
                path: path.to_path_buf(),
            }
        })?;
        let mut params = self.model_params();
        // CPU only. The bundle ships the CPU backend; asking for GPU layers
        // would leave the loader looking for a device that is not there.
        params.n_gpu_layers = 0;

        // SAFETY: path is NUL-terminated and params is a fully initialised
        // struct from the runtime's own constructor.
        let model = unsafe { (self.api.llama_model_load_from_file)(c_path.as_ptr(), params) };
        if model.is_null() {
            return Err(RuntimeError::ModelLoadFailed {
                path: path.to_path_buf(),
            });
        }
        // SAFETY: non-null model owned by us; the vocab pointer is owned by it.
        let vocab = unsafe { (self.api.llama_model_get_vocab)(model) };
        Ok(Model {
            raw: model,
            vocab,
            runtime: self as *const Runtime,
        })
    }

    fn model_params(&self) -> LlamaModelParams {
        // SAFETY: pure constructor.
        unsafe { (self.api.llama_model_default_params)() }
    }
}

/// A loaded GGUF model. Frees on drop.
pub struct Model {
    raw: *mut LlamaModel,
    vocab: *const LlamaVocab,
    /// Borrowed runtime API. `Runtime` outlives every `Model` it creates because
    /// callers hold the `Runtime` in an `Arc` alongside it.
    runtime: *const Runtime,
}

impl Model {
    fn api(&self) -> &Api {
        // SAFETY: the runtime is kept alive by the caller; see `runtime` field.
        unsafe { &(*self.runtime).api }
    }

    /// Vocabulary size, used by callers as a cheap "did this load correctly"
    /// probe against the expected model.
    pub fn n_vocab(&self) -> i32 {
        // SAFETY: vocab pointer is owned by a live model.
        unsafe { (self.api().llama_vocab_n_tokens)(self.vocab) }
    }

    /// Whether `token` ends generation.
    pub fn is_eog(&self, token: LlamaToken) -> bool {
        // SAFETY: as above.
        unsafe { (self.api().llama_vocab_is_eog)(self.vocab, token) }
    }

    /// The model's own chat template, if it ships one.
    fn chat_template(&self) -> Option<String> {
        // SAFETY: second argument NULL means "the default template".
        let ptr = unsafe { (self.api().llama_model_chat_template)(self.raw, std::ptr::null()) };
        if ptr.is_null() {
            return None;
        }
        // SAFETY: the runtime returns a NUL-terminated string owned by the model.
        let s = unsafe { std::ffi::CStr::from_ptr(ptr) };
        Some(s.to_string_lossy().into_owned())
    }

    /// Render `messages` with the model's chat template.
    ///
    /// Returns `None` when the model carries no template, so the caller can
    /// fall back to a plain completion prompt rather than guessing at a format.
    pub fn apply_chat_template(&self, messages: &[(&str, &str)]) -> Option<String> {
        let template = self.chat_template()?;
        let c_template = CString::new(template).ok()?;

        let roles: Vec<CString> = messages
            .iter()
            .filter_map(|(r, _)| CString::new(*r).ok())
            .collect();
        let contents: Vec<CString> = messages
            .iter()
            .filter_map(|(_, c)| CString::new(*c).ok())
            .collect();
        if roles.len() != messages.len() || contents.len() != messages.len() {
            return None;
        }
        let chat: Vec<crate::LlamaChatMessage> = roles
            .iter()
            .zip(contents.iter())
            .map(|(r, c)| crate::LlamaChatMessage {
                role: r.as_ptr(),
                content: c.as_ptr(),
            })
            .collect();

        // The template's output length is unknown up front: apply once with a
        // small buffer to learn it, then again into a buffer of that size.
        let api = self.api();
        let probe = unsafe {
            (api.llama_chat_apply_template)(
                c_template.as_ptr(),
                chat.as_ptr(),
                chat.len(),
                true,
                std::ptr::null_mut(),
                0,
            )
        };
        if probe <= 0 {
            return None;
        }
        let mut buf = vec![0u8; probe as usize + 1];
        // SAFETY: buffer is `probe + 1` bytes, matching what the probe reported.
        let n = unsafe {
            (api.llama_chat_apply_template)(
                c_template.as_ptr(),
                chat.as_ptr(),
                chat.len(),
                true,
                buf.as_mut_ptr() as *mut c_char,
                buf.len(),
            )
        };
        if n <= 0 || n as usize > buf.len() {
            return None;
        }
        buf.truncate(n as usize);
        String::from_utf8(buf).ok()
    }

    /// Tokenize `text`. `add_special` inserts the BOS/EOS the template expects;
    /// `parse_special` lets the text contain literal `<|im_start|>` markers,
    /// which the chat template emits.
    pub fn tokenize(&self, text: &str, add_special: bool, parse_special: bool) -> Vec<LlamaToken> {
        let api = self.api();
        // Negative return means "buffer too small", in which case only the size
        // is reported. Ask once for the size, then fill.
        let probe = unsafe {
            (api.llama_tokenize)(
                self.vocab,
                text.as_ptr() as *const c_char,
                text.len() as i32,
                std::ptr::null_mut(),
                0,
                add_special,
                parse_special,
            )
        };
        if probe == 0 {
            return Vec::new();
        }
        let needed = if probe < 0 { -probe } else { probe } as usize;
        let mut buf = vec![0 as LlamaToken; needed];
        let n = unsafe {
            (api.llama_tokenize)(
                self.vocab,
                text.as_ptr() as *const c_char,
                text.len() as i32,
                buf.as_mut_ptr(),
                buf.len() as i32,
                add_special,
                parse_special,
            )
        };
        if n <= 0 {
            return Vec::new();
        }
        buf.truncate(n as usize);
        buf
    }

    /// Decode a single token to its text.
    pub fn token_to_piece(&self, token: LlamaToken) -> String {
        let api = self.api();
        let mut buf = [0u8; 256];
        // SAFETY: buffer is owned and sized; the call never writes past `length`.
        let n = unsafe {
            (api.llama_token_to_piece)(
                self.vocab,
                token,
                buf.as_mut_ptr() as *mut c_char,
                buf.len() as i32,
                0,
                false,
            )
        };
        if n <= 0 {
            return String::new();
        }
        String::from_utf8_lossy(&buf[..n as usize]).into_owned()
    }

    /// Create a context for generation.
    pub fn new_context(&self, n_ctx: u32) -> Result<Context, RuntimeError> {
        let rt = unsafe { &*self.runtime };
        // SAFETY: pure constructor.
        let mut params: LlamaContextParams = unsafe { (rt.api.llama_context_default_params)() };
        params.n_ctx = n_ctx;
        params.n_threads = rt.threads;
        params.n_threads_batch = rt.threads;
        // Router answers are short and greedy; masking the sampler's timing
        // instrumentation keeps the hot path free of bookkeeping.
        params.no_perf = true;

        // SAFETY: model is live and owned by `self`.
        let ctx = unsafe { (rt.api.llama_init_from_model)(self.raw, params) };
        if ctx.is_null() {
            return Err(RuntimeError::ContextInitFailed { n_ctx });
        }
        Ok(Context {
            raw: ctx,
            runtime: self.runtime,
        })
    }
}

impl Drop for Model {
    fn drop(&mut self) {
        // SAFETY: we own the handle and drop runs once.
        unsafe { ((*self.runtime).api.llama_model_free)(self.raw) };
    }
}

// SAFETY: llama.cpp model handles are immutable once loaded, and the backend is
// initialised process-wide. Callers hand one `Model` to one worker.
unsafe impl Send for Model {}
unsafe impl Sync for Model {}

/// A generation context, reusable across prompts via [`Context::reset`].
///
/// Reuse is not just an optimisation: repeatedly creating and freeing contexts
/// against the same model has been observed to fault inside the backend graph.
pub struct Context {
    raw: *mut LlamaContext,
    runtime: *const Runtime,
}

impl Context {
    fn api(&self) -> &Api {
        // SAFETY: runtime outlives the context; see `Model::runtime`.
        unsafe { &(*self.runtime).api }
    }

    /// Drop the KV cache contents, keeping the backend graph allocated.
    pub fn reset(&mut self) {
        let api = self.api();
        // SAFETY: context is live; the memory handle is owned by it.
        unsafe {
            let mem = (api.llama_get_memory)(self.raw);
            if !mem.is_null() {
                (api.llama_memory_clear)(mem, true);
            }
        }
    }

    /// Feed `tokens` through the model. Returns the number of tokens the
    /// context now holds, or an error when the backend rejects the batch.
    pub fn decode(&mut self, tokens: &[LlamaToken]) -> Result<(), RuntimeError> {
        if tokens.is_empty() {
            return Ok(());
        }
        let api = self.api();
        // SAFETY: token slice outlives the call; the returned batch borrows it.
        let batch = unsafe { (api.llama_batch_get_one)(tokens.as_ptr(), tokens.len() as i32) };
        let status = unsafe { (api.llama_decode)(self.raw, batch) };
        if status != 0 {
            return Err(RuntimeError::DecodeFailed { status });
        }
        Ok(())
    }

    /// Build a greedy sampler chain. Greedy is what a routing decision wants:
    /// the same prompt has to map to the same route every time.
    pub fn greedy_sampler(&self) -> Sampler {
        let api = self.api();
        // SAFETY: pure constructors; ownership of each handle is transferred to
        // `Sampler`, which frees the chain (and with it the members).
        unsafe {
            let params = (api.llama_sampler_chain_default_params)();
            let chain = (api.llama_sampler_chain_init)(params);
            (api.llama_sampler_chain_add)(chain, (api.llama_sampler_init_greedy)());
            Sampler {
                raw: chain,
                runtime: self.runtime,
            }
        }
    }

    /// Sample the next token from the logits produced by the last [`decode`].
    ///
    /// [`decode`]: Context::decode
    pub fn sample(&mut self, sampler: &Sampler) -> LlamaToken {
        let api = self.api();
        // SAFETY: both handles are live; -1 selects the last decoded position.
        let token = unsafe { (api.llama_sampler_sample)(sampler.raw, self.raw, -1) };
        unsafe { (api.llama_sampler_accept)(sampler.raw, token) };
        token
    }
}

impl Drop for Context {
    fn drop(&mut self) {
        // SAFETY: we own the handle and drop runs once.
        unsafe { ((*self.runtime).api.llama_free)(self.raw) };
    }
}

unsafe impl Send for Context {}

/// A sampler chain. Frees on drop.
pub struct Sampler {
    raw: *mut LlamaSampler,
    runtime: *const Runtime,
}

impl Drop for Sampler {
    fn drop(&mut self) {
        // SAFETY: we own the chain; freeing it frees its members.
        unsafe { ((*self.runtime).api.llama_sampler_free)(self.raw) };
    }
}

// ---------------------------------------------------------------------------
// DLL loading
// ---------------------------------------------------------------------------

/// One loaded module. Closing happens on drop, and only after every model and
/// context that could reference it has been dropped, because `Runtime` holds
/// these and outlives its children.
#[cfg(windows)]
struct Library {
    handle: windows::HMODULE,
}

#[cfg(windows)]
impl Library {
    fn open(dir: &Path, name: &str) -> Result<Self, String> {
        let path = dir.join(name);
        if !path.is_file() {
            return Err(format!("{} is not present", path.display()));
        }
        let wide: Vec<u16> = path
            .to_string_lossy()
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // LOAD_WITH_ALTERED_SEARCH_PATH makes the *loader* search the DLL's own
        // directory for its dependencies. Without it, an absolute path only
        // locates the module itself: llama.dll imports ggml.dll from the same
        // folder and the load fails with error 126 even though both files are
        // right there.
        const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;
        // SAFETY: `wide` is NUL-terminated.
        let handle = unsafe {
            windows::LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_WITH_ALTERED_SEARCH_PATH,
            )
        };
        if handle.is_null() {
            return Err(format!(
                "LoadLibrary failed for {} (error {})",
                path.display(),
                windows::last_error()
            ));
        }
        Ok(Self { handle })
    }

    fn symbol(&self, name: &str) -> Option<*const c_void> {
        let c = CString::new(name).ok()?;
        // SAFETY: handle is a live module and the name is NUL-terminated.
        let p = unsafe { windows::GetProcAddress(self.handle, c.as_ptr()) };
        if p.is_null() {
            None
        } else {
            // `GetProcAddress` yields `FARPROC`; erasing it to a plain pointer
            // keeps the transmute site in one place (`Api::resolve`).
            Some(p as *const c_void)
        }
    }
}

#[cfg(windows)]
impl Drop for Library {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: handle came from LoadLibraryW and is freed once.
            unsafe { windows::FreeLibrary(self.handle) };
        }
    }
}

/// Thin shim over the two Win32 calls we need, so the rest of the module stays
/// readable and the `unsafe` surface is one screen long.
#[cfg(windows)]
mod windows {
    use std::ffi::{c_char, c_void};

    pub type HMODULE = *mut c_void;

    #[link(name = "kernel32")]
    extern "system" {
        pub fn LoadLibraryExW(path: *const u16, file: *mut c_void, flags: u32) -> HMODULE;
        pub fn GetProcAddress(module: HMODULE, name: *const c_char) -> *mut c_void;
        pub fn FreeLibrary(module: HMODULE) -> i32;
        pub fn GetLastError() -> u32;
    }

    pub fn last_error() -> u32 {
        // SAFETY: reads the per-thread error code; no arguments.
        unsafe { GetLastError() }
    }
}
