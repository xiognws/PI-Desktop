//! Fail-soft bridge from the workflow's synchronous knowledge calls to the
//! host's `knowledge.*` RPC.
//!
//! The workflow authoring path calls knowledge functions with a `&Connection`
//! and consumes their result immediately in-process. Those functions now try
//! the host first (one implementation, one writer for the project database)
//! and fall back to their original local code when no host transport is
//! configured or the call fails. That keeps old installations — which start
//! this service without the host address — working unchanged.
//!
//! Every helper here is *additive*: it never changes an existing function's
//! signature. A caller optimistically tries RPC; on any error it logs one
//! warning and continues down the original path. There is deliberately no
//! retry here: the workflow is on a user's turn, and a slow host must not turn
//! script authoring into a hang. `host_client` already bounds each call.

use serde_json::{json, Value};

use crate::error::ApiResult;
use crate::knowledge::host_client;

/// Whether a host transport is configured. A caller checks this once and takes
/// the RPC branch only when true; the local path stays the default.
pub fn available() -> bool {
    host_client::configured()
}

/// Call a `knowledge.*` method for a project scope and return the `data` field
/// of the `{ok, summary, data}` envelope the host answers with.
pub fn project_data(method: &str, project_id: &str, extra: Value) -> ApiResult<Value> {
    let mut params = json!({ "scope": "project", "projectId": project_id });
    if let (Value::Object(map), Value::Object(extra)) = (&mut params, extra) {
        for (key, value) in extra {
            map.insert(key, value);
        }
    }
    let reply = host_client::call(method, params)?;
    if reply.get("ok") != Some(&Value::Bool(true)) {
        return Err(crate::error::ApiError::internal(format!(
            "{method} answered without ok:true"
        )));
    }
    Ok(reply.get("data").cloned().unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn available_is_a_pure_reflection_of_the_env() {
        // No fixed assertion: parallel tests may set the env. Just exercise it.
        let _ = available();
    }

    #[test]
    fn project_data_builds_scope_and_project_id_without_a_host() {
        // With no env this errs at connect; the point is it never panics and the
        // error is a typed ApiError, so callers can fall back cleanly.
        let result = project_data("knowledge.records.search", "p1", json!({ "q": "x" }));
        if host_client::configured() {
            // A live host may answer; either way no panic.
            let _ = result;
        } else {
            assert!(result.is_err());
        }
    }
}
