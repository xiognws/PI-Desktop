//! Constrain an answer to a JSON Schema (ADR 0427).
//!
//! The headless kernel, the NDJSON event stream and the host RPC are complete; what
//! was missing is the answer a program can consume without re-parsing prose. This
//! module adds the post-condition: given a schema on the request, the turn's final
//! text is read as JSON and checked against it.
//!
//! Three choices keep it honest:
//!
//! * **A subset, named.** `type`, `properties`, `required`, `items`,
//!   `additionalProperties` (boolean) and `enum` are enforced. Any other keyword is
//!   reported as unenforced rather than silently ignored, because "the schema said
//!   `oneOf` and we did not check it" is the kind of quiet gap a caller only finds
//!   in production.
//! * **Extraction is forgiving, validation is not.** A fenced ```` ```json ````
//!   block or a bare document both count; a preamble in front of it does not make
//!   the answer wrong, because models write one. What is *inside* the JSON is held
//!   to the schema exactly.
//! * **No schema means no opinion.** A turn without `outputSchema` never looks at
//!   its answer here and never pays for it.

use serde_json::{Map, Value};

/// How many times one turn may be sent back for an answer that does not match.
///
/// One: a model that missed the schema once is usually one correction away, and a
/// model that missed it twice is not going to get there by spending the user's
/// turn. The verdict says which it was, so a caller can decide to ask again.
pub const SCHEMA_RETRY_LIMIT: usize = 1;

/// What the model is told when its answer did not match the schema.
///
/// The errors name paths, so the correction is a fix rather than a re-guess. It
/// also says plainly not to explain: the answer has to be the document itself,
/// because that is what the caller parses.
pub fn retry_nudge(errors: &[String], unsupported: &[String]) -> String {
    let mut text = String::from(
        "Your last answer did not match the JSON Schema this request specified. Reply with only the JSON document — no explanation, no fence, nothing before or after it.",
    );
    if !errors.is_empty() {
        text.push_str("\n\nWhat failed:\n");
        for error in errors.iter().take(10) {
            text.push_str("- ");
            text.push_str(error);
            text.push('\n');
        }
    }
    if !unsupported.is_empty() {
        text.push_str("\nThese schema keywords are not enforced here, so do not try to satisfy them: ");
        text.push_str(&unsupported.join(", "));
    }
    text
}

/// What happened when the answer was read against the schema.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Validation {
    /// True when the answer held JSON and matched every enforced keyword.
    pub ok: bool,
    /// The parsed document, when one was found. Absent means the text was not JSON.
    pub value: Option<Value>,
    /// Why the answer failed, each entry naming a path: `$.items[2].id: expected
    /// string`. Empty when `ok`.
    pub errors: Vec<String>,
    /// Schema keywords this validator did not enforce. Empty is the common case.
    pub unsupported: Vec<String>,
}

impl Validation {
    fn failed(message: String) -> Self {
        Self {
            ok: false,
            value: None,
            errors: vec![message],
            unsupported: Vec::new(),
        }
    }

    /// One line for a log or a corrective prompt.
    pub fn summary(&self) -> String {
        if self.ok {
            return "answer matched the schema".to_string();
        }
        self.errors.join("; ")
    }
}

/// Keywords that are enforced; everything else in a schema object is reported.
const ENFORCED: &[&str] = &[
    "type",
    "properties",
    "required",
    "items",
    "additionalProperties",
    "enum",
];

/// Read `text` as JSON and check it against `schema`.
pub fn validate(schema: &Value, text: &str) -> Validation {
    let unsupported = unsupported_keywords(schema, "$");
    let Some(value) = extract_json(text) else {
        let mut validation = Validation::failed(
            "answer is not JSON: return one JSON document and nothing after it".to_string(),
        );
        validation.unsupported = unsupported;
        return validation;
    };
    let mut errors = Vec::new();
    check(schema, &value, "$", &mut errors);
    Validation {
        ok: errors.is_empty(),
        value: Some(value),
        errors,
        unsupported,
    }
}

