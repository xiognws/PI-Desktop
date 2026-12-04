//! Local inference backend for the Super Agent router (ADR 0417).
//!
//! A small instruct model (Qwen3-1.7B, Q4_K_M, GGUF) handles the high-frequency,
//! low-stakes judgements that would otherwise pay a remote round-trip. The
//! engine is bundled and runs **in this process** through llama.cpp: no daemon,
//! no HTTP hop, no port to bind. The rule fallback (`RoutePolicy::classify`) is
//! always on and never bypassed 鈥?if the runtime or the weights are absent,
//! every call here fails fast and the rules answer instead.
//!
//! ## Why the engine lives on its own thread
//!
//! llama.cpp contexts are not thread-safe, and one generation call blocks for
//! hundreds of milliseconds. Running it inline would occupy a tokio worker for
//! the whole decode, and sharing one context across tasks would corrupt the KV
//! cache. So the backend owns a single worker thread holding the runtime, the
//! model and one reusable context; requests arrive over a channel.
//!
//! Reusing one context across prompts is a correctness requirement, not an
//! optimisation: repeatedly creating and freeing contexts against the same model
//! faults inside the backend graph (measured: 0xC0000005 on the fourth).
//!
//! ## Thinking is off by design
//!
//! Qwen3 emits a reasoning trace unless told not to. Measured here with
//! Qwen3-1.7B Q4_K_M: a router-shaped prompt costs 9 tokens (~1.6 s) with
//! `/no_think` and 128 tokens (~21.5 s) without. The router cannot afford the
//! latter, so the directive leads the system message and the trace is stripped
//! from the streamed output as well 鈥?a model that ignores the directive must not
//! put reasoning into a routing decision.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc as std_mpsc;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::{oneshot, watch};
use tracing::{debug, warn};

use super::{BoxFuture, CancelToken, ChatRequest, Provider, ProviderStream, StreamEvent, Usage};
use crate::error::{AgentError, ProviderErrorKind};
use crate::message::{Role, StopReason};

type Result<T> = std::result::Result<T, AgentError>;

/// Await readiness of a cached local backend without changing the `Provider`
/// trait: `Provider` is `Send + Sync` but not `Any`, so `Arc<dyn Provider>`
/// cannot be downcast; callers keep the typed `Arc` alongside the provider.
/// Non-local callers simply do not use this helper.
pub(crate) async fn wait_ready(
    backend: &Arc<LocalInferenceBackend>,
    timeout: Duration,
) -> std::result::Result<(), String> {
    backend.wait_ready(timeout).await
}

/// Model that the local backend runs.
///
/// Qwen3-1.7B is the smallest quantisation of this family that reliably returns
/// a well-formed JSON object for the router prompt. MiniMind-64M was tried first
/// and empirically could not: it produced prose and truncated JSON, so the rules
/// answered anyway and the round-trip was pure cost.
pub const DEFAULT_LOCAL_MODEL: &str = "qwen3-1.7b";

/// Stable model identifier the router uses to select this backend.
pub const LOCAL_MODEL_TAG: &str = DEFAULT_LOCAL_MODEL;

/// Bundle-relative path of the weights, resolved against `resourcesRoot`.
const DEFAULT_GGUF_RELPATH: &str = "models/Qwen3-1.7B-Q4_K_M.gguf";

/// Bundle-relative path of the llama.cpp runtime DLLs.
const DEFAULT_RUNTIME_RELPATH: &str = "llama";

/// Tokens a router decision needs: one reasoning trace plus one full decision
/// record. 128 was measured to cut the JSON mid-string once Qwen3 spent tokens
/// on a trace, and the router then rejected the answer as a non-decision.
const DEFAULT_MAX_TOKENS: u32 = 1024;

/// Context window for the router. Qwen3 trains on 40960, but a routing prompt
/// is a system line plus a tool list: 4k covers it without paying for KV memory
/// the request never touches.
///
/// This must not be smaller than the prompt: llama.cpp does not wrap a longer
/// prompt, it faults inside the first decode. `generate` rejects an over-long
/// prompt instead of letting it reach the graph.
const DEFAULT_CONTEXT_TOKENS: u32 = 4096;

/// Directive that suppresses Qwen3's reasoning trace.
const NO_THINK: &str = "/no_think";

/// Backend configuration, assembled from the `localModel` spec.
#[derive(Debug, Clone)]
pub struct LocalInferenceConfig {
    /// Model identifier, for logging and for the router's bookkeeping.
    pub model: String,
    /// Absolute path to the GGUF weights.
    pub model_path: PathBuf,
    /// Directory holding `llama.dll` and friends.
    pub runtime_dir: PathBuf,
    /// Max output tokens for a routing decision.
    pub max_tokens: u32,
    /// Sampling temperature. Greedy in practice: the same prompt must route the
    /// same way every time.
    pub temperature: f32,
    /// Threads for prompt processing and generation. `None` lets the backend
    /// pick, capped so a busy machine is not starved.
    pub threads: Option<i32>,
    /// Context window in tokens. A router prompt is a system line plus a tool
    /// list; 4k covers that with room for the reply.
    pub max_context_tokens: u32,
}

