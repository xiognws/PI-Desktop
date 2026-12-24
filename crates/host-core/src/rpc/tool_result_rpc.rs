use serde_json::Value;

use crate::db::Database;
use crate::rpc::{rpc_err, JsonRpcError};
use crate::tool_result_readback::{read_tool_result, ReadbackError};

/// `session.readToolResult` RPC handler: validates the session and call ids,
/// resolves the page from the canonical transcript, and maps each failure to
/// the model-visible reason it stood for.
pub(crate) fn handle(db: &Database, params: &Value) -> Result<Value, JsonRpcError> {
    let session_id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if session_id.is_empty() {
        return Err(rpc_err(
            1002,
            "sessionId is required: pass the session this call belongs to",
            "INVALID_ARGUMENT",
        ));
    }
    let call_id = params
        .get("callId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if call_id.is_empty() {
        return Err(rpc_err(
            1002,
            "callId is required: use the id named in the elided or bounded tool output",
            "INVALID_ARGUMENT",
        ));
    }
    let offset = params.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(0) as usize;
    let page = read_tool_result(db, session_id, call_id, offset, limit).map_err(|error| {
        let kind = match &error {
            ReadbackError::SessionNotFound => "SESSION_NOT_FOUND",
            ReadbackError::CallNotFound => "CALL_NOT_FOUND",
            ReadbackError::CallHasNoResult { .. } => "CALL_HAS_NO_RESULT",
            ReadbackError::OffsetPastEnd { .. } => "OFFSET_PAST_END",
            ReadbackError::Store(_) => "READBACK_UNAVAILABLE",
        };
        let code = if matches!(error, ReadbackError::Store(_)) {
            1000
        } else if matches!(error, ReadbackError::SessionNotFound) {
            1007
        } else {
            1002
        };
        rpc_err(code, error.to_string(), kind)
    })?;
    serde_json::to_value(page).map_err(|error| rpc_err(1000, error.to_string(), "INTERNAL"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions;
    use serde_json::json;
    use uuid::Uuid;

    fn test_db() -> Database {
        let dir = std::env::temp_dir().join(format!("pi-readback-rpc-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Database::open_in_dir(&dir).unwrap()
    }

    fn seed(db: &Database, call_id: &str, body: &str) -> String {
        let session = sessions::create_session(db, None, None, None, None, None).unwrap();
        let message: sessions::UiMessage = serde_json::from_value(json!({
            "id": format!("m-{call_id}"),
            "role": "tool",
            "content": "",
            "createdAt": "2025-05-01T00:00:00Z",
            "toolName": "Bash",
            "toolCallId": call_id,
            "toolStatus": "success",
            "toolResult": { "content": [{ "type": "text", "text": body }], "details": {} },
        }))
        .unwrap();
        sessions::append_message(db, &session.id, &message, None).unwrap();
        session.id
    }

    fn error_code(error: &JsonRpcError) -> &str {
        error.data.as_ref().unwrap()["errorCode"].as_str().unwrap()
    }

    #[test]
    fn returns_a_camel_case_page_from_the_session_transcript() {
        let db = test_db();
        let session_id = seed(&db, "call-1", "0123456789");
        let page = handle(
            &db,
            &json!({ "sessionId": session_id, "callId": "call-1", "offset": 2, "limit": 4 }),
        )
        .unwrap();
        assert_eq!(page["callId"], "call-1");
        assert_eq!(page["toolName"], "Bash");
        assert_eq!(page["status"], "success");
        assert_eq!(page["chars"], 10);
        assert_eq!(page["offset"], 2);
        assert_eq!(page["nextOffset"], 6);
        assert_eq!(page["truncated"], true);
        assert_eq!(page["text"], "2345");
    }

    #[test]
    fn maps_each_readback_failure_to_its_documented_rpc_code() {
        let db = test_db();
        let session_id = seed(&db, "call-1", "short");

        let unknown_session =
            handle(&db, &json!({ "sessionId": "missing", "callId": "call-1" })).unwrap_err();
        assert_eq!(unknown_session.code, 1007);
        assert_eq!(error_code(&unknown_session), "SESSION_NOT_FOUND");

        let unknown_call = handle(
            &db,
            &json!({ "sessionId": session_id, "callId": "made-up" }),
        )
        .unwrap_err();
        assert_eq!(unknown_call.code, 1002);
        assert_eq!(error_code(&unknown_call), "CALL_NOT_FOUND");

        let past_end = handle(
            &db,
            &json!({ "sessionId": session_id, "callId": "call-1", "offset": 99 }),
        )
        .unwrap_err();
        assert_eq!(past_end.code, 1002);
        assert_eq!(error_code(&past_end), "OFFSET_PAST_END");
    }

    #[test]
    fn rejects_missing_arguments_before_touching_the_store() {
        let db = test_db();
        for params in [
            json!({ "callId": "call-1" }),
            json!({ "sessionId": "session-1" }),
        ] {
            let error = handle(&db, &params).unwrap_err();
            assert_eq!(error.code, 1002);
            assert_eq!(error_code(&error), "INVALID_ARGUMENT");
        }
    }
}
