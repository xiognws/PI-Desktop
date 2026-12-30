use super::*;

/// Identifiers in the prose become entries too, with the span of the literal.
///
/// Deduped by name, not by kind: a document that writes `DID 0x22` once and bare
/// `0x22` afterwards names one DID, so the second occurrence must not add a
/// second row. When the same name is seen again under a *more specific* kind
/// (`did` before `param`), the more specific one wins — a bare hex value earlier
/// in the text must not demote the documented kind to `param`.
pub(super) fn extract_identifiers(
    content: &str,
    base: usize,
    out: &mut Vec<ContractDraft>,
    table_seen: &[(ContractKind, String)],
    slots: &mut Vec<(String, usize)>,
) {
    for term in segment::extract_terms_spanned(content) {
        let Some(kind) = ContractKind::from_term_kind(&term.kind) else {
            continue;
        };
        let name = term.canonical.clone();
        let key = name.to_lowercase();
        if table_seen
            .iter()
            .any(|(seen_kind, seen_name)| *seen_kind == kind && *seen_name == key)
        {
            continue;
        }
        let mut draft = ContractDraft::new(kind, name);
        draft.char_start = base + term.char_start;
        draft.char_end = base + term.char_end;
        match kind {
            ContractKind::Did => draft.did = term.canonical.clone(),
            ContractKind::Service => draft.service = term.canonical.clone(),
            _ => {}
        }
        if let Some(&(_, index)) = slots.iter().find(|(slot, _)| *slot == key) {
            if let Some(existing) = out.get(index) {
                if draft.kind.rank() < existing.kind.rank() {
                    out[index] = draft;
                }
            }
            continue;
        }
        if out.len() >= MAX_DRAFTS_PER_DOCUMENT {
            continue;
        }
        slots.push((key, out.len()));
        out.push(draft);
    }
}

/// DBC: frames, signals, and the comments and value tables that belong to them.
///
/// The text this reads is the one [`super::dbc::to_text`] rendered: each frame
/// and signal line verbatim, followed by the `CM_`/`VAL_` lines that describe
/// it. So a frame is a `message` entry whose `did` is the raw CAN id, and a
/// signal is a `param` entry carrying its bit layout, scaling, limits, unit and
/// value domain.
///
/// `owner` is carried across chunks on purpose: a chunk boundary can fall
/// between a `BO_` line and its signals, and a signal whose frame is unknown is
/// still a usable entry — it just loses one line of context.
pub(super) fn extract_dbc(
    content: &str,
    base: usize,
    out: &mut Vec<ContractDraft>,
    seen: &mut Vec<(ContractKind, String)>,
    owner: &mut Option<dbc::MessageLine>,
) {
    let lines = lines_with_offsets(content);
    // Drafts are collected locally first: a comment or a value table arrives on
    // a line *after* the one it describes, and `push_unique` may drop a
    // duplicate — attaching to a dropped draft would lose the text silently.
    let mut drafts: Vec<ContractDraft> = Vec::new();
    // (index into `drafts`, frame id, signal name)
    let mut pending: Option<(usize, u32, Option<String>)> = None;

    for line in &lines {
        if let Some(message) = dbc::parse_message(line.text) {
            let mut draft = dbc_message_draft(&message);
            draft.char_start = base + line.start;
            draft.char_end = draft.char_start + line.text.trim_end().chars().count();
            drafts.push(draft);
            pending = Some((drafts.len() - 1, message.id, None));
            *owner = Some(message);
            continue;
        }
        if let Some(signal) = dbc::parse_signal(line.text) {
            let mut draft = dbc_signal_draft(&signal, owner.as_ref());
            draft.char_start = base + line.start;
            draft.char_end = draft.char_start + line.text.trim_end().chars().count();
            drafts.push(draft);
            let id = owner.as_ref().map_or(0, |message| message.id);
            pending = Some((drafts.len() - 1, id, Some(signal.name.clone())));
            continue;
        }
        if let Some(comment) = dbc::parse_comment(line.text) {
            if let Some((index, id, signal)) = pending.as_ref() {
                if *id == comment.id && signal.as_deref() == comment.signal.as_deref() {
                    if let Some(draft) = drafts.get_mut(*index) {
                        append_description(draft, &comment.text);
                        draft.char_end = base + line.start + line.text.trim_end().chars().count();
                    }
                    continue;
                }
            }
            pending = None;
            continue;
        }
        if let Some(values) = dbc::parse_values(line.text) {
            if let Some((index, id, signal)) = pending.as_ref() {
                if *id == values.id && signal.as_deref() == Some(values.signal.as_str()) {
                    if let Some(draft) = drafts.get_mut(*index) {
                        if let Some(param) = draft.params.first_mut() {
                            param.range = format!("{}; {}", param.range, values.render());
                        }
                        draft.char_end = base + line.start + line.text.trim_end().chars().count();
                    }
                    continue;
                }
            }
            pending = None;
            continue;
        }
        pending = None;
    }

    for draft in drafts {
        push_unique(out, seen, draft);
    }
}

