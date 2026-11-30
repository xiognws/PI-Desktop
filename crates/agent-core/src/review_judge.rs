//! The judge that asks the session's own provider.
//!
//! The reviewer's prompt is fixed and short (`reviewer::build_prompt`); this is
//! only the transport for it. Three properties matter and are all deliberate:
//!
//! * **Bounded.** A judgement is worth eight seconds and thirty-two tokens. A
//!   reviewer that can spend a turn's budget on deciding whether to spend a turn
//!   is a worse deal than asking the person.
//! * **Silent on failure.** Any provider error, timeout or empty answer is
//!   `None`, which the reviewer maps to `Unsure` — the refusal the session would
//!   have had without any of this machinery.
//! * **Session-scoped.** It reuses the provider the session already runs on: no
//!   second credential, no second policy, and no way for a review to reach a
//!   model the user did not enable.

use std::sync::Arc;
use std::time::Duration;

use crate::cancel::CancelToken;
use crate::message::Message;
use crate::provider::{BoxFuture, ChatRequest, Provider};
use crate::reviewer::Judge;

/// A judgement longer than this is not a judgement, it is a stall.
pub const JUDGE_TIMEOUT: Duration = Duration::from_secs(8);

/// The answer is one word plus an optional sentence.
pub const JUDGE_MAX_OUTPUT_TOKENS: u32 = 64;

pub struct ProviderJudge {
    provider: Arc<dyn Provider>,
    model: String,
    label: String,
}

impl ProviderJudge {
    pub fn new(provider: Arc<dyn Provider>, model: impl Into<String>) -> Self {
        let model = model.into();
        let label = format!("provider:{model}");
        Self {
            provider,
            model,
            label,
        }
    }

    /// The request the judge sends. Kept separate so a test can assert its shape
    /// without standing up a provider.
    pub fn request(&self, prompt: &str) -> ChatRequest {
        let mut request = ChatRequest::new(self.model.clone(), vec![Message::user_text(prompt)]);
        request.max_output_tokens = Some(JUDGE_MAX_OUTPUT_TOKENS);
        request.temperature = Some(0.0);
        request
    }
}

impl Judge for ProviderJudge {
    fn name(&self) -> &str {
        &self.label
    }

    fn judge<'a>(&'a self, prompt: &'a str) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            let request = self.request(prompt);
            let started = self.provider.stream(request, CancelToken::new());
            let stream = tokio::time::timeout(JUDGE_TIMEOUT, started)
                .await
                .ok()?
                .ok()?;
            let assembled = tokio::time::timeout(JUDGE_TIMEOUT, stream.collect())
                .await
                .ok()?
                .ok()?;
            let text = assembled.message.text();
            (!text.trim().is_empty()).then_some(text)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::StreamEvent;

    fn judge_with(events: Vec<StreamEvent>) -> ProviderJudge {
        let provider = crate::provider::scripted::ScriptedProvider::new(vec![events]);
        ProviderJudge::new(Arc::new(provider), "small-model")
    }

    #[tokio::test]
    async fn the_answer_is_the_providers_text() {
        let judge = judge_with(vec![
            StreamEvent::TextDelta("allow".into()),
            StreamEvent::Finish(crate::message::StopReason::EndTurn),
        ]);
        assert_eq!(judge.judge("may it run?").await.as_deref(), Some("allow"));
    }

    #[tokio::test]
    async fn an_empty_answer_is_no_answer() {
        let judge = judge_with(vec![StreamEvent::Finish(
            crate::message::StopReason::EndTurn,
        )]);
        assert_eq!(judge.judge("may it run?").await, None);
    }

    #[tokio::test]
    async fn a_failing_provider_is_no_answer_rather_than_an_allow() {
        let provider =
            crate::provider::scripted::ScriptedProvider::new(Vec::<Vec<StreamEvent>>::new());
        let judge = ProviderJudge::new(Arc::new(provider), "small-model");
        assert_eq!(judge.judge("may it run?").await, None);
    }

    #[test]
    fn the_request_is_tiny_and_has_no_tools() {
        let judge = judge_with(Vec::new());
        let request = judge.request("may it run?");
        assert_eq!(request.model, "small-model");
        assert_eq!(request.max_output_tokens, Some(JUDGE_MAX_OUTPUT_TOKENS));
        assert!(
            request.tools.is_empty(),
            "a judge that can call tools is a loop"
        );
        assert_eq!(request.messages.len(), 1);
    }
}
