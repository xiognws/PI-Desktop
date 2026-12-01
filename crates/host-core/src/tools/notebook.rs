//! Cell-level editing for `.ipynb` (ADR 0429).
//!
//! A notebook is JSON: cells in an array, each with an optional `id`, a type, a
//! `source` that is either a string or a list of lines, and — for code — `outputs`.
//! Editing it with `Edit` means matching escaped JSON text, and a single mis-escaped
//! quote turns the notebook into something Jupyter refuses to open.
//!
//! So the edit is expressed as what the user means: **which cell**, **what change**
//! (replace / insert / delete), and the host does the JSON.
//!
//! The rules that keep it safe:
//!
//! * **The file is parsed before it is touched.** Invalid JSON is a refusal that
//!   names the parse error, not a rewrite that loses the file.
//! * **A cell is addressed by id or by index, never by guessed content.** Touching
//!   the wrong cell silently is worse than refusing.
//! * **Replacing a code cell's source clears its outputs.** They describe the old
//!   source; leaving them renders a result that never happened.
//! * **Everything else is preserved byte-for-byte where the JSON allows it**: cell
//!   ids, metadata, execution counts, attachments, and the notebook-level metadata.
//! * **A new cell gets an id**, because nbformat 4.5 requires one and Jupyter warns
//!   for every cell without it.

use serde_json::{json, Map, Value};

/// What the caller asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotebookEditInput {
    /// Address by cell id; takes precedence over `cell_number`.
    pub cell_id: Option<String>,
    /// Zero-based index into `cells`.
    pub cell_number: Option<usize>,
    pub new_source: String,
    /// `code` or `markdown`; ignored for `replace`.
    pub cell_type: Option<String>,
    pub edit_mode: EditMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditMode {
    Replace,
    Insert,
    Delete,
}

impl EditMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "replace" => Some(Self::Replace),
            "insert" => Some(Self::Insert),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

/// Parse the tool's arguments, so a bad call fails before the file is read.
pub fn parse_input(args: &Value) -> Result<NotebookEditInput, String> {
    let cell_id = args
        .get("cell_id")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|id| !id.trim().is_empty());
    let cell_number = args
        .get("cell_number")
        .and_then(Value::as_u64)
        .map(|value| value as usize);
    if cell_id.is_none() && cell_number.is_none() {
        return Err("cell_id or cell_number is required".into());
    }
    let edit_mode = args
        .get("edit_mode")
        .and_then(Value::as_str)
        .unwrap_or("replace");
    let edit_mode = EditMode::parse(edit_mode)
        .ok_or_else(|| format!("edit_mode must be replace, insert or delete; got `{edit_mode}`"))?;
    let cell_type = args
        .get("cell_type")
        .and_then(Value::as_str)
        .map(str::to_string);
    if let Some(kind) = cell_type.as_deref() {
        if !matches!(kind, "code" | "markdown") {
            return Err(format!("cell_type must be code or markdown; got `{kind}`"));
        }
    }
    Ok(NotebookEditInput {
        cell_id,
        cell_number,
        new_source: args
            .get("new_source")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        cell_type,
        edit_mode,
    })
}

/// Apply `input` to `notebook`, returning a one-line summary of what changed.
pub fn apply(notebook: &mut Value, input: &NotebookEditInput) -> Result<String, String> {
    let cells = notebook
        .get_mut("cells")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| "not a notebook: no `cells` array".to_string())?;
    let index = locate(cells, input)?;
    match input.edit_mode {
        EditMode::Replace => {
            let cell = cells
                .get_mut(index)
                .ok_or_else(|| format!("no cell at index {index}"))?;
            let kind = input
                .cell_type
                .clone()
                .unwrap_or_else(|| cell_type_of(cell).to_string());
            if kind != cell_type_of(cell) {
                // A type change is a new cell body: keep the address, drop the rest.
                let id = cell.get("id").cloned();
                *cell = fresh_cell(&kind, &input.new_source);
                if let Some(id) = id {
                    cell["id"] = id;
                }
            } else {
                set_source(cell, &input.new_source, &kind);
            }
            Ok(format!(
                "replaced cell {index} ({kind}, {} lines)",
                line_count(&input.new_source)
            ))
        }
        EditMode::Insert => {
            let kind = input.cell_type.as_deref().unwrap_or("code");
            let cell = fresh_cell(kind, &input.new_source);
            let at = index + 1;
            cells.insert(at, cell);
            Ok(format!(
                "inserted a {kind} cell at {at} ({} lines)",
                line_count(&input.new_source)
            ))
        }
        EditMode::Delete => {
            cells.remove(index);
            Ok(format!("deleted cell {index}"))
        }
    }
}