/// Build a backend from a `localModel` spec.
///
/// Accepted fields, all optional except `kind`:
///
/// ```json
/// {
///   "kind": "local",
///   "model": "qwen3-1.7b",
///   "resourcesRoot": "<abs path to the bundled resources>",
///   "modelPath": "<abs path to .gguf, overrides resourcesRoot>",
///   "runtimeDir": "<abs path to llama.dll, overrides resourcesRoot>",
///   "maxTokens": 128,
///   "threads": 8
/// }
/// ```
///
/// Returns `None` when the spec does not describe a local backend, so the
/// caller falls through to regular provider construction.
pub fn from_spec(spec: &Value) -> Option<Arc<dyn Provider>> {
    let is_local = spec
        .get("kind")
        .and_then(Value::as_str)
        .map(|k| k.eq_ignore_ascii_case("local"))
        .unwrap_or(false)
        || spec
            .get("apiStyle")
            .and_then(Value::as_str)
            .map(|k| k.eq_ignore_ascii_case("local"))
            .unwrap_or(false);
    if !is_local {
        return None;
    }

    let config = LocalInferenceBackend::config_from_spec(spec);
    Some(Arc::new(LocalInferenceBackend::new(config)))
}

/// Canonical identity of a local backend's resolved configuration.
///
/// Built from [`LocalInferenceConfig`] (never from raw JSON) so two specs that
/// resolve to the same settings — regardless of field order or omitted defaults
/// — share one backend. Every field that changes engine behaviour is included;
/// `temperature` uses `f32::to_bits` so distinct floats cannot collide.
pub(crate) fn config_cache_key(config: &LocalInferenceConfig) -> String {
    format!(
        "model={}|model_path={}|runtime_dir={}|max_tokens={}|temperature={}|threads={}|max_context_tokens={}",
        config.model,
        config.model_path.display(),
        config.runtime_dir.display(),
        config.max_tokens,
        config.temperature.to_bits(),
        match config.threads {
            Some(threads) => threads.to_string(),
            None => "none".to_string(),
        },
        config.max_context_tokens,
    )
}

impl LocalInferenceConfig {
    /// Request timeout, kept because callers expect one. In-process generation
    /// has no socket to time out; a stuck decode is bounded by `max_tokens`.
    pub fn timeout(&self) -> Duration {
        Duration::from_secs(30)
    }
}

/// Messages the worker thread accepts.
enum Job {
    Chat {
        request: ChatRequest,
        cancel: CancelToken,
        reply: oneshot::Sender<Result<Vec<StreamEvent>>>,
    },
}

/// The backend handle. Owns the worker; dropping it stops the thread and frees
/// the model.
pub struct LocalInferenceBackend {
    config: LocalInferenceConfig,
    /// `None` when the worker thread could not start at all. Requests then fail
    /// fast and the rules answer.
    worker: Option<std_mpsc::Sender<Job>>,
    /// Why the worker is absent, surfaced in the error the caller sees.
    unavailable: Option<String>,
    /// Flips to `true` after `Engine::load` succeeds. The worker owns the sender;
    /// every handle built here shares this receiver so warmup can await the load.
    ready: watch::Receiver<bool>,
}

impl std::fmt::Debug for LocalInferenceBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalInferenceBackend")
            .field("model", &self.config.model)
            .field("model_path", &self.config.model_path)
            .field("thread_started", &self.worker.is_some())
            .finish_non_exhaustive()
    }
}

impl LocalInferenceBackend {

