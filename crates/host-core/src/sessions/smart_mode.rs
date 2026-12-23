//! Per-session Smart-mode snapshot writes and pair propagation.
//!
//! A Smart-mode session stores a frozen snapshot of the app-wide model pair
//! (`sessions.smart_mode_json`), not a reference to the settings template. This
//! module owns the three-state write on configure (keep / clear / set) and the
//! propagation of a settings edit to live sessions.

use super::*;

/// What a cleared snapshot stores instead of `NULL`.
///
/// `NULL` means "not configured", while `{"enabled":false}` is an explicit
/// opt-out the user chose by picking a single model. The distinction lets an
/// unconfigured session adopt the settings pair without overruling a choice.
pub const SMART_MODE_OPTED_OUT_JSON: &str = r#"{"enabled":false}"#;

/// What a configure call does with the session's Smart-mode snapshot.
///
/// Three states rather than `Option`: a call that never mentioned smart mode
/// must leave the stored pair alone, while a user picking a plain model is an
/// explicit "off" that has to clear it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SmartModeWrite<'a> {
    /// Leave the stored snapshot alone.
    #[default]
    Keep,
    /// Turn smart mode off (the user selected a single model).
    Clear,
    /// Store this snapshot, already normalized by the caller.
    Set(&'a str),
}

/// Point every session that runs on a pair at the pair the settings now name.
///
/// A session's pair is a snapshot so a turn always has a concrete binding, but
/// the *source of truth* is the settings: editing the pair there is a global
/// action and has to behave like one. The rest of the snapshot is preserved —
/// a session may carry its own policy, and only the two bindings (and the
/// routing switch on the same settings page) are the settings' business.
///
/// Propagating a setting is not conversation activity, so `updated_at` is left
/// alone: it is what the sidebar's session time reads and what orders the list.
pub fn sync_smart_pair(
    db: &Database,
    main: (&str, &str),
    sub: (&str, &str),
    turn_routing: Option<bool>,
) -> Result<usize> {
    let rows: Vec<(String, Option<String>)> = {
        let conn = db.conn();
        let mut statement = conn
            .prepare_cached("SELECT id, smart_mode_json FROM sessions WHERE deleted_at IS NULL")?;
        let mut rows = statement.query([])?;
        let mut collected = Vec::new();
        while let Some(row) = rows.next()? {
            collected.push((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?));
        }
        collected
    };
    let mut updated = 0usize;
    for (id, raw) in rows {
        let mut value = match raw.as_deref() {
            None => serde_json::json!({}),
            Some(raw) => {
                let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw) else {
                    continue;
                };
                parsed
            }
        };
        if value.get("enabled").and_then(serde_json::Value::as_bool) == Some(false) {
            continue;
        }
        let Some(entry) = value.as_object_mut() else {
            continue;
        };
        entry.insert(
            "main".to_string(),
            serde_json::json!({ "providerId": main.0, "modelId": main.1 }),
        );
        entry.insert(
            "sub".to_string(),
            serde_json::json!({ "providerId": sub.0, "modelId": sub.1 }),
        );
        if let Some(turn_routing) = turn_routing {
            let policy = entry
                .entry("policy".to_string())
                .or_insert_with(|| serde_json::json!({}));
            if let Some(policy) = policy.as_object_mut() {
                policy.insert("turnRouting".to_string(), serde_json::json!(turn_routing));
            }
        }
        let next = value.to_string();
        if raw.as_deref() == Some(next.as_str()) {
            continue;
        }
        db.conn()
            .prepare_cached("UPDATE sessions SET smart_mode_json = ?2 WHERE id = ?1")?
            .execute(params![id, next])?;
        updated += 1;
    }
    Ok(updated)
}