/// The index the input names.
fn locate(cells: &[Value], input: &NotebookEditInput) -> Result<usize, String> {
    if let Some(id) = input.cell_id.as_deref() {
        if let Some(index) = cells
            .iter()
            .position(|cell| cell.get("id").and_then(Value::as_str) == Some(id))
        {
            return Ok(index);
        }
        // A cell without an id can still be named by its position; a cell id that
        // matches nothing is not a reason to guess which one was meant.
        return Err(format!("no cell with id `{id}`"));
    }
    let index = input.cell_number.unwrap_or(0);
    if index >= cells.len() && input.edit_mode != EditMode::Insert {
        return Err(format!(
            "cell_number {index} is out of range: the notebook has {} cells",
            cells.len()
        ));
    }
    Ok(index.min(cells.len().saturating_sub(1)))
}

fn cell_type_of(cell: &Value) -> &str {
    cell.get("cell_type").and_then(Value::as_str).unwrap_or("code")
}

/// Set `source` and keep the cell honest about its outputs.
fn set_source(cell: &mut Value, source: &str, kind: &str) {
    let object = match cell.as_object_mut() {
        Some(object) => object,
        None => return,
    };
    object.insert("source".into(), source_lines(source));
    if kind == "code" {
        // The old outputs describe the old source: rendering them next to new code
        // is a result that never happened.
        object.insert("outputs".into(), Value::Array(Vec::new()));
        object.insert("execution_count".into(), Value::Null);
    }
}

fn fresh_cell(kind: &str, source: &str) -> Value {
    let mut cell = Map::new();
    cell.insert("cell_type".into(), json!(kind));
    cell.insert("id".into(), json!(new_cell_id()));
    cell.insert("metadata".into(), json!({}));
    cell.insert("source".into(), source_lines(source));
    if kind == "code" {
        cell.insert("outputs".into(), Value::Array(Vec::new()));
        cell.insert("execution_count".into(), Value::Null);
    }
    Value::Object(cell)
}

/// nbformat stores `source` as a list of lines, each keeping its newline.
fn source_lines(source: &str) -> Value {
    let mut lines: Vec<Value> = source
        .split_inclusive('\n')
        .map(|line| json!(line))
        .collect();
    if lines.is_empty() {
        lines.push(json!(""));
    }
    Value::Array(lines)
}

fn line_count(source: &str) -> usize {
    source.lines().count().max(1)
}