    /// Resolve paths and limits from the spec, falling back to bundle defaults.
    pub(crate) fn config_from_spec(spec: &Value) -> LocalInferenceConfig {
        let resources_root = spec
            .get("resourcesRoot")
            .and_then(Value::as_str)
            .map(PathBuf::from);

        let model_path = spec
            .get("modelPath")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .or_else(|| resources_root.as_ref().map(|r| r.join(DEFAULT_GGUF_RELPATH)))
            .unwrap_or_else(|| PathBuf::from(DEFAULT_GGUF_RELPATH));

        let runtime_dir = spec
            .get("runtimeDir")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .or_else(|| {
                resources_root
                    .as_ref()
                    .map(|r| r.join(DEFAULT_RUNTIME_RELPATH))
            })
            .unwrap_or_else(|| PathBuf::from(DEFAULT_RUNTIME_RELPATH));

        LocalInferenceConfig {
            model: spec
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_LOCAL_MODEL)
                .to_string(),
            model_path,
            runtime_dir,
            max_tokens: spec
                .get("maxTokens")
                .and_then(Value::as_u64)
                .map(|v| v.clamp(1, 4096) as u32)
                .unwrap_or(DEFAULT_MAX_TOKENS),
            temperature: spec
                .get("temperature")
                .and_then(Value::as_f64)
                .map(|v| v as f32)
                .unwrap_or(0.0),
            threads: spec
                .get("threads")
                .and_then(Value::as_i64)
                .map(|v| v.clamp(1, 64) as i32),
            max_context_tokens: spec
                .get("maxContextTokens")
                .and_then(Value::as_u64)
                .map(|v| v.clamp(512, 32_768) as u32)
                .unwrap_or(DEFAULT_CONTEXT_TOKENS),
        }
    }

    /// Start a backend, loading the engine on a worker thread.
    ///
    /// Construction stays cheap: the thread is spawned and the model loads on
    /// it, so a multi-second load does not block sidecar start-up. A load
    /// failure is reported on the first request rather than by panicking here.
    pub fn new(config: LocalInferenceConfig) -> Self {
        let (ready_tx, ready_rx) = watch::channel(false);
        match spawn_worker(&config, ready_tx) {
            Ok(worker) => Self {
                config,
                worker: Some(worker),
                unavailable: None,
                ready: ready_rx,
            },
            Err(detail) => {
                debug!(
                    target: "agent_core::provider::local_inference",
                    error = %detail,
                    "local inference worker could not start; router rules will answer"
                );
                Self {
                    config,
                    worker: None,
                    unavailable: Some(detail),
                    ready: ready_rx,
                }
            }
        }
    }

    /// Whether the worker thread started. `false` means every call fails
    /// immediately; `true` does not promise the model loaded 鈥?that is reported
    /// per request, because it is decided asynchronously.
    pub fn is_available(&self) -> bool {
        self.worker.is_some()
    }

    /// Wait until the worker has finished `Engine::load`, or fail.
    ///
    /// Returns `Ok(())` only after the model is actually usable. A load failure,
    /// a failure to spawn the worker, or `timeout` elapsing returns `Err` with a
    /// short reason; callers should fall back to rules. This never touches the
    /// worker thread itself, so it is safe to call from async code.
    pub async fn wait_ready(&self, timeout: Duration) -> std::result::Result<(), String> {
        if let Some(reason) = &self.unavailable {
            return Err(reason.clone());
        }
        let mut ready = self.ready.clone();
        if *ready.borrow() {
            return Ok(());
        }
        match tokio::time::timeout(timeout, ready.changed()).await {
            Err(_) => Err(format!("local model load timed out after {:?}", timeout)),
            Ok(Err(err)) => Err(format!("local model readiness channel closed: {}", err)),
            Ok(Ok(_)) if *ready.borrow() => Ok(()),
            Ok(Ok(_)) => Err("local model worker stopped before becoming ready".into()),
        }
    }

    /// `true` once the worker has actually loaded the model (not just spawned).
    pub fn is_ready(&self) -> bool {
        *self.ready.borrow()
    }

    /// Bundle-relative path of the weights, for packaging and diagnostics.
    pub fn default_gguf_relpath() -> &'static str {
        DEFAULT_GGUF_RELPATH
    }

    /// Bundle-relative path of the runtime, for packaging and diagnostics.
    pub fn default_runtime_relpath() -> &'static str {
        DEFAULT_RUNTIME_RELPATH
    }

    /// Render a request into a ChatML prompt.
    ///
    /// Tools are appended to the system turn as JSON. The router's own prompts
    /// already embed their output contract, so that path is a general-purpose
    /// fallback rather than how routing prompts are written.
    fn build_prompt(config: &LocalInferenceConfig, request: &ChatRequest) -> String {
        let mut system = String::from(NO_THINK);
        if let Some(s) = &request.system {
            system.push('\n');
            system.push_str(s);
        }
        if !request.tools.is_empty() {
            system.push_str("\n\nAvailable tools (JSON):\n");
            match serde_json::to_string_pretty(&request.tools) {
                Ok(json) => system.push_str(&json),
                Err(error) => {
                    // An unserialisable tool list is an upstream bug, not a
                    // reason to fail a routing call; the prompt is still valid.
                    warn!(
                        target: "agent_core::provider::local_inference",
                        %error,
                        model = %config.model,
                        "could not serialise tool specs into the local prompt"
                    );
                }
            }
        }

        let mut out = String::new();
        push_turn(&mut out, "system", &system);
        for message in &request.messages {
            let text = message.text();
            if text.is_empty() {
                continue;
            }
            push_turn(&mut out, role_name(message.role), &text);
        }
        out.push_str("<|im_start|>assistant\n");
        out
    }
}

/// One ChatML turn.
///
/// The prompt uses Qwen3's own ChatML markers rather than
/// `llama_chat_apply_template`: this backend controls both ends of the
/// conversation, the format is fixed, and the template path costs an FFI
/// round-trip plus a size probe per call for no gain in return.
fn push_turn(out: &mut String, role: &str, content: &str) {
    out.push_str("<|im_start|>");
    out.push_str(role);
    out.push('\n');
    out.push_str(content);
    out.push_str("<|im_end|>\n");
}

