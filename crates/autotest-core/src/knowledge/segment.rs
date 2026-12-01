//! CJK bigram segmentation, shared by the index and the query builder.
//!
//! SQLite's `unicode61` tokenizer reads a run of continuous Han characters as a
//! single token: `过压保护` is one word, so a query for `过压` matches nothing at
//! all. `trigram` is no better — it needs three characters and most Chinese
//! terms are two. The index therefore keeps a shadow copy of the text in which
//! every Han run is cut into overlapping bigrams (`过压保护` → `过压 压保 保护`),
//! and the query is cut the same way, so a two-character term becomes a token
//! that exists on both sides.
//!
//! Everything that is not Han is copied unchanged. Latin text, decimal numbers
//! and hex identifiers must stay single tokens: splitting `0x22` into `0x 22`
//! would make an exact identifier match impossible.

use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;

/// A Han ideograph, including the compatibility and extension planes.
pub fn is_han(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x20000..=0x2FA1F
    )
}

fn push_token(out: &mut String, token: &str) {
    let token = token.trim();
    if token.is_empty() {
        return;
    }
    if !out.is_empty() {
        out.push(' ');
    }
    out.push_str(token);
}

fn flush_han(out: &mut String, run: &mut Vec<char>) {
    match run.len() {
        0 => {}
        1 => push_token(out, &run[0].to_string()),
        _ => {
            for pair in run.windows(2) {
                push_token(out, &format!("{}{}", pair[0], pair[1]));
            }
        }
    }
    run.clear();
}

/// Index form of a text: Han runs become overlapping bigrams, everything else is
/// kept verbatim and separated by one space.
///
/// `过压保护` → `过压 压保 保护`, `0x22 过压` → `0x22 过压`.
pub fn segment(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + text.len() / 2);
    let mut han: Vec<char> = Vec::new();
    let mut literal = String::new();
    for ch in text.chars() {
        if is_han(ch) {
            push_token(&mut out, &literal);
            literal.clear();
            han.push(ch);
        } else {
            flush_han(&mut out, &mut han);
            literal.push(ch);
        }
    }
    flush_han(&mut out, &mut han);
    push_token(&mut out, &literal);
    out
}

/// The tokens `segment` produced, in order.
pub fn tokens(text: &str) -> Vec<String> {
    segment(text)
        .split_whitespace()
        .map(str::to_string)
        .collect()
}

fn quote(token: &str) -> String {
    format!("\"{}\"", token.replace('"', "\"\""))
}

/// An FTS5 operand for one alternative: every token of the text is required.
///
/// `None` when the text cannot be expressed against a bigram index — a single
/// Han character produces no bigram, and pretending otherwise would return
/// worse results than the caller's `LIKE` fallback.
pub fn token_expr(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let mut chars = trimmed.chars();
    match (chars.next(), chars.next()) {
        (Some(only), None) if is_han(only) => return None,
        (None, _) => return None,
        _ => {}
    }
    let parts = tokens(trimmed);
    if parts.is_empty() {
        return None;
    }
    Some(
        parts
            .iter()
            .map(|part| quote(part))
            .collect::<Vec<_>>()
            .join(" AND "),
    )
}

/// `("过压") OR ("过电" AND "电压")` — any of the alternatives matches.
///
/// Each multi-token alternative is parenthesised: `OR` and `AND` are mixed in one
/// expression, and the index must not depend on how the parser orders them.
pub fn any_of(alternatives: &[String]) -> Option<String> {
    let mut exprs = Vec::new();
    for alternative in alternatives {
        if let Some(expr) = token_expr(alternative) {
            exprs.push(format!("({expr})"));
        }
    }
    match exprs.len() {
        0 => None,
        1 => exprs.pop(),
        _ => Some(format!("({})", exprs.join(" OR "))),
    }
}

/// Every group is required; each group is already an `OR` of alternatives.
pub fn all_of(groups: &[String]) -> Option<String> {
    if groups.is_empty() {
        None
    } else {
        Some(groups.join(" AND "))
    }
}

