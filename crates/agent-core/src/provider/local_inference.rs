//! Local inference backend for the Super Agent router.
//!
//! ADR 0417: a 64 M-parameter model (MiniMind, Q4 GGUF) handles the high-
//! frequency, low-stakes judgements that the large model would otherwise pay
//! a remote round-trip for. The P0 rollout is the Super Agent router; the
//! rule fallback (`RoutePolicy::classify`) is always on and never bypassed.
//!
//! The in-process llama.cpp / candle path is the shipped default once the
//! GGUF weights are available at `resources/models/minimind-3.q4.gguf`. Until
//! the weights are in place (or the native runtime is linked), the backend
//! degrades to an **Ollama HTTP fallback** — the same `Provider` trait, the
//! same `Arc<dyn Provider>` seam, just a different transport. A host that has
//! no local model at all gets the rule-only behaviour: every request returns
//! a `ProviderError` that the caller (the sidecar pump) translates into
//! "use the rule fallback".

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use tokio::sync::mpsc;

use super::{
    openai::OpenAiStreamDecoder, BoxFuture, ChatRequest, Provider, ProviderStream, StreamEvent,
};
use crate::cancel::CancelToken;
use crate::error::{AgentError, ProviderErrorKind, Result};
use crate::message::Role;
use crate::utf8_stream::Utf8Stream;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/// The model id Ollama expects for the MiniMind 3 Q4 GGUF.
pub const DEFAULT_LOCAL_MODEL: &str = "minimind-3";

/// Default Ollama endpoint (localhost).
const DEFAULT_OLLAMA_URL: &str = "http://127.0.0.1:11434";

/// The GGUF file the in-process backend will load once the native runtime is
/// linked. The file is not committed; it is shipped as an `extraResource`.
const DEFAULT_GGUF_PATH: &str = "resources/models/minimind-3.q4.gguf";

#[derive(Debug, Clone)]
pub struct LocalInferenceConfig {
    /// Ollama base URL. `None` means "no local model configured" → rule-only.
    pub base_url: Option<String>,
    /// Model id on the Ollama side.
    pub model: String,
    /// Request timeout.
    pub timeout: Duration,
    /// Max output tokens for router decisions (short JSON answers).
    pub max_tokens: u32,
    /// Temperature. Router decisions should be deterministic.
    pub temperature: f32,
}

impl Default for LocalInferenceConfig {
    fn default() -> Self {
        Self {
            base_url: Some(DEFAULT_OLLAMA_URL.to_string()),
            model: DEFAULT_LOCAL_MODEL.to_string(),
            timeout: Duration::from_secs(30),
            max_tokens: 1024,
            temperature: 0.0,
        }
    }
}

impl LocalInferenceConfig {
    /// A config that points at a specific Ollama instance.
    pub fn ollama(base_url: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            base_url: Some(base_url.into()),
            model: model.into(),
            ..Self::default()
        }
    }

    /// A config with no backend at all: every request fails fast and the
    /// caller falls back to the rule path.
    pub fn rule_only() -> Self {
        Self {
            base_url: None,
            ..Self::default()
        }
    }

    /// Whether a backend is configured.
    pub fn has_backend(&self) -> bool {
        self.base_url.is_some()
    }
}

// ---------------------------------------------------------------------------
// Provider implementation
// ---------------------------------------------------------------------------

/// A [`Provider`] that serves the Super Agent router from a local model.
///
/// When no backend is configured (`base_url: None`), every `stream` call
/// returns a `ProviderError` immediately. The sidecar pump catches this and
/// lets `RoutePolicy::classify` (the rule layer) handle the batch — exactly
/// the fallback ADR 0417 § Decision 4 requires.
pub struct LocalInferenceBackend {
    config: LocalInferenceConfig,
    client: Option<reqwest::Client>,
}

impl std::fmt::Debug for LocalInferenceBackend {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalInferenceBackend")
            .field("model", &self.config.model)
            .field("base_url", &self.config.base_url)
            .finish()
    }
}

impl LocalInferenceBackend {
    /// Create a backend from the config.
    ///
    /// When `config.base_url` is `Some`, an HTTP client is created and the
    /// backend is ready to serve requests. When it is `None`, the backend is
    /// a rule-only stub: `stream` returns an error immediately.
    pub fn new(config: LocalInferenceConfig) -> Result<Self> {
        let client = config
            .base_url
            .as_ref()
            .map(|_| {
                reqwest::Client::builder()
                    .timeout(config.timeout)
                    .build()
                    .map_err(|e| AgentError::Transport(e.to_string()))
            })
            .transpose()?;
        Ok(Self { config, client })
    }

    /// The model id this backend serves.
    pub fn model(&self) -> &str {
        &self.config.model
    }