fn role_name(role: Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "tool",
    }
}

impl Provider for LocalInferenceBackend {
    fn name(&self) -> &str {
        "local-inference"
    }

    fn stream<'a>(
        &'a self,
        request: ChatRequest,
        cancel: CancelToken,
    ) -> BoxFuture<'a, Result<ProviderStream>> {
        Box::pin(async move {
            let Some(worker) = &self.worker else {
                // Not Transport: retrying will not conjure a missing DLL, and the
                // router should stop asking and use its rules.
                return Err(AgentError::provider(
                    ProviderErrorKind::Fatal,
                    format!(
                        "local inference engine unavailable: {}",
                        self.unavailable.as_deref().unwrap_or("not initialised")
                    ),
                ));
            };

            let (reply_tx, reply_rx) = oneshot::channel();
            if worker
                .send(Job::Chat {
                    request,
                    cancel,
                    reply: reply_tx,
                })
                .is_err()
            {
                return Err(AgentError::provider(
                    ProviderErrorKind::Fatal,
                    "local inference worker stopped",
                ));
            }

            let events = reply_rx.await.map_err(|_| {
                AgentError::provider(
                    ProviderErrorKind::Fatal,
                    "local inference worker dropped the request",
                )
            })??;
            Ok(ProviderStream::from_events(events))
        })
    }
}

// ---------------------------------------------------------------------------
// Worker thread
// ---------------------------------------------------------------------------

/// Start the worker thread. Fails only when the thread cannot be spawned; a
/// model that fails to load is reported on every request instead.
fn spawn_worker(
    config: &LocalInferenceConfig,
    ready: watch::Sender<bool>,
) -> std::result::Result<std_mpsc::Sender<Job>, String> {
    let (tx, rx) = std_mpsc::channel::<Job>();
    let config = config.clone();
    std::thread::Builder::new()
        .name("local-inference".to_string())
        .spawn(move || worker_main(config, rx, ready))
        .map_err(|error| format!("could not spawn the local inference thread: {error}"))?;
    Ok(tx)
}

/// Worker loop. Loads the engine once, then serves requests until the channel
/// closes (the backend was dropped).
fn worker_main(
    config: LocalInferenceConfig,
    jobs: std_mpsc::Receiver<Job>,
    ready: watch::Sender<bool>,
) {
    let mut engine = match Engine::load(&config) {
        Ok(engine) => {
            // Only a real `Engine::load` marks the backend ready; `is_available`
            // alone still means "thread spawned" and nothing more.
            let _ = ready.send(true);
            engine
        }
        Err(detail) => {
            warn!(
                target: "agent_core::provider::local_inference",
                error = %detail,
                model = %config.model,
                model_path = %config.model_path.display(),
                "local inference engine failed to load; router rules will answer"
            );
            // Answer every queued request with the reason. This is more useful
            // than closing the channel, which the caller would see as a generic
            // "worker stopped".
            for job in jobs {
                let Job::Chat { reply, .. } = job;
                let _ = reply.send(Err(AgentError::provider(
                    ProviderErrorKind::Fatal,
                    format!("local inference engine failed to load: {detail}"),
                )));
            }
            return;
        }
    };

    for job in jobs {
        let Job::Chat {
            request,
            cancel,
            reply,
        } = job;
        let result = engine.generate(&config, &request, &cancel);
        // A closed receiver means the caller gave up; generation already stopped
        // at the last cancellation check.
        let _ = reply.send(result);
    }
}

/// The loaded engine: runtime, model, and one reusable context.
struct Engine {
    model: llama_sys::Model,
    ctx: llama_sys::Context,
    /// Declared last so it outlives `model` and `ctx` 鈥?both hold pointers into
    /// the loaded libraries.
    ///
    /// Boxed on purpose. `Model`, `Context` and `Sampler` each record a raw
    /// `*const Runtime`, so the runtime's address has to survive the move out
    /// of `Engine::load` into this struct. An inline `Runtime` moves with the
    /// stack slot and every recorded pointer dangles the moment the function
    /// returns, which faults on the first `decode`.
    _runtime: Box<llama_sys::Runtime>,
}

impl Engine {
    fn load(config: &LocalInferenceConfig) -> std::result::Result<Self, String> {
        let threads = config.threads.unwrap_or_else(default_thread_count);
        if !config.model_path.is_file() {
            return Err(format!(
                "model weights are missing at {}",
                config.model_path.display()
            ));
        }
        // Heap-allocate before handing out any handle: see `Engine::_runtime`.
        let runtime = Box::new(
            llama_sys::Runtime::load(&config.runtime_dir, threads).map_err(|e| e.to_string())?,
        );
        let model = runtime
            .load_model(&config.model_path)
            .map_err(|e| e.to_string())?;
        let ctx = model
            .new_context(config.max_context_tokens)
            .map_err(|e| e.to_string())?;

        debug!(
            target: "agent_core::provider::local_inference",
            n_vocab = model.n_vocab(),
            threads,
            "local inference engine ready"
        );
        Ok(Self {
            model,
            ctx,
            _runtime: runtime,
        })
    }

