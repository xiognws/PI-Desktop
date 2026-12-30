//! Verified locator library for the agent-browser (Web/HMI UI) channel.
//!
//! This is deliberately *not* part of [`super::author_context`]: that context is
//! a fixed four-section, pytest/contract-oriented prompt whose order is a tested
//! contract. A locator is a different kind of fact — it is observed during a real
//! browser run, keyed by page fingerprint, and read back by whoever authors or
//! repairs an agent-browser script. Keeping it in its own table and its own API
//! leaves both contracts intact.
//!
//! The invariant that makes a row trustworthy: a locator is only recorded after
//! the CLI confirmed the step worked (exit code 0). A failed `click`/`fill` never
//! writes here, so "verified in the library" means "a real run once acted on it
//! successfully". Repeated successes raise `hits`; a stale ref is not silently
//! promoted. Nothing is inferred from static HTML — this is the "AI explores the
//! live page and remembers what worked" half of the article, made deterministic.

use rusqlite::Connection;
use serde_json::Value;

use crate::error::{ApiError, ApiResult};

/// Idempotently create the locator table. Called from `recipe::ensure` so every
/// caller that already trusts the recipe book also gets the locator library.
/// The definitions live in `autotest_db::schema` (the host's knowledge RPC
/// creates the same table on the same project database).
pub fn ensure(conn: &Connection) -> ApiResult<()> {
    autotest_db::locators::ensure(conn).map_err(|error| ApiError::internal(error.to_string()))?;
    Ok(())
}

// The read half lives in `autotest_db::locators`, which host-core calls too:
// one page-key rule, one row shape, one payload builder.
pub use autotest_db::locators::{page_key, Locator};

/// Record a locator that a real run just acted on successfully.
///
/// `intent` is a stable human label for the control (e.g. "login submit"), not
/// the volatile `@eN` ref: it is what lets a later run find the right control
/// after the page renumbers its refs. Repeating the same (page, intent, action)
/// increments `hits` and refreshes `verified_at`; a different ref for the same
/// slot replaces the old one, because the newest verified observation wins.
///
/// Returns the row id. Empty inputs are rejected rather than stored as noise.
pub fn record_verified(
    conn: &Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
    ref_value: &str,
) -> ApiResult<i64> {
    autotest_db::locators::record_verified(conn, project_id, target, intent, action, ref_value)
        .map_err(|error| match error {
            autotest_db::locators::LocatorError::BadRequest(text) => ApiError::bad_request(text),
            autotest_db::locators::LocatorError::Db(error) => ApiError::internal(error.to_string()),
        })
}

/// The verified locator for one (page, intent, action) slot, if any. This is the
/// value a script author or repair step reads to reuse a known-good ref.
pub fn get_verified(
    conn: &Connection,
    project_id: &str,
    target: &str,
    intent: &str,
    action: &str,
) -> ApiResult<Option<Locator>> {
    Ok(autotest_db::locators::get_verified(
        conn, project_id, target, intent, action,
    )?)
}

/// Best-effort extraction of `ref → accessible name` from an `agent-browser
/// snapshot --json` payload. The CLI owns the exact shape, so this walks any
/// JSON object and picks up nodes that carry both a ref-like field and a name;
/// it never assumes one fixed nesting. A ref without a usable name is dropped —
/// we would rather record nothing than attach a wrong label to a verified ref.
///
/// This is deliberately a pure function over the CLI's text output: the run loop
/// can call it on the last `snapshot` result and keep the map for later steps,
/// and a test can drive it with a hand-built payload without a browser.
pub use autotest_db::locators::parse_snapshot_names;

/// All verified locators of a project, optionally narrowed to one page. Newest
/// verification first: the read API and the UI both want what was last proven.
pub fn list_verified(
    conn: &Connection,
    project_id: &str,
    target_filter: Option<&str>,
) -> ApiResult<Vec<Locator>> {
    Ok(autotest_db::locators::list_verified(
        conn,
        project_id,
        target_filter,
    )?)
}