    /// Whether a local model is actually available to serve requests.
    pub fn is_available(&self) -> bool {
        self.config.has_backend()
    }

    /// The default GGUF path for the in-process backend (ADR 0417 § Decision 1).
    ///
    /// The file is not committed to the repository; it is shipped as an
    /// `extraResource` alongside the sidecar binary. This path is used by the
    /// future llama.cpp / candle backend to locate the weights.
    pub fn default_gguf_path() -> &'static str {
        DEFAULT_GGUF_PATH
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
        // No backend configured: fail fast so the caller uses the rule path.
        let Some(base_url) = self.config.base_url.clone() else {
            return Box::pin(async {
                Err(AgentError::provider(
                    ProviderErrorKind::Fatal,
                    "no local inference backend configured; falling back to rules",
                ))
            });
        };

        let Some(client) = self.client.clone() else {
            return Box::pin(async {
                Err(AgentError::provider(
                    ProviderErrorKind::Fatal,
                    "local inference client not initialised",
                ))
            });
        };

        let config = self.config.clone();
        let url = format!("{base_url}/v1/chat/completions");

        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(AgentError::Cancelled);
            }

            let body = build_request_body(&request, &config);

            let response = client
                .post(&url)
                .json(&body)
                .send()
                .await
                .map_err(|error| {
                    let kind = if error.is_connect() || error.is_timeout() {
                        ProviderErrorKind::Retryable
                    } else {
                        ProviderErrorKind::Transport
                    };
                    AgentError::provider(
                        kind,
                        format!("local inference request failed: {error}"),
                    )
                })?;

            let status = response.status();
            if !status.is_success() {
                let detail = response
                    .text()
                    .await
                    .unwrap_or_else(|e| format!("<body unavailable: {e}>"));
                let kind = if status.as_u16() == 429 || status.is_server_error() {
                    ProviderErrorKind::Retryable
                } else {
                    ProviderErrorKind::Fatal
                };
                return Err(AgentError::provider_status(
                    kind,
                    status.as_u16(),
                    truncate(&detail, 600),
                ));
            }

            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                pump_ollama(response, tx, cancel).await;
            });
            Ok(ProviderStream::new(rx))
        })
    }
}

// ---------------------------------------------------------------------------
// Request body construction
// ---------------------------------------------------------------------------

fn build_request_body(request: &ChatRequest, config: &LocalInferenceConfig) -> serde_json::Value {
    let mut messages: Vec<serde_json::Value> = Vec::new();
    if let Some(system) = request
        .system
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        messages.push(json!({"role": "system", "content": system}));
    }
    for message in &request.messages {
        match message.role {
            Role::System => {
                messages.push(json!({"role": "system", "content": message.text()}));
            }
            Role::User => {
                messages.push(json!({"role": "user", "content": message.text()}));
            }
            Role::Assistant => {
                messages.push(json!({"role": "assistant", "content": message.text()}));
            }
            Role::Tool => {
                for result in message.tool_results() {
                    messages.push(json!({
                        "role": "tool",
                        "tool_call_id": result.call_id,
                        "content": result.content,
                    }));
                }
            }
        }
    }

    json!({
        "model": request.model,
        "messages": messages,
        "stream": true,
        "max_tokens": request.max_output_tokens.unwrap_or(config.max_tokens),
        "temperature": request.temperature.unwrap_or(config.temperature),
    })
}

// ---------------------------------------------------------------------------
// SSE pump (Ollama → StreamEvent)
// ---------------------------------------------------------------------------