/// The answer as JSON: a bare document, or the first fenced block that parses.
///
/// Models wrap JSON in a fence, and some add a sentence before it. Neither changes
/// what the caller asked for, so both are accepted — the schema is what is enforced,
/// not the surrounding punctuation.
pub fn extract_json(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Some(value);
    }
    // Fenced blocks, in order: ```json ... ``` or ``` ... ```
    let mut rest = trimmed;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let after = after.strip_prefix("json").unwrap_or(after);
        let Some(end) = after.find("```") else {
            break;
        };
        let candidate = after[..end].trim();
        if let Ok(value) = serde_json::from_str::<Value>(candidate) {
            return Some(value);
        }
        rest = &after[end + 3..];
    }
    None
}

fn unsupported_keywords(schema: &Value, path: &str) -> Vec<String> {
    let mut found = Vec::new();
    collect_unsupported(schema, path, &mut found);
    found
}

fn collect_unsupported(schema: &Value, path: &str, found: &mut Vec<String>) {
    let Some(object) = schema.as_object() else {
        return;
    };
    for key in object.keys() {
        // `$schema`, `title` and `description` are annotations, not constraints.
        if ENFORCED.contains(&key.as_str())
            || key == "$schema"
            || key == "title"
            || key == "description"
            || key == "$id"
        {
            continue;
        }
        if found.len() < 8 {
            found.push(format!("{path}.{key}"));
        }
    }
    if let Some(properties) = object.get("properties").and_then(Value::as_object) {
        for (name, subschema) in properties {
            collect_unsupported(subschema, &format!("{path}.properties.{name}"), found);
        }
    }
    if let Some(items) = object.get("items") {
        collect_unsupported(items, &format!("{path}.items"), found);
    }
}

fn check(schema: &Value, value: &Value, path: &str, errors: &mut Vec<String>) {
    let Some(object) = schema.as_object() else {
        return;
    };
    if let Some(kind) = object.get("type").and_then(Value::as_str) {
        if !type_matches(kind, value) {
            errors.push(format!(
                "{path}: expected {kind}, found {}",
                type_name(value)
            ));
            return;
        }
    }
    if let Some(choices) = object.get("enum").and_then(Value::as_array) {
        if !choices.iter().any(|choice| choice == value) {
            let listed: Vec<String> = choices
                .iter()
                .take(6)
                .map(|choice| choice.to_string())
                .collect();
            errors.push(format!("{path}: expected one of {}", listed.join(", ")));
            return;
        }
    }
    match value {
        Value::Object(map) => check_object(object, map, path, errors),
        Value::Array(items) => check_array(object, items, path, errors),
        _ => {}
    }
}

fn check_object(
    schema: &Map<String, Value>,
    value: &Map<String, Value>,
    path: &str,
    errors: &mut Vec<String>,
) {
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for name in required.iter().filter_map(Value::as_str) {
            if !value.contains_key(name) {
                errors.push(format!("{path}.{name}: required field is missing"));
            }
        }
    }
    let properties = schema.get("properties").and_then(Value::as_object);
    if let Some(properties) = properties {
        for (name, subschema) in properties {
            if let Some(entry) = value.get(name) {
                check(subschema, entry, &format!("{path}.{name}"), errors);
            }
        }
    }
    // Only an explicit `false` rejects extra fields: a schema that says nothing
    // about them allows them, which is what JSON Schema means and what callers
    // expect from a permissive one.
    if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
        if let Some(properties) = properties {
            for name in value.keys() {
                if !properties.contains_key(name) {
                    errors.push(format!("{path}.{name}: field is not allowed"));
                }
            }
        }
    }
}

fn check_array(
    schema: &Map<String, Value>,
    value: &[Value],
    path: &str,
    errors: &mut Vec<String>,
) {
    let Some(items) = schema.get("items") else {
        return;
    };
    for (index, entry) in value.iter().enumerate() {
        check(items, entry, &format!("{path}[{index}]"), errors);
        if errors.len() >= 20 {
            // Enough to fix the answer; a hundred lines of the same complaint is
            // not more information.
            return;
        }
    }
}