/// One recognised piece of a query.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueryPart {
    /// Two or more Han characters, matched as overlapping bigrams.
    Han(String),
    /// `0x22`, `$22`, `DH1798`, `18FEF100`: matched as one exact token.
    Ident(String),
    /// A plain Latin word.
    Word(String),
}

#[derive(Debug, Clone, Default)]
pub struct QueryPlan {
    pub parts: Vec<QueryPart>,
}

impl QueryPlan {
    /// True when this query needs the bigram index: it names Han text or an exact
    /// identifier. A pure-Latin query stays with the trigram index that already
    /// answered it, and an empty plan belongs to the caller's `LIKE` fallback.
    pub fn wants_segmented_index(&self) -> bool {
        self.parts
            .iter()
            .any(|part| matches!(part, QueryPart::Han(_) | QueryPart::Ident(_)))
    }

    pub fn texts(&self) -> Vec<&str> {
        self.parts
            .iter()
            .map(|part| match part {
                QueryPart::Han(text) | QueryPart::Ident(text) | QueryPart::Word(text) => {
                    text.as_str()
                }
            })
            .collect()
    }
}

/// A character that ends a token but is not part of one.
fn is_separator(ch: char) -> bool {
    !ch.is_alphanumeric() && !matches!(ch, '_' | '-' | '.' | '$')
}

/// A token that names something exactly: hex literal, `$DID`, part number.
pub fn is_identifier(token: &str) -> bool {
    if !token.chars().any(|ch| ch.is_ascii_digit()) {
        return false;
    }
    if let Some(rest) = token.strip_prefix('$') {
        return rest.len() == 2 && rest.chars().all(|ch| ch.is_ascii_hexdigit());
    }
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("0x") {
        return rest.len() >= 2 && rest.chars().all(|ch| ch.is_ascii_hexdigit());
    }
    let has_letter = token.chars().any(|ch| ch.is_ascii_alphabetic());
    has_letter
        && token.len() >= 4
        && token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.'))
}

fn flush_word(parts: &mut Vec<QueryPart>, word: &mut String) {
    let candidate = word.trim_matches(|ch: char| matches!(ch, '.' | '-' | '_'));
    if !candidate.is_empty() && candidate.chars().any(|ch| ch.is_alphanumeric()) {
        if is_identifier(candidate) {
            parts.push(QueryPart::Ident(candidate.to_string()));
        } else {
            parts.push(QueryPart::Word(candidate.to_string()));
        }
    }
    word.clear();
}

fn flush_han_part(parts: &mut Vec<QueryPart>, han: &mut Vec<char>) {
    if han.len() >= 2 {
        parts.push(QueryPart::Han(han.iter().collect()));
    }
    han.clear();
}

/// Split a query the way the index splits a document.
///
/// A lone Han character is dropped rather than guessed at: no bigram exists for
/// it, so the caller's `LIKE` fallback (the pre-existing behaviour for very
/// short queries) answers instead.
pub fn plan_query(query: &str) -> QueryPlan {
    let mut parts = Vec::new();
    let mut han: Vec<char> = Vec::new();
    let mut word = String::new();
    for ch in query.chars() {
        if is_han(ch) {
            flush_word(&mut parts, &mut word);
            han.push(ch);
        } else if ch.is_whitespace() || is_separator(ch) {
            flush_han_part(&mut parts, &mut han);
            flush_word(&mut parts, &mut word);
        } else {
            flush_han_part(&mut parts, &mut han);
            word.push(ch);
        }
    }
    flush_han_part(&mut parts, &mut han);
    flush_word(&mut parts, &mut word);
    QueryPlan { parts }
}

/// A term harvested from a document for the exact-identifier dictionary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedTerm {
    pub term: String,
    pub kind: String,
    pub canonical: String,
}

/// A harvested term plus the code-point span it was found at.
///
/// The recipe book has to quote a document back (`doc:start-end`), and off-by-one
/// in a span is a quoted contract entry that no longer reads as the source did.
/// Offsets are therefore code points, the same unit every other knowledge column
/// uses (see [`super::text::char_len`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpannedTerm {
    pub term: String,
    pub kind: String,
    pub canonical: String,
    pub char_start: usize,
    pub char_end: usize,
}