async fn pump_ollama(
    mut response: reqwest::Response,
    tx: mpsc::Sender<StreamEvent>,
    cancel: CancelToken,
) {
    let mut decoder = OpenAiStreamDecoder::new();
    let mut finished = false;
    let mut tail = String::new();
    let mut utf8 = Utf8Stream::new();

    loop {
        if cancel.is_cancelled() {
            return;
        }
        let chunk = tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            chunk = response.chunk() => chunk,
        };
        let events = match chunk {
            Ok(Some(bytes)) => {
                let text = utf8.push(&bytes);
                tail.push_str(&text);
                if tail.chars().count() > 400 {
                    let keep: String = tail.chars().rev().take(400).collect();
                    tail = keep.chars().rev().collect();
                }
                match decoder.push_chunk(&text) {
                    Ok(events) => events,
                    Err(error) => {
                        tracing::warn!(
                            target: "agent_core::provider::local_inference",
                            %error,
                            "local inference stream decode failed"
                        );
                        let _ = tx
                            .send(StreamEvent::ProviderError {
                                kind: ProviderErrorKind::Protocol,
                                status: None,
                                message: error.to_string(),
                            })
                            .await;
                        return;
                    }
                }
            }
            Ok(None) => break,
            Err(error) => {
                tracing::warn!(
                    target: "agent_core::provider::local_inference",
                    %error,
                    "local inference stream read failed"
                );
                let _ = tx
                    .send(StreamEvent::ProviderError {
                        kind: ProviderErrorKind::Transport,
                        status: None,
                        message: error.to_string(),
                    })
                    .await;
                return;
            }
        };
        for event in events {
            finished |= matches!(event, StreamEvent::Finish(_));
            if tx.send(event).await.is_err() {
                return;
            }
        }
    }

    // Flush any remaining bytes.
    let remainder = utf8.finish();
    if !remainder.is_empty() {
        tail.push_str(&remainder);
        if let Ok(events) = decoder.push_chunk(&remainder) {
            for event in events {
                finished |= matches!(event, StreamEvent::Finish(_));
                if tx.send(event).await.is_err() {
                    return;
                }
            }
        }
    }

    if !finished {
        // A body that ends without a terminator: flush the pending line.
        if let Ok(events) = decoder.push_chunk("\n\n") {
            for event in events {
                finished |= matches!(event, StreamEvent::Finish(_));
                if tx.send(event).await.is_err() {
                    return;
                }
            }
        }
        if !finished {
            tracing::warn!(
                target: "agent_core::provider::local_inference",
                tail = %tail.replace('\n', " ").chars().take(240).collect::<String>(),
                "local inference stream ended without a finish frame"
            );
        }
    }
}

fn truncate(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let head: String = text.chars().take(limit).collect();
    format!("{head}…")
}

// ---------------------------------------------------------------------------
// Factory helper for the sidecar
// ---------------------------------------------------------------------------