    fn generate(
        &mut self,
        config: &LocalInferenceConfig,
        request: &ChatRequest,
        cancel: &CancelToken,
    ) -> Result<Vec<StreamEvent>> {
        if cancel.is_cancelled() {
            return Err(AgentError::provider(
                ProviderErrorKind::Fatal,
                "local inference request cancelled before it started",
            ));
        }

        let prompt = LocalInferenceBackend::build_prompt(config, request);
        let tokens = self.model.tokenize(&prompt, false, true);
        if tokens.is_empty() {
            return Err(AgentError::provider(
                ProviderErrorKind::Fatal,
                "local inference prompt tokenised to nothing",
            ));
        }

        // llama.cpp does not wrap a prompt longer than the context: it faults
        // inside the first decode (STATUS_ACCESS_VIOLATION). Keep the headroom
        // for at least one generated token and report the overflow instead.
        let limit = (config.max_context_tokens as usize).saturating_sub(1);
        if tokens.len() > limit {
            return Err(AgentError::provider(
                ProviderErrorKind::Fatal,
                format!(
                    "local inference prompt is {} tokens, over the {} token context; \
                     shorten the router prompt or raise maxContextTokens",
                    tokens.len(),
                    config.max_context_tokens
                ),
            ));
        }

        // Reuse the context, dropping the previous conversation's KV entries.
        self.ctx.reset();
        self.ctx
            .decode(&tokens)
            .map_err(|e| AgentError::provider(ProviderErrorKind::Fatal, e.to_string()))?;

        let sampler = self.ctx.greedy_sampler();
        // max_tokens is the ceiling the deployment configured, not a per-call
        // cap: the router needs a whole decision record, which does not fit
        // the default budget once the model spends tokens on a trace.
        let budget = request
            .max_output_tokens
            .map_or(config.max_tokens, |asked| asked.max(config.max_tokens))
            as usize;

        let mut events = Vec::new();
        let mut filter = ThinkFilter::default();
        let mut generated = 0u32;
        // The router's response assembler rejects a stream that never declares
        // how it ended, so the reason is tracked here rather than inferred.
        let mut stop_reason = StopReason::MaxOutputTokens;
        let mut natural_stop = false;

        while (generated as usize) < budget {
            if cancel.is_cancelled() {
                stop_reason = StopReason::Other("cancelled".into());
                break;
            }
            let token = self.ctx.sample(&sampler);
            if self.model.is_eog(token) {
                natural_stop = true;
                break;
            }
            let piece = self.model.token_to_piece(token);
            generated += 1;

            for (kind, text) in filter.push(&piece) {
                if !text.is_empty() {
                    events.push(match kind {
                        PieceKind::Thinking => StreamEvent::ThinkingDelta(text),
                        PieceKind::Text => StreamEvent::TextDelta(text),
                    });
                }
            }

            self.ctx
                .decode(&[token])
                .map_err(|e| AgentError::provider(ProviderErrorKind::Fatal, e.to_string()))?;
        }

        // The loop can stop mid-marker, or right after `</think>` when the
        // answer itself is still held back; neither may lose its tail.
        for (kind, text) in filter.finish() {
            if !text.is_empty() {
                events.push(match kind {
                    PieceKind::Thinking => StreamEvent::ThinkingDelta(text),
                    PieceKind::Text => StreamEvent::TextDelta(text),
                });
            }
        }

        events.push(StreamEvent::Usage(Usage {
            input_tokens: tokens.len() as u64,
            output_tokens: u64::from(generated),
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
        }));
        if natural_stop {
            stop_reason = StopReason::EndTurn;
        }
        events.push(StreamEvent::Finish(stop_reason));
        debug!(
            target: "agent_core::provider::local_inference",
            prompt_tokens = tokens.len(),
            generated,
            "local inference finished"
        );
        Ok(events)
    }
}

/// Where a piece of the stream belongs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PieceKind {
    /// Part of the model's reasoning trace.
    Thinking,
    /// Part of the answer the user sees.
    Text,
}

/// Splits a token stream into reasoning and answer.
///
/// Qwen3 wraps its trace in `think` markers, and those markers arrive split
/// across tokens (three pieces), so comparing whole pieces never matches.
/// The filter holds back the tail of the stream that could still become a
/// marker and reports, per piece, text that is complete. A piece's text never
/// straddles both sides: a marker boundary inside a piece splits it, and the
/// tail is re-emitted with the next piece.
#[derive(Default)]
struct ThinkFilter {
    /// Bytes held back because they may still complete a marker. Bounded by
    /// the longer marker, so it never grows with the reply.
    pending: String,
    /// True while inside the trace.
    inside: bool,
    /// True once the opening marker has been consumed.
    seen_open: bool,
}