#[cfg(test)]
mod locator_tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)
            .expect("project schema");
        ensure(&conn).expect("locator table");
        conn
    }

    #[test]
    fn page_key_drops_volatile_url_parts() {
        assert_eq!(
            page_key("http://HMI.local/login?token=abc#frag"),
            "http://HMI.local/login"
        );
        assert_eq!(
            page_key("https://hmi.local/dashboard/"),
            "https://hmi.local/dashboard"
        );
        assert_eq!(page_key("  http://hmi.local/app  "), "http://hmi.local/app");
        assert_eq!(page_key(""), "");
    }

    #[test]
    fn a_verified_locator_is_recorded_and_read_back() {
        let conn = memory_db();
        record_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e7",
        )
        .expect("record");
        let found = get_verified(
            &conn,
            "p1",
            "http://hmi.local/login?token=zzz",
            "login submit",
            "click",
        )
        .expect("get")
        .expect("row exists");
        assert_eq!(found.ref_value, "@e7");
        assert_eq!(found.page_key, "http://hmi.local/login");
        assert_eq!(found.hits, 1);
    }

    #[test]
    fn repeated_success_raises_hits_and_refreshes_the_ref() {
        let conn = memory_db();
        record_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e7",
        )
        .unwrap();
        record_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e12",
        )
        .unwrap();
        let found = get_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "login submit",
            "click",
        )
        .unwrap()
        .unwrap();
        assert_eq!(found.ref_value, "@e12", "the newest verified ref wins");
        assert_eq!(found.hits, 2);
        let all = list_verified(&conn, "p1", None).unwrap();
        assert_eq!(all.len(), 1, "same slot is one row, not two");
    }

    #[test]
    fn different_intents_and_actions_are_distinct_slots() {
        let conn = memory_db();
        record_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "user field",
            "fill",
            "@e3",
        )
        .unwrap();
        record_verified(
            &conn,
            "p1",
            "http://hmi.local/login",
            "login submit",
            "click",
            "@e7",
        )
        .unwrap();
        let all = list_verified(&conn, "p1", None).unwrap();
        assert_eq!(all.len(), 2);
        let filtered = list_verified(&conn, "p1", Some("http://hmi.local/login?x=1")).unwrap();
        assert_eq!(filtered.len(), 2, "query string must not split the page");
        let other = list_verified(&conn, "p1", Some("http://hmi.local/other")).unwrap();
        assert!(other.is_empty());
    }

    #[test]
    fn snapshot_names_are_extracted_best_effort() {
        let payload = r#"{"snapshot":[{"role":"button","ref":"@e7","name":"Login"},
            {"role":"textbox","ref":"@e3","name":"User name"},
            {"role":"generic","ref":"@e9"}]}"#;
        let names = parse_snapshot_names(payload);
        assert_eq!(names.get("@e7").map(String::as_str), Some("Login"));
        assert_eq!(names.get("@e3").map(String::as_str), Some("User name"));
        assert!(
            !names.contains_key("@e9"),
            "a ref with no name is not usable"
        );
    }

    #[test]
    fn snapshot_names_tolerate_non_json() {
        assert!(parse_snapshot_names("not json at all").is_empty());
    }

    #[test]
    fn invalid_inputs_are_rejected_not_stored() {
        let conn = memory_db();
        assert!(
            record_verified(&conn, "p1", "http://hmi.local", "submit", "evaluate", "@e1").is_err()
        );
        assert!(record_verified(&conn, "p1", "", "submit", "click", "@e1").is_err());
        assert!(record_verified(&conn, "p1", "http://hmi.local", "  ", "click", "@e1").is_err());
        assert!(record_verified(&conn, "p1", "http://hmi.local", "submit", "click", "").is_err());
        assert_eq!(list_verified(&conn, "p1", None).unwrap().len(), 0);
    }
}