pub(super) fn dbc_message_draft(message: &dbc::MessageLine) -> ContractDraft {
    let mut draft = ContractDraft::new(ContractKind::Message, message.name.clone());
    draft.did = dbc::hex_id(message.id);
    let mut param = ParamDraft::empty("frame");
    param.data_type = "can-frame".to_string();
    param.range = format!("dlc {}", message.dlc);
    // Both spellings of the id are kept: the file writes decimal, a script
    // writes hex, and neither may be re-derived from the other at read time.
    param.description = format!("sender {}; raw id {}", message.sender, message.id);
    draft.params.push(param);
    draft
}

pub(super) fn dbc_signal_draft(
    signal: &dbc::SignalLine,
    owner: Option<&dbc::MessageLine>,
) -> ContractDraft {
    let mut draft = ContractDraft::new(ContractKind::Param, signal.name.clone());
    let mut param = ParamDraft::empty(signal.name.clone());
    param.data_type = signal.data_type();
    param.range = format!("{}|{}", signal.min, signal.max);
    let mut description = format!(
        "unit \"{}\"; bit {}|{}@{}{}; factor {} offset {}",
        signal.unit,
        signal.start,
        signal.len,
        signal.byte_order,
        signal.sign,
        signal.factor,
        signal.offset
    );
    if let Some(owner) = owner {
        description.push_str(&format!(
            "; message {} ({})",
            owner.name,
            dbc::hex_id(owner.id)
        ));
    }
    let receivers = signal.receivers.trim();
    if !receivers.is_empty() && receivers != "Vector__XXX" {
        description.push_str(&format!("; receivers {receivers}"));
    }
    param.description = description;
    draft.params.push(param);
    draft
}

pub(super) fn append_description(draft: &mut ContractDraft, text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    if let Some(param) = draft.params.first_mut() {
        if param.description.is_empty() {
            param.description = text.to_string();
        } else {
            param.description.push_str("; ");
            param.description.push_str(text);
        }
    }
}

/// Every contract entry the document text supports, in a stable order: tables
/// first (document order), then identifiers (chunk order, first occurrence).
pub fn extract_document(chunks: &[DocChunk]) -> Vec<ContractDraft> {
    let mut out = Vec::new();
    let mut table_seen: Vec<(ContractKind, String)> = Vec::new();
    for chunk in chunks {
        extract_tables(&chunk.content, chunk.char_start, &mut out, &mut table_seen);
    }
    // A CAN matrix is not a table, but its lines look like one (`3|4@0+`,
    // `[0|15]` are two pipes). It is read by its own grammar, and its entries
    // join the same seen-list so the identifier pass cannot re-add them.
    let mut owner: Option<dbc::MessageLine> = None;
    for chunk in chunks {
        extract_dbc(
            &chunk.content,
            chunk.char_start,
            &mut out,
            &mut table_seen,
            &mut owner,
        );
    }
    let mut slots: Vec<(String, usize)> = Vec::new();
    for chunk in chunks {
        extract_identifiers(
            &chunk.content,
            chunk.char_start,
            &mut out,
            &table_seen,
            &mut slots,
        );
    }
    out
}