impl ThinkFilter {
    /// Text of `piece` that belongs to known sides, in order.
    ///
    /// Empty when the piece contributes nothing yet: it is marker bytes, or a
    /// tail that the next piece may turn into a marker. A single piece can
    /// carry a whole reply — `<think>…</think>{json}` — so this returns every
    /// segment it can classify, not just the first one.
    fn push(&mut self, piece: &str) -> Vec<(PieceKind, String)> {
        let mut out = Vec::new();
        if piece.is_empty() {
            return out;
        }
        self.pending.push_str(piece);

        loop {
            if !self.seen_open {
                if let Some(pos) = self.pending.find("<think>") {
                    self.seen_open = true;
                    self.inside = true;
                    // Text before the opening marker is part of the answer.
                    let before = self.pending[..pos].to_string();
                    self.pending = self.pending[pos + "<think>".len()..].to_string();
                    if !before.is_empty() {
                        out.push((PieceKind::Text, before));
                    }
                    continue;
                }
                let (ready, held) = split_held(&self.pending, "<think>");
                self.pending = held;
                if !ready.is_empty() {
                    out.push((PieceKind::Text, ready));
                }
                return out;
            }

            if self.inside {
                if let Some(pos) = self.pending.find("</think>") {
                    self.inside = false;
                    let trace = self.pending[..pos].to_string();
                    self.pending = self.pending[pos + "</think>".len()..].to_string();
                    if !trace.is_empty() {
                        out.push((PieceKind::Thinking, trace));
                    }
                    continue;
                }
                let (ready, held) = split_held(&self.pending, "</think>");
                self.pending = held;
                if !ready.is_empty() {
                    out.push((PieceKind::Thinking, ready));
                }
                return out;
            }

            // After the trace everything is answer, until the end of the reply.
            let ready = std::mem::take(&mut self.pending);
            if !ready.is_empty() {
                out.push((PieceKind::Text, ready));
            }
            return out;
        }
    }

    /// Whatever is still buffered once the model stops.
    ///
    /// A held-back tail is only a marker prefix by *hope*; if generation ends
    /// it was ordinary text, so hand it to the side it was on rather than
    /// dropping the last characters of the answer.
    fn finish(&mut self) -> Vec<(PieceKind, String)> {
        let tail = std::mem::take(&mut self.pending);
        if tail.is_empty() {
            return Vec::new();
        }
        let kind = if self.inside {
            PieceKind::Thinking
        } else {
            PieceKind::Text
        };
        vec![(kind, tail)]
    }
}

/// Split `buffer` into text that is safe to emit and a tail that may still
/// complete `marker`.
fn split_held(buffer: &str, marker: &str) -> (String, String) {
    let held = (1..marker.len())
        .filter(|&n| n <= buffer.len())
        .rev()
        .find(|&n| {
            let start = buffer.len() - n;
            buffer.is_char_boundary(start) && marker.starts_with(&buffer[start..])
        })
        .unwrap_or(0);
    let cut = buffer.len() - held;
    (buffer[..cut].to_string(), buffer[cut..].to_string())
}

