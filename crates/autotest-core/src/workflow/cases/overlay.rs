/// Overlay a person's edits onto the case list a later step reads.
///
/// Cases are designed once and stored in the design step's payload; from then
/// on, what a person changed lives in `test_cases` (`PUT /cases/{id}`). The
/// author step would otherwise generate scripts from the stale snapshot, so
/// before it reads the cases the saved rows are laid over the designed ones —
/// title, precondition, steps, expected, case type — while fields the table
/// does not hold (function point, contract links) stay as designed.
pub fn overlay_saved_edits(
    conn: &rusqlite::Connection,
    cases: &mut [serde_json::Value],
    ids_by_title: &std::collections::BTreeMap<String, String>,
) {
    for case in cases.iter_mut() {
        let title = case
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let id = case
            .get("id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
            .or_else(|| ids_by_title.get(&title).cloned());
        let Some(id) = id else { continue };
        let Ok(Some(row)) = crate::db::query_one(
            conn,
            "SELECT title, precondition, steps, expected, case_type FROM test_cases WHERE id = ?1",
            [&id],
        ) else {
            continue;
        };
        let Some(map) = case.as_object_mut() else {
            continue;
        };
        for key in ["title", "precondition", "steps", "expected", "case_type"] {
            let Some(text) = row.get(key).and_then(serde_json::Value::as_str) else {
                continue;
            };
            if text.trim().is_empty() && key != "steps" && key != "expected" {
                continue;
            }
            // `steps`/`expected` are stored as JSON when they arrived as arrays;
            // hand-typed text is stored as-is and stays a string.
            let value = if key == "steps" || key == "expected" {
                serde_json::from_str::<serde_json::Value>(text)
                    .ok()
                    .filter(|parsed| parsed.is_array())
                    .unwrap_or_else(|| serde_json::json!(text))
            } else {
                serde_json::json!(text)
            };
            map.insert(key.to_string(), value);
        }
    }
}