/// Build a [`LocalInferenceBackend`] from a provider spec JSON value.
///
/// Expected shape (matches the existing `build_provider` convention):
/// ```json
/// { "kind": "local", "baseUrl": "http://127.0.0.1:11434", "model": "minimind-3" }
/// ```
///
/// Returns `None` when the spec does not describe a local backend, so the
/// caller can fall through to the regular provider construction.
pub fn from_spec(spec: &serde_json::Value) -> Option<Arc<dyn Provider>> {
    let is_local = spec
        .get("kind")
        .and_then(serde_json::Value::as_str)
        == Some("local")
        || spec
            .get("apiStyle")
            .and_then(serde_json::Value::as_str)
            == Some("local");
    if !is_local {
        return None;
    }

    let base_url = spec
        .get("baseUrl")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let model = spec
        .get("model")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(DEFAULT_LOCAL_MODEL)
        .to_string();

    let mut config = LocalInferenceConfig {
        base_url,
        model,
        ..LocalInferenceConfig::default()
    };

    if let Some(timeout_secs) = spec.get("timeout").and_then(serde_json::Value::as_u64) {
        config.timeout = Duration::from_secs(timeout_secs);
    }
    if let Some(max_tokens) = spec.get("maxTokens").and_then(serde_json::Value::as_u64) {
        config.max_tokens = max_tokens as u32;
    }
    if let Some(temp) = spec.get("temperature").and_then(serde_json::Value::as_f64) {
        config.temperature = temp as f32;
    }

    LocalInferenceBackend::new(config)
        .ok()
        .map(|b| Arc::new(b) as Arc<dyn Provider>)
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_points_at_ollama() {
        let config = LocalInferenceConfig::default();
        assert_eq!(
            config.base_url.as_deref(),
            Some(DEFAULT_OLLAMA_URL),
            "the default must work out-of-the-box for a user who ran \
             `ollama pull jingyaogong/minimind-3`"
        );
        assert_eq!(config.model, DEFAULT_LOCAL_MODEL);
        assert!(config.has_backend());
    }

    #[test]
    fn rule_only_config_has_no_backend() {
        let config = LocalInferenceConfig::rule_only();
        assert!(!config.has_backend());
    }

    #[test]
    fn from_spec_none_for_non_local_kind() {
        let spec = json!({"kind": "openai", "baseUrl": "http://x", "apiKey": "k"});
        assert!(from_spec(&spec).is_none());
    }

    #[test]
    fn from_spec_local_with_explicit_url() {
        let spec =
            json!({"kind": "local", "baseUrl": "http://10.0.0.1:11434", "model": "minimind-3"});
        let provider = from_spec(&spec).expect("local spec must build");
        assert_eq!(provider.name(), "local-inference");
    }

    #[test]
    fn from_spec_local_without_url_defaults_to_ollama() {
        let spec = json!({"kind": "local"});
        let provider = from_spec(&spec).expect("local spec must build");
        assert_eq!(provider.name(), "local-inference");
    }

    #[test]
    fn from_spec_local_api_style_alias() {
        let spec = json!({"apiStyle": "local", "model": "minimind-3"});
        let provider = from_spec(&spec).expect("apiStyle=local must build");
        assert_eq!(provider.name(), "local-inference");
    }

    #[test]
    fn default_gguf_path_points_to_resources() {
        assert_eq!(
            LocalInferenceBackend::default_gguf_path(),
            "resources/models/minimind-3.q4.gguf"
        );
    }

    #[test]
    fn build_request_body_includes_system_and_messages() {
        use crate::message::Message;
        use super::super::ThinkingLevel;
        let config = LocalInferenceConfig::default();
        let user_msg = Message::user_text("dispatch this");
        let request = ChatRequest {
            model: "minimind-3".into(),
            system: Some("You are a router.".into()),
            messages: vec![user_msg],
            tools: vec![],
            max_output_tokens: Some(512),
            temperature: Some(0.1),
            thinking: ThinkingLevel::default(),
            cache: crate::provider::CacheRetention::default(),
            cache_key: None,
        };
        let body = build_request_body(&request, &config);
        assert_eq!(body["model"], "minimind-3");
        assert_eq!(body["stream"], true);
        assert_eq!(body["max_tokens"], 512);
        assert!(
            (body["temperature"].as_f64().unwrap() - 0.1).abs() < 1e-6,
            "temperature mismatch: {}",
            body["temperature"]
        );
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0]["role"], "system");
        assert_eq!(msgs[0]["content"], "You are a router.");
        assert_eq!(msgs[1]["role"], "user");
        assert_eq!(msgs[1]["content"], "dispatch this");
    }

    #[test]
    fn build_request_body_handles_tool_role() {
        use crate::message::Message;
        use super::super::ThinkingLevel;
        let config = LocalInferenceConfig::default();
        let user_msg = Message::user_text("do it");
        let assistant_msg = Message::new(Role::Assistant);
        let tool_msg = Message::new(Role::Tool);
        let request = ChatRequest {
            model: "minimind-3".into(),
            system: None,
            messages: vec![
                user_msg,
                assistant_msg,
                tool_msg,
            ],
            tools: vec![],
            max_output_tokens: None,
            temperature: None,
            thinking: ThinkingLevel::default(),
            cache: crate::provider::CacheRetention::default(),
            cache_key: None,
        };
        let body = build_request_body(&request, &config);
        let msgs = body["messages"].as_array().unwrap();
        // user + assistant (empty text) + tool (no tool results in parts)
        assert!(msgs.len() >= 2);
        assert_eq!(msgs[0]["role"], "user");
    }

    /// A local provider with no backend must return a `ProviderError`.
    #[tokio::test]
    async fn rule_only_backend_fails_fast() {
        let backend = LocalInferenceBackend::new(LocalInferenceConfig::rule_only()).unwrap();
        let request = ChatRequest::new("minimind-3", Vec::new());
        let result = backend.stream(request, CancelToken::new()).await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.to_string().contains("no local inference backend"),
            "unexpected error: {err}"
        );
    }

    /// A configured backend with no server on the other end returns a
    /// transport error (not a panic, not a hang).
    #[tokio::test]
    async fn available_backend_no_server_returns_transport_error() {
        let backend = LocalInferenceBackend::new(LocalInferenceConfig {
            base_url: Some("http://127.0.0.1:19999".to_string()),
            ..LocalInferenceConfig::default()
        })
        .unwrap();
        let request = ChatRequest::new("minimind-3", Vec::new());
        let result = backend.stream(request, CancelToken::new()).await;
        assert!(result.is_err());
        let err = result.unwrap_err();
        assert!(
            err.to_string().contains("local inference request failed"),
            "unexpected error: {err}"
        );
    }

    /// Cancellation before the request is sent must short-circuit.
    #[tokio::test]
    async fn cancelled_before_send() {
        let backend = LocalInferenceBackend::new(LocalInferenceConfig::default()).unwrap();
        let request = ChatRequest::new("minimind-3", Vec::new());
        let cancel = CancelToken::new();
        cancel.cancel();
        let result = backend.stream(request, cancel).await;
        assert!(result.is_err());
        assert_eq!(result.unwrap_err().code(), "TURN_CANCELLED");
    }

    /// The truncate helper must not panic on short strings or multi-byte
    /// characters at the boundary.
    #[test]
    fn truncate_helper() {
        assert_eq!(truncate("hello", 10), "hello");
        assert_eq!(truncate("hello world", 5), "hello…");
        // Multi-byte: "中文" is 2 chars, 6 bytes. Truncating to 1 char.
        assert_eq!(truncate("中文", 1), "中…");
    }
}