/// Threads to use when the spec does not say.
///
/// Generation saturates the cores it is given, so asking for every logical core
/// on a desktop competes with the UI process. Half of them keeps the router
/// responsive without giving up much throughput.
fn default_thread_count() -> i32 {
    let logical = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    ((logical / 2).max(2)).min(16) as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message::{ContentPart, Message};
    use std::path::Path;

    fn user_message(text: &str) -> Message {
        let mut message = Message::new(Role::User);
        message.parts.push(ContentPart::Text {
            text: text.to_string(),
        });
        message
    }

    #[test]
    fn non_local_spec_yields_none() {
        let spec = serde_json::json!({ "kind": "openai", "model": "gpt" });
        assert!(from_spec(&spec).is_none());
    }

    #[test]
    fn local_spec_kind_builds_a_backend() {
        let spec = serde_json::json!({ "kind": "local" });
        assert!(from_spec(&spec).is_some());
    }

    #[test]
    fn api_style_local_alias_builds_a_backend() {
        let spec = serde_json::json!({ "apiStyle": "local" });
        assert!(from_spec(&spec).is_some());
    }

    #[test]
    fn config_defaults_to_bundled_paths() {
        let config = LocalInferenceBackend::config_from_spec(&serde_json::json!({}));
        assert_eq!(config.model, DEFAULT_LOCAL_MODEL);
        assert_eq!(config.model_path, PathBuf::from(DEFAULT_GGUF_RELPATH));
        assert_eq!(config.runtime_dir, PathBuf::from(DEFAULT_RUNTIME_RELPATH));
        assert_eq!(config.max_tokens, DEFAULT_MAX_TOKENS);
    }

    #[test]
    fn config_resolves_relative_paths_against_resources_root() {
        let spec = serde_json::json!({ "resourcesRoot": "C:\\app\\resources" });
        let config = LocalInferenceBackend::config_from_spec(&spec);
        assert!(config.model_path.ends_with("Qwen3-1.7B-Q4_K_M.gguf"));
        assert!(config.model_path.starts_with("C:\\app\\resources"));
        assert!(config.runtime_dir.starts_with("C:\\app\\resources"));
    }

    #[test]
    fn config_accepts_explicit_paths() {
        let spec = serde_json::json!({
            "modelPath": "D:\\models\\m.gguf",
            "runtimeDir": "D:\\llama",
            "maxTokens": 64,
            "threads": 4,
        });
        let config = LocalInferenceBackend::config_from_spec(&spec);
        assert_eq!(config.model_path, PathBuf::from("D:\\models\\m.gguf"));
        assert_eq!(config.runtime_dir, PathBuf::from("D:\\llama"));
        assert_eq!(config.max_tokens, 64);
        assert_eq!(config.threads, Some(4));
    }

    #[test]
    fn config_clamps_absurd_values() {
        let spec = serde_json::json!({ "maxTokens": 999_999, "threads": 999 });
        let config = LocalInferenceBackend::config_from_spec(&spec);
        assert_eq!(config.max_tokens, 4096);
        assert_eq!(config.threads, Some(64));
    }

    #[test]
    fn context_clamps_to_a_usable_range() {
        let small = LocalInferenceBackend::config_from_spec(
            &serde_json::json!({ "maxContextTokens": 1 }),
        );
        assert_eq!(small.max_context_tokens, 512);

        let huge = LocalInferenceBackend::config_from_spec(
            &serde_json::json!({ "maxContextTokens": 999_999 }),
        );
        assert_eq!(huge.max_context_tokens, 32_768);
    }

    #[test]
    fn prompt_always_opens_with_the_no_think_directive() {
        let config = LocalInferenceBackend::config_from_spec(&serde_json::json!({}));
        let request = ChatRequest::new(DEFAULT_LOCAL_MODEL, vec![user_message("hello")]);
        let prompt = LocalInferenceBackend::build_prompt(&config, &request);
        // Position matters: the directive is the first thing the model reads.
        assert!(
            prompt.starts_with("<|im_start|>system\n/no_think"),
            "prompt did not lead with the directive: {prompt}"
        );
        assert!(prompt.ends_with("<|im_start|>assistant\n"));
    }

    #[test]
    fn prompt_includes_system_and_user_turns() {
        let config = LocalInferenceBackend::config_from_spec(&serde_json::json!({}));
        let mut request = ChatRequest::new(DEFAULT_LOCAL_MODEL, vec![user_message("classify this")]);
        request.system = Some("You are a router.".to_string());
        let prompt = LocalInferenceBackend::build_prompt(&config, &request);
        assert!(prompt.contains("You are a router."));
        assert!(prompt.contains("<|im_start|>user\nclassify this<|im_end|>"));
    }

    #[test]
    fn think_markers_are_split_across_tokens_and_still_filtered() {
        // This is the real tokenisation of Qwen3's markers; comparing whole
        // pieces would never match them.
        let mut filter = ThinkFilter::default();
        let pieces = [
            "\n", "<", "think", ">", "\n\n", "reasoning", "\n", "</", "think", ">", "\n\n",
            "{\"route\":\"local\"}",
        ];
        let mut text = String::new();
        let mut thinking = String::new();
        for piece in pieces {
            for (kind, chunk) in filter.push(piece) {
                match kind {
                    PieceKind::Thinking => thinking.push_str(&chunk),
                    PieceKind::Text => text.push_str(&chunk),
                }
            }
        }
        for (kind, chunk) in filter.finish() {
            match kind {
                PieceKind::Thinking => thinking.push_str(&chunk),
                PieceKind::Text => text.push_str(&chunk),
            }
        }
        assert!(!text.contains("think"), "marker leaked into the answer: {text:?}");
        assert!(
            !text.contains("reasoning"),
            "trace leaked into the answer: {text:?}"
        );
        assert_eq!(text.trim(), "{\"route\":\"local\"}");
        assert!(thinking.contains("reasoning"), "trace was lost: {thinking:?}");
    }

    #[test]
    fn answers_without_a_trace_pass_through_untouched() {
        let mut filter = ThinkFilter::default();
        let mut text = String::new();
        for piece in ["{", "\"route\"", ":", "\"local\"", "}"] {
            for (kind, chunk) in filter.push(piece) {
                assert_eq!(kind, PieceKind::Text);
                text.push_str(&chunk);
            }
        }
        assert_eq!(text, "{\"route\":\"local\"}");
    }

    #[test]
    fn missing_runtime_surfaces_a_fatal_error() {
        // Neither the runtime nor the weights exist, so the worker reports the
        // reason and the router falls back to its rules.
        let backend = LocalInferenceBackend::new(LocalInferenceConfig {
            model: DEFAULT_LOCAL_MODEL.to_string(),
            model_path: PathBuf::from("Z:\\does-not-exist\\model.gguf"),
            runtime_dir: PathBuf::from("Z:\\does-not-exist\\llama"),
            max_tokens: 8,
            temperature: 0.0,
            threads: Some(2),
            max_context_tokens: DEFAULT_CONTEXT_TOKENS,
        });
        let request = ChatRequest::new(DEFAULT_LOCAL_MODEL, vec![user_message("hi")]);
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let error = runtime
            .block_on(backend.stream(request, CancelToken::new()))
            .expect_err("a missing runtime must not answer");
        let text = error.to_string();
        assert!(
            text.contains("failed to load") || text.contains("unavailable"),
            "error should explain the engine is missing, got: {text}"
        );
    }

    /// End-to-end: real GGUF, real llama.cpp, real generation, filtered stream.
    ///
    /// Ignored by default because it needs the fetched runtime and weights:
    ///
    /// ```text
    /// scripts/fetch-llama-runtime.ps1
    /// scripts/fetch-local-model.ps1
    /// cargo test -p agent-core --lib real_model -- --ignored --nocapture
    /// ```
    ///
    /// This is the check that the router actually works: a rule-shaped prompt
    /// comes back as JSON, and the `think` trace never reaches the caller.
    #[test]
    #[ignore = "needs target/llama-runtime and the GGUF weights"]
    fn real_model_answers_a_routing_decision_without_leaking_its_trace() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .expect("workspace root")
            .to_path_buf();
        let model_path = root
            .join("target")
            .join("llama-runtime")
            .join("Qwen3-1.7B-Q4_K_M.gguf");
        let runtime_dir = root.join("target").join("llama-runtime").join("bin");
        assert!(
            model_path.is_file(),
            "missing weights at {} - run scripts/fetch-local-model.ps1",
            model_path.display()
        );

        let backend = LocalInferenceBackend::new(LocalInferenceConfig {
            model: DEFAULT_LOCAL_MODEL.to_string(),
            model_path,
            runtime_dir,
            max_tokens: 32,
            temperature: 0.0,
            threads: Some(4),
            max_context_tokens: DEFAULT_CONTEXT_TOKENS,
        });
        let mut message = Message::new(Role::User);
        message.parts.push(ContentPart::Text {
            text: "Event #1 (source: chat/feishu:dev, thread: feishu:dev#m-1): \
                   \"build is red on main\""
                .to_string(),
        });
        let mut request = ChatRequest::new(DEFAULT_LOCAL_MODEL, vec![message]);
        // The real router contract, not a paraphrase of it: the same prompt and
        // the same parser the decision path uses. A test with its own toy JSON
        // shape proves the backend can talk to the test, not to the product.
        request.system = Some(crate::super_agent::router::ROUTER_SYSTEM_PROMPT.to_string());
        request.max_output_tokens = Some(1024);

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("runtime");
        let mut stream = runtime
            .block_on(backend.stream(request, CancelToken::new()))
            .expect("the real backend must answer when the runtime is present");

        let mut text = String::new();
        let mut thinking = String::new();
        let mut finish = None;
        while let Some(event) = runtime.block_on(stream.next()) {
            match event {
                StreamEvent::TextDelta(piece) => text.push_str(&piece),
                StreamEvent::ThinkingDelta(piece) => thinking.push_str(&piece),
                StreamEvent::Finish(reason) => finish = Some(reason),
                _ => {}
            }
        }

        eprintln!("router model answer: {text:?}");
        eprintln!("router model trace:   {thinking:?}");
        // The router assembles a response only when the stream declares how it
        // ended; without this the decision is discarded as INCOMPLETE_STREAM
        // and the caller silently falls back to the rules.
        assert!(
            finish.is_some(),
            "the backend must end the stream with StreamEvent::Finish"
        );

        assert!(
            !text.contains("think"),
            "the trace marker leaked into the answer: {text:?}"
        );
        // A parrot that echoes the prompt's example JSON would pass the old
        // `contains(...)` check without deciding anything, so the answer must
        // satisfy the router's own parser — the same one the decision path uses.
        let decisions = crate::super_agent::router::parse_router_decisions(&text)
            .unwrap_or_else(|e| panic!("the answer fails the router contract ({e}): {text:?}"));
        assert!(
            !decisions.is_empty(),
            "the answer carried no decisions: {text:?}"
        );
        // The trace may be empty (Qwen3 honours /no_think often but not always);
        // what matters is that whatever it produced never reached the answer.
        assert!(
            !thinking.contains("decisions"),
            "the routing decision leaked into the trace: {thinking:?}"
        );
    }
}