/// A fresh cell id: eight lowercase hex characters, which nbformat accepts and
/// Jupyter does not warn about. Deterministic enough to be reproducible in a test
/// seed, distinct enough for one notebook.
fn new_cell_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let mixed = nanos
        ^ (std::process::id() as u128) << 32
        ^ (nanos >> 17);
    format!("{:08x}", (mixed as u64 & 0xffff_ffff) as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notebook() -> Value {
        json!({
            "cells": [
                {
                    "cell_type": "markdown",
                    "id": "intro",
                    "metadata": {},
                    "source": ["# Title\n", "some prose\n"]
                },
                {
                    "cell_type": "code",
                    "id": "load",
                    "metadata": { "tags": ["keep"] },
                    "execution_count": 7,
                    "outputs": [{ "output_type": "stream", "name": "stdout", "text": ["old\n"] }],
                    "source": ["print('old')\n"]
                }
            ],
            "metadata": { "kernelspec": { "name": "python3" } },
            "nbformat": 4,
            "nbformat_minor": 5
        })
    }

    fn input(mode: EditMode, source: &str) -> NotebookEditInput {
        NotebookEditInput {
            cell_id: Some("load".into()),
            cell_number: None,
            new_source: source.into(),
            cell_type: None,
            edit_mode: mode,
        }
    }

    #[test]
    fn replacing_a_code_cell_clears_the_outputs_it_invalidated() {
        let mut doc = notebook();
        apply(&mut doc, &input(EditMode::Replace, "print('new')\n")).expect("applied");
        let cell = &doc["cells"][1];
        assert_eq!(cell["source"], json!(["print('new')\n"]));
        assert_eq!(cell["outputs"], json!([]));
        assert_eq!(cell["execution_count"], Value::Null);
        // Everything else about the cell survives.
        assert_eq!(cell["id"], json!("load"));
        assert_eq!(cell["metadata"], json!({ "tags": ["keep"] }));
    }

    #[test]
    fn a_markdown_cell_keeps_its_face() {
        let mut doc = notebook();
        let mut edit = input(EditMode::Replace, "# New title\n");
        edit.cell_id = Some("intro".into());
        apply(&mut doc, &edit).expect("applied");
        assert_eq!(doc["cells"][0]["source"], json!(["# New title\n"]));
        assert_eq!(doc["cells"][0]["id"], json!("intro"));
    }

    #[test]
    fn insert_lands_after_the_named_cell_with_an_id() {
        let mut doc = notebook();
        apply(&mut doc, &input(EditMode::Insert, "x = 1\n")).expect("applied");
        assert_eq!(doc["cells"].as_array().expect("cells").len(), 3);
        let inserted = &doc["cells"][2];
        assert_eq!(inserted["source"], json!(["x = 1\n"]));
        assert_eq!(inserted["cell_type"], json!("code"));
        let id = inserted["id"].as_str().expect("id");
        assert_eq!(id.len(), 8, "{id}");
        assert_eq!(inserted["outputs"], json!([]));
    }

    #[test]
    fn delete_removes_exactly_one_cell() {
        let mut doc = notebook();
        apply(&mut doc, &input(EditMode::Delete, "")).expect("applied");
        let cells = doc["cells"].as_array().expect("cells");
        assert_eq!(cells.len(), 1);
        assert_eq!(cells[0]["id"], json!("intro"));
        // The notebook's own metadata is untouched.
        assert_eq!(doc["metadata"]["kernelspec"]["name"], json!("python3"));
        assert_eq!(doc["nbformat"], json!(4));
    }

    #[test]
    fn a_type_change_replaces_the_body_but_keeps_the_address() {
        let mut doc = notebook();
        let mut edit = input(EditMode::Replace, "just prose now\n");
        edit.cell_type = Some("markdown".into());
        apply(&mut doc, &edit).expect("applied");
        let cell = &doc["cells"][1];
        assert_eq!(cell["cell_type"], json!("markdown"));
        assert_eq!(cell["id"], json!("load"));
        // A markdown cell has no outputs at all, not stale ones.
        assert!(cell.get("outputs").is_none(), "{cell}");
    }

    #[test]
    fn an_unknown_cell_id_is_refused_rather_than_guessed() {
        let mut doc = notebook();
        let mut edit = input(EditMode::Replace, "x\n");
        edit.cell_id = Some("nope".into());
        let error = apply(&mut doc, &edit).unwrap_err();
        assert!(error.contains("no cell with id `nope`"), "{error}");
        // Nothing changed.
        assert_eq!(doc["cells"][1]["source"], json!(["print('old')\n"]));
    }

    #[test]
    fn an_out_of_range_number_is_refused_for_replace_and_delete() {
        let mut doc = notebook();
        let mut edit = input(EditMode::Replace, "x\n");
        edit.cell_id = None;
        edit.cell_number = Some(9);
        assert!(apply(&mut doc, &edit).unwrap_err().contains("out of range"));
    }

    #[test]
    fn a_file_that_is_not_a_notebook_is_refused() {
        let mut doc = json!({ "foo": 1 });
        let error = apply(&mut doc, &input(EditMode::Replace, "x\n")).unwrap_err();
        assert!(error.contains("not a notebook"), "{error}");
    }

    #[test]
    fn arguments_are_validated_before_the_file_is_read() {
        assert!(parse_input(&json!({})).is_err());
        assert!(parse_input(&json!({ "cell_id": "a", "edit_mode": "rewrite" })).is_err());
        assert!(parse_input(&json!({ "cell_id": "a", "cell_type": "raw" })).is_err());
        let parsed = parse_input(&json!({
            "cell_id": "a", "new_source": "x\n", "edit_mode": "insert", "cell_type": "markdown"
        }))
        .expect("valid");
        assert_eq!(parsed.edit_mode, EditMode::Insert);
        assert_eq!(parsed.cell_type.as_deref(), Some("markdown"));
        // `edit_mode` defaults to replace, which is the least surprising default.
        assert_eq!(
            parse_input(&json!({ "cell_number": 0 })).expect("valid").edit_mode,
            EditMode::Replace
        );
    }
}
