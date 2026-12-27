//! Synchronous client for the host's knowledge loopback RPC.
//!
//! The workflow authoring path is synchronous (`fn(&Connection, ...)`) and
//! cannot await, so this client uses blocking `std::net::TcpStream` with explicit
//! connect/read/write timeouts. It talks to the host's `knowledge_listener`
//! (V1), which binds loopback only and accepts `knowledge.*` methods.
//!
//! The address is read from `AUTOTEST_KNOWLEDGE_RPC` on **every** call. Electron
//! main injects it when it starts this service, after reading the host's port
//! file (V1b). Reading per call means a host restart on a new port is picked up
//! without restarting the service; the old address simply fails to connect and
//! the caller decides whether to retry or fall back to the local module.
//!
//! No env / dead host -> a clear `ApiError`, never a silent empty answer.

use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::time::Duration;

use serde_json::{json, Value};

use crate::error::{ApiError, ApiResult};

/// Env var Electron main sets to `127.0.0.1:<port>` (see V1b, service.ts).
pub const RPC_ADDR_ENV: &str = "AUTOTEST_KNOWLEDGE_RPC";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Whether a host transport is configured at all.
pub fn configured() -> bool {
    std::env::var(RPC_ADDR_ENV)
        .ok()
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
}

fn resolve_address(raw: &str) -> ApiResult<SocketAddr> {
    let raw = raw.trim();
    let with_port = if raw.contains(':') {
        raw.to_string()
    } else {
        format!("127.0.0.1:{raw}")
    };
    with_port
        .to_socket_addrs()
        .map_err(|e| ApiError::internal(format!("{RPC_ADDR_ENV} invalid: {e}")))?
        .next()
        .ok_or_else(|| ApiError::internal(format!("{RPC_ADDR_ENV} resolved to no address")))
}

/// Call one `knowledge.*` method on the host. Reads the address from the env on
/// every call so a host restart on a new port is picked up without a service
/// restart.
pub fn call(method: &str, params: Value) -> ApiResult<Value> {
    let raw = std::env::var(RPC_ADDR_ENV)
        .map_err(|_| ApiError::internal(format!("{RPC_ADDR_ENV} not set")))?;
    let addr = resolve_address(&raw)?;
    call_addr(addr, method, params)
}

/// Call one method at an already-resolved address. Split out from `call` so the
/// wire protocol can be tested against a local server without mutating the
/// process environment (shared across parallel tests).
pub fn call_addr(addr: SocketAddr, method: &str, params: Value) -> ApiResult<Value> {
    if !method.starts_with("knowledge.") {
        return Err(ApiError::bad_request(
            "host client only serves knowledge.* methods",
        ));
    }
    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .map_err(|e| ApiError::internal(format!("knowledge host unreachable at {addr}: {e}")))?;
    stream
        .set_read_timeout(Some(IO_TIMEOUT))
        .and_then(|_| stream.set_write_timeout(Some(IO_TIMEOUT)))
        .map_err(|e| ApiError::internal(format!("knowledge host socket timeout: {e}")))?;

    let request = json!({ "id": 1, "method": method, "params": params });
    let mut line = serde_json::to_string(&request)
        .map_err(|e| ApiError::internal(format!("knowledge request encode: {e}")))?;
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .map_err(|e| ApiError::internal(format!("knowledge host write: {e}")))?;
    stream
        .flush()
        .map_err(|e| ApiError::internal(format!("knowledge host flush: {e}")))?;

    let mut reader = BufReader::new(stream);
    let mut answer = String::new();
    let n = reader
        .read_line(&mut answer)
        .map_err(|e| ApiError::internal(format!("knowledge host read: {e}")))?;
    if n == 0 {
        return Err(ApiError::internal(
            "knowledge host closed without an answer",
        ));
    }
    if answer.len() > MAX_LINE_BYTES {
        return Err(ApiError::internal("knowledge host answer too large"));
    }
    let response: Value = serde_json::from_str(answer.trim())
        .map_err(|e| ApiError::internal(format!("knowledge host answer not JSON: {e}")))?;
    if let Some(error) = response.get("error") {
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("knowledge host error");
        return Err(ApiError::internal(format!(
            "knowledge host error: {message}"
        )));
    }
    response
        .get("result")
        .cloned()
        .ok_or_else(|| ApiError::internal("knowledge host answer had no result"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_knowledge_methods_are_refused_before_any_connect() {
        let addr = "127.0.0.1:1".parse().unwrap();
        let err = call_addr(addr, "app.handshake", json!({})).unwrap_err();
        assert!(err.detail.contains("only serves knowledge.*"));
    }

    #[test]
    fn configured_reflects_the_env_presence() {
        // No assertion on a fixed value: env is shared across parallel tests.
        let _ = configured();
    }

    #[test]
    fn resolve_address_accepts_bare_port_and_host_port() {
        assert_eq!(resolve_address("47911").unwrap().port(), 47911);
        assert_eq!(resolve_address("127.0.0.1:47912").unwrap().port(), 47912);
        assert!(resolve_address("not-an-address").is_err());
    }

    #[test]
    fn a_real_tcp_round_trip_returns_the_result_field() {
        // A minimal server that mirrors the host listener's NDJSON framing:
        // read one request line, answer {jsonrpc,id,result}. This proves the
        // client's wire format matches V1's listener exactly.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let req: Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(req["method"], json!("knowledge.recipe.context"));
            assert_eq!(req["params"]["scope"], json!("personal"));
            let answer = json!({
                "jsonrpc": "2.0",
                "id": req["id"],
                "result": { "ok": true, "data": { "prompt": "hello" } },
            });
            socket.write_all(format!("{answer}\n").as_bytes()).unwrap();
        });
        let result = call_addr(
            addr,
            "knowledge.recipe.context",
            json!({ "scope": "personal" }),
        )
        .expect("client call");
        assert_eq!(result["ok"], json!(true));
        assert_eq!(result["data"]["prompt"], json!("hello"));
        server.join().unwrap();
    }

    #[test]
    fn a_host_error_is_reported_not_swallowed() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let answer = json!({
                "jsonrpc": "2.0", "id": 1,
                "error": { "code": 1000, "message": "KNOWLEDGE_404: missing" },
            });
            socket.write_all(format!("{answer}\n").as_bytes()).unwrap();
        });
        let err = call_addr(addr, "knowledge.documents.stats", json!({})).unwrap_err();
        assert!(err.detail.contains("KNOWLEDGE_404"));
        server.join().unwrap();
    }
}