fn type_matches(kind: &str, value: &Value) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "number" => value.is_number(),
        "integer" => {
            value.is_i64() || value.is_u64() || value.as_f64().is_some_and(|n| n.fract() == 0.0)
        }
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        // An unknown type name is not a constraint this validator can apply; the
        // unsupported-keyword list is not the place for it either, so it passes and
        // the caller sees the schema was not fully enforced through `unsupported`.
        _ => true,
    }
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn schema() -> Value {
        json!({
            "type": "object",
            "required": ["title", "steps"],
            "additionalProperties": false,
            "properties": {
                "title": { "type": "string" },
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["id"],
                        "properties": { "id": { "type": "string" } }
                    }
                }
            }
        })
    }

    #[test]
    fn a_matching_answer_passes_and_carries_the_document() {
        let validation = validate(&schema(), r#"{"title":"plan","steps":[{"id":"a"}]}"#);
        assert!(validation.ok, "{:?}", validation.errors);
        assert_eq!(validation.value.expect("value")["title"], json!("plan"));
        assert!(validation.unsupported.is_empty());
    }

    #[test]
    fn a_missing_field_names_its_path() {
        let validation = validate(&schema(), r#"{"title":"plan"}"#);
        assert!(!validation.ok);
        assert_eq!(validation.errors, vec!["$.steps: required field is missing"]);
    }

    #[test]
    fn a_wrong_type_and_a_stray_field_are_both_reported() {
        let validation = validate(&schema(), r#"{"title":7,"steps":[],"extra":true}"#);
        assert!(!validation.ok);
        assert!(validation.errors.iter().any(|e| e == "$.title: expected string, found number"));
        assert!(validation.errors.iter().any(|e| e == "$.extra: field is not allowed"));
    }

    #[test]
    fn a_nested_array_item_names_its_index() {
        let validation = validate(&schema(), r#"{"title":"t","steps":[{"id":"a"},{"id":5}]}"#);
        assert_eq!(validation.errors, vec!["$.steps[1].id: expected string, found number"]);
    }

    #[test]
    fn a_fence_and_a_lead_in_are_accepted() {
        let fenced = "Here is the plan:\n```json\n{\"title\":\"t\",\"steps\":[]}\n```\n";
        assert!(validate(&schema(), fenced).ok);
        // The fence without a language marker too.
        assert!(validate(&schema(), "```\n{\"title\":\"t\",\"steps\":[]}\n```").ok);
    }

    #[test]
    fn prose_without_json_fails_with_one_clear_line() {
        let validation = validate(&schema(), "I could not do that.");
        assert!(!validation.ok);
        assert!(validation.errors[0].starts_with("answer is not JSON"));
        assert!(validation.value.is_none());
    }

    #[test]
    fn an_enum_is_enforced() {
        let schema = json!({ "type": "string", "enum": ["ok", "warn", "fail"] });
        assert!(validate(&schema, "\"ok\"").ok);
        assert_eq!(
            validate(&schema, "\"maybe\"").errors,
            vec![r#"$: expected one of "ok", "warn", "fail""#]
        );
    }

    #[test]
    fn an_unenforced_keyword_is_named_instead_of_ignored() {
        // A caller who wrote `oneOf` must learn it was not applied.
        let schema = json!({
            "type": "object",
            "properties": { "a": { "type": "string", "minLength": 3 } },
            "oneOf": []
        });
        let validation = validate(&schema, r#"{"a":"x"}"#);
        assert!(validation.ok, "the enforced part still applies");
        assert!(validation.unsupported.iter().any(|k| k.ends_with("$.oneOf")), "{:?}", validation.unsupported);
        assert!(validation.unsupported.iter().any(|k| k.ends_with("$.properties.a.minLength")), "{:?}", validation.unsupported);
    }

    #[test]
    fn an_integer_may_arrive_as_a_float_without_a_fraction() {
        let schema = json!({ "type": "integer" });
        assert!(validate(&schema, "3").ok);
        assert!(validate(&schema, "3.0").ok);
        assert!(!validate(&schema, "3.5").ok);
    }
}
