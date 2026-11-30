//! Side questions: an answer that never becomes part of the conversation.
//!
//! Every agent that people leave open for hours grows the same need — "what did
//! we decide about the cache?", "summarise where we are" — and answering it in
//! the main thread costs the next turn its whole context budget, forever, because
//! the question and its answer are now part of the transcript the model re-reads.
//!
//! So this builds a *separate* request: the tail of the conversation, one
//! instruction, no tools, and an answer that the caller shows and throws away.
//! Two rules keep it honest:
//!
//! * **No tools.** The request carries none, so a side question cannot edit a
//!   file, run a command, or start a turn. It is a question, not a shortcut.
//! * **Only the words that were spoken.** Tool rows are dropped rather than
//!   replayed: a `Read` result is half a pair whose call may sit outside the
//!   tail window, and a provider rejects a tool message with no call far more
//!   often than a person notices missing output.

use crate::message::{Message, Role};
use crate::provider::ChatRequest;

/// How much of the conversation a side question sees. The tail is where the
/// subject is; the head is usually the setup for work that is already done.
pub const SIDE_QUESTION_MAX_MESSAGES: usize = 12;

/// A side answer is read once, so it is bounded the way a summary is.
pub const SIDE_QUESTION_MAX_OUTPUT_TOKENS: u32 = 700;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SideQuestionKind {
    /// The user's own question, answered from the conversation.
    Question,
    /// "Where are we": what was asked, what is done, what is left.
    Recap,
}

impl SideQuestionKind {
    pub fn parse(value: &str) -> Self {
        if value.trim().eq_ignore_ascii_case("recap") {
            Self::Recap
        } else {
            Self::Question
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Question => "question",
            Self::Recap => "recap",
        }
    }

    /// What the model is asked to do with the conversation it is given.
    pub fn instruction(&self) -> &'static str {
        match self {
            Self::Question => {
                "Answer the question below using the conversation so far as context. Do not use \
tools, do not change anything, and do not ask a follow-up question. Answer in at most six \
sentences; be concrete."
            }
            Self::Recap => {
                "In at most three sentences, say what the user asked for, what has been done, and \
what is still open. Use the conversation so far and nothing else. No tools, no preamble."
            }
        }
    }
}

/// The words a side question may see: the last few spoken messages, in order.
pub fn spoken_tail(messages: &[Message], limit: usize) -> Vec<Message> {
    let mut kept: Vec<Message> = messages
        .iter()
        .filter(|message| matches!(message.role, Role::User | Role::Assistant))
        .filter(|message| !message.text().trim().is_empty())
        .cloned()
        .collect();
    let limit = limit.max(1);
    if kept.len() > limit {
        kept.drain(..kept.len() - limit);
    }
    kept
}

/// One request: the conversation tail, then the instruction and the question.
///
/// The instruction and the question are one user message so a provider that
/// merges consecutive user turns cannot separate the rule from the question.
pub fn build_request(
    kind: SideQuestionKind,
    question: &str,
    messages: &[Message],
    model: impl Into<String>,
) -> ChatRequest {
    let mut body = spoken_tail(messages, SIDE_QUESTION_MAX_MESSAGES);
    let text = match kind {
        SideQuestionKind::Question => {
            format!("{}\n\nQuestion: {}", kind.instruction(), question.trim())
        }
        // A recap carries no question of its own; the instruction is the ask.
        SideQuestionKind::Recap => kind.instruction().to_string(),
    };
    body.push(Message::user_text(text));
    let mut request = ChatRequest::new(model, body);
    request.max_output_tokens = Some(SIDE_QUESTION_MAX_OUTPUT_TOKENS);
    request
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::message::{ContentPart, ToolCall, ToolResult};

    fn user(text: &str) -> Message {
        Message::user_text(text)
    }

    fn assistant(text: &str) -> Message {
        let mut message = Message::new(Role::Assistant);
        message.parts.push(ContentPart::Text { text: text.into() });
        message
    }

    fn tool_row() -> Message {
        Message::tool_result(ToolResult {
            call_id: "call_1".into(),
            name: "Read".into(),
            content: "file body".into(),
            is_error: false,
            truncated: false,
        })
    }

    fn calling_assistant() -> Message {
        let mut message = Message::new(Role::Assistant);
        message.push_tool_call(ToolCall {
            id: "call_1".into(),
            name: "Read".into(),
            arguments: serde_json::json!({"path": "a.rs"}),
            raw_arguments: None,
        });
        message
    }

    #[test]
    fn the_tail_keeps_the_words_and_drops_the_tool_rows() {
        let messages = vec![
            user("first"),
            calling_assistant(),
            tool_row(),
            assistant("done"),
        ];
        let tail = spoken_tail(&messages, 12);
        assert_eq!(tail.len(), 2, "tool call and tool result are not words");
        assert_eq!(tail[0].text(), "first");
        assert_eq!(tail[1].text(), "done");
    }

    #[test]
    fn the_window_keeps_the_newest_messages() {
        let messages: Vec<Message> = (0..20).map(|index| user(&format!("m{index}"))).collect();
        let tail = spoken_tail(&messages, 3);
        assert_eq!(tail.len(), 3);
        assert_eq!(tail[2].text(), "m19");
        assert_eq!(tail[0].text(), "m17");
    }

    #[test]
    fn an_empty_history_is_not_an_error() {
        assert!(spoken_tail(&[], 12).is_empty());
        let request = build_request(SideQuestionKind::Question, "what now?", &[], "m");
        assert_eq!(request.messages.len(), 1, "just the question");
    }

    #[test]
    fn a_question_carries_no_tools_and_a_bounded_answer() {
        let request = build_request(
            SideQuestionKind::Question,
            "why did the build fail?",
            &[user("fix the build")],
            "small",
        );
        assert!(request.tools.is_empty(), "a side question cannot act");
        assert_eq!(
            request.max_output_tokens,
            Some(SIDE_QUESTION_MAX_OUTPUT_TOKENS)
        );
        assert_eq!(request.model, "small");
        let last = request.messages.last().unwrap().text();
        assert!(last.contains("Do not use tools"), "{last}");
        assert!(last.contains("why did the build fail?"), "{last}");
    }

    #[test]
    fn a_recap_asks_its_own_question() {
        let request = build_request(SideQuestionKind::Recap, "", &[user("ship it")], "small");
        let last = request.messages.last().unwrap().text();
        assert!(last.contains("what the user asked for"), "{last}");
        assert!(
            !last.contains("Question:"),
            "a recap has no question of its own"
        );
    }

    #[test]
    fn the_instruction_and_the_question_stay_one_message() {
        let request = build_request(SideQuestionKind::Question, "and then?", &[], "m");
        assert_eq!(request.messages.len(), 1);
        assert_eq!(request.messages[0].role, Role::User);
    }
}