/// Bound on the terms one chunk may contribute; a table of hex dumps would
/// otherwise fill the dictionary with noise.
pub const MAX_TERMS_PER_TEXT: usize = 256;

fn hex_literal() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)0x[0-9a-f]{2,8}").expect("hex literal regex"))
}

fn short_hex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\$[0-9A-Fa-f]{2}").expect("short hex regex"))
}

fn did_decimal() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\bdid\s*[:：=]?\s*(\d{1,5})\b").expect("did regex"))
}

fn model_name() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // Uppercase letters only: a period such as `100ms` is not a part number,
    // while `DH1798` and `FEF100` are.
    RE.get_or_init(|| {
        Regex::new(r"\b(?:[A-Z]{2,6}[0-9]{2,6}|[0-9]{2,4}[A-Z]{2,6})\b").expect("model regex")
    })
}

/// Context that has to stand next to a part number before it is one.
///
/// The regex on its own cannot tell a part number from a terminal clamp
/// (`KL15`), an ingress-protection rating (`IP67`) or a test-report id
/// (`TSR015`) — unit 5 measured all three sitting in the recipe book as `model`.
/// A model number is a model number only when the document says so.
fn model_context() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)型号规格|型号|料号|part\s*(?:number|no\.?|#)|\bp/n\b|\bpn\b|\bmodel\b")
            .expect("model context regex")
    })
}

/// The text around a match: up to 40 characters either side.
///
/// A label is often on the line above its value (`型号：` then `DH1798`), so the
/// window is wider than the match but far narrower than a paragraph.
fn context_window(text: &str, byte_start: usize, byte_end: usize) -> &str {
    let mut low = byte_start;
    for _ in 0..40 {
        match text[..low].chars().next_back() {
            Some(ch) => low -= ch.len_utf8(),
            None => break,
        }
    }
    let mut high = byte_end;
    for _ in 0..40 {
        match text[high..].chars().next() {
            Some(ch) => high += ch.len_utf8(),
            None => break,
        }
    }
    &text[low..high]
}

/// Term collector: dedupe by `(term, kind)`, keep the first span, cap the count.
struct Collector<'a> {
    text: &'a str,
    out: Vec<SpannedTerm>,
    seen: HashSet<(String, String)>,
}

impl<'a> Collector<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text,
            out: Vec::new(),
            seen: HashSet::new(),
        }
    }

    fn push(&mut self, byte_start: usize, term: &str, kind: &str, canonical: &str) {
        if self.out.len() >= MAX_TERMS_PER_TEXT {
            return;
        }
        let trimmed = term.trim();
        let canonical = canonical.trim();
        if trimmed.is_empty() || canonical.is_empty() || trimmed.chars().count() > 24 {
            return;
        }
        if !self.seen.insert((trimmed.to_string(), kind.to_string())) {
            return;
        }
        let char_start = self.text[..byte_start].chars().count();
        self.out.push(SpannedTerm {
            term: trimmed.to_string(),
            kind: kind.to_string(),
            canonical: canonical.to_string(),
            char_start,
            char_end: char_start + trimmed.chars().count(),
        });
    }

    fn finish(self) -> Vec<SpannedTerm> {
        self.out
    }
}

fn normal_hex(text: &str) -> String {
    let digits = text.trim_start_matches('$');
    let digits = digits
        .strip_prefix("0x")
        .or_else(|| digits.strip_prefix("0X"))
        .unwrap_or(digits);
    format!("0x{}", digits.to_ascii_lowercase())
}

/// Harvest exact identifiers with the code-point span each one came from.
///
/// Same rules as [`extract_terms`] — the first rule that fits decides the kind,
/// so `DID 0x22` lands as `did` and not as a bare hex value — and deduped the
/// same way: one entry per `(term, kind)`, at its first occurrence.
pub fn extract_terms_spanned(text: &str) -> Vec<SpannedTerm> {
    let mut collector = Collector::new(text);

    for found in hex_literal().find_iter(text) {
        let literal = found.as_str();
        let reversed: String = text[..found.start()].chars().rev().take(8).collect();
        let before = reversed.chars().rev().collect::<String>().to_lowercase();
        let kind = if before.contains("did") {
            "did"
        } else if before.contains("服务") || before.contains("service") || before.contains("sid")
        {
            "service"
        } else if literal.len() >= 9 {
            "message"
        } else {
            // A bare literal inside prose is a *value*, not a name. `0x00`/`0xFF`
            // are one signal's domain and `0x0000~0xFFFF` is a range, so neither
            // names a parameter; `0x22` becomes a DID only where the text says
            // DID. Unit 5 measured six `param` rows that were exactly these
            // literals, with no name, range or owner attached.
            continue;
        };
        collector.push(found.start(), literal, kind, &normal_hex(literal));
    }

    for found in short_hex().find_iter(text) {
        let literal = found.as_str();
        collector.push(found.start(), literal, "did", &normal_hex(literal));
    }

    for captures in did_decimal().captures_iter(text) {
        let Some(digits) = captures.get(1) else {
            continue;
        };
        let Ok(value) = digits.as_str().parse::<u32>() else {
            continue;
        };
        collector.push(
            digits.start(),
            digits.as_str(),
            "did",
            &format!("0x{value:02x}"),
        );
    }

    for found in model_name().find_iter(text) {
        let literal = found.as_str();
        let lower = literal.to_lowercase();
        if lower.starts_with("0x") {
            continue;
        }
        if !model_context().is_match(context_window(text, found.start(), found.end())) {
            continue;
        }
        collector.push(
            found.start(),
            literal,
            "model",
            &literal.to_ascii_uppercase(),
        );
    }

    collector.finish()
}

/// Harvest exact identifiers from a document chunk.
///
/// Rules, in the order they are applied — the first one that fits decides the
/// kind, so `DID 0x22` lands as `did` and not as a bare hex value:
///
/// * `0x` + 2..8 hex digits: `did` when the 8 characters before it contain
///   `did`, `service` when they contain `服务`/`service`/`sid`, `message` for a
///   seven-or-more-digit value (a 29-bit CAN id such as `0x18FEF100`). A bare
///   literal that fits none of those is a *value* and is not harvested — see
///   [`extract_terms_spanned`]. Canonical form is the lower-cased literal.
/// * `$` + 2 hex digits: `did`, canonical `0x..` (`$22` → `0x22`).
/// * `DID`/`did` + 1..5 decimal digits: `did`, canonical is the hex value
///   (`DID 34` → `0x22`), which is how a document and a diagnostic table end up
///   sharing one key.
/// * A part number — two to six letters and two to six digits with a word
///   boundary on both sides (`DH1798`), and only within 40 characters of
///   `型号`/`料号`/`part number`/`P/N`/`model`: `model`, canonical upper-cased.
pub fn extract_terms(text: &str) -> Vec<ExtractedTerm> {
    extract_terms_spanned(text)
        .into_iter()
        .map(|term| ExtractedTerm {
            term: term.term,
            kind: term.kind,
            canonical: term.canonical,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_han_runs_into_overlapping_bigrams() {
        assert_eq!(segment("过压保护"), "过压 压保 保护");
        assert_eq!(segment("过电压"), "过电 电压");
        assert_eq!(segment("压"), "压");
    }

    #[test]
    fn leaves_latin_and_identifiers_whole() {
        assert_eq!(segment("0x22"), "0x22");
        assert_eq!(segment("DH1798"), "DH1798");
        assert_eq!(segment("0x22 过压"), "0x22 过压");
        // No bigram ever straddles the Han/Latin boundary.
        assert_eq!(segment("过压0x22保护"), "过压 0x22 保护");
    }

    #[test]
    fn plans_han_identifiers_and_words_separately() {
        let plan = plan_query("过压 0x22 DH1798");
        assert_eq!(
            plan.parts,
            vec![
                QueryPart::Han("过压".to_string()),
                QueryPart::Ident("0x22".to_string()),
                QueryPart::Ident("DH1798".to_string()),
            ]
        );
        assert!(plan.wants_segmented_index());

        let words = plan_query("battery voltage");
        assert!(!words.wants_segmented_index());

        // A single Han character has no bigram and is dropped, not guessed.
        assert!(plan_query("压").parts.is_empty());
        assert!(!plan_query("读 DTC").wants_segmented_index());
    }

    #[test]
    fn token_expr_ands_bigrams_and_rejects_single_han() {
        assert_eq!(
            token_expr("过压保护").as_deref(),
            Some("\"过压\" AND \"压保\" AND \"保护\"")
        );
        assert_eq!(token_expr("0x22").as_deref(), Some("\"0x22\""));
        assert_eq!(token_expr("压"), None);
        assert_eq!(token_expr("   "), None);
        assert_eq!(
            any_of(&["过压".to_string(), "过电压".to_string()]).as_deref(),
            Some("((\"过压\") OR (\"过电\" AND \"电压\"))")
        );
    }

    #[test]
    fn extracts_identifiers_with_their_kind() {
        let terms = extract_terms("DID 0x22 读数据；服务 0x2E 写；报文 0x18FEF100；型号 DH1798");
        let kinds: Vec<(&str, &str)> = terms
            .iter()
            .map(|term| (term.term.as_str(), term.kind.as_str()))
            .collect();
        assert!(kinds.contains(&("0x22", "did")));
        assert!(kinds.contains(&("0x2E", "service")));
        assert!(kinds.contains(&("0x18FEF100", "message")));
        assert!(kinds.contains(&("DH1798", "model")));

        let decimal = extract_terms("DID 34");
        assert_eq!(decimal[0].canonical, "0x22");

        // A period is not a part number.
        assert!(!extract_terms("报文周期 100ms")
            .iter()
            .any(|term| term.kind == "model"));

        let short = extract_terms("读 $22 数据");
        assert!(short
            .iter()
            .any(|term| term.term == "$22" && term.kind == "did"));
    }

    #[test]
    fn a_part_number_needs_the_document_to_call_it_one() {
        // Unit 5's noise, verbatim: a clamp signal, a ground label, an ingress
        // rating and a test-report id are not model numbers.
        for text in ["KL15 硬线唤醒", "防护等级 IP67", "见 TSR015 报告"] {
            assert!(
                extract_terms(text).iter().all(|term| term.kind != "model"),
                "{text} must not yield a model"
            );
        }

        // With the label present it is one — on the same line or within the
        // 40-character window, because labels are often on the line above.
        assert!(extract_terms("型号：DH1798")
            .iter()
            .any(|term| term.term == "DH1798" && term.kind == "model"));
        let labelled = "part number\nXQ2200";
        assert!(extract_terms(labelled)
            .iter()
            .any(|term| term.term == "XQ2200" && term.kind == "model"));
    }

    #[test]
    fn a_bare_hex_literal_is_a_value_not_an_entry() {
        // `0x00`/`0xFF` are one signal's domain; `0x0000~0xFFFF` is a range.
        assert!(extract_terms("无效值 0x00 与 0xFF，范围 0x0000~0xFFFF").is_empty());
        // A prefixed one is still a DID, and a 29-bit CAN id is still a message.
        assert!(extract_terms("DID 0x22")
            .iter()
            .any(|term| term.term == "0x22" && term.kind == "did"));
        assert!(extract_terms("报文 0x18FEF100")
            .iter()
            .any(|term| term.term == "0x18FEF100" && term.kind == "message"));
    }

    #[test]
    fn log_lines_do_not_produce_bigrams() {
        let line = "2026-11-30 12:00:01 ERROR [CAN] frame 0x18FEF100 timeout";
        // Whitespace view only: the point is that no Han bigram is invented, and
        // the hex id stays one chunk instead of `0x18` `FE` `F1` `00`.
        assert_eq!(tokens(line).len(), 7);
        assert!(tokens(line).contains(&"0x18FEF100".to_string()));
        assert!(!tokens(line)
            .iter()
            .any(|token| token.chars().count() == 2 && token.chars().next().is_some_and(is_han)));
    }
}
