//! The scanner behind [`super::script_validate`]: Python text in, call sites and
//! field reads out.
//!
//! Deliberately not a parser. It knows three things about Python — string
//! literals, `#` comments, and rule-of-parentheses nesting — which is exactly what
//! is needed to stop a name inside a docstring from being read as a call. Every
//! function here returns "I do not know" (`None`, an empty list) rather than a
//! guess, because the validator's contract is that a miss costs nothing and a
//! false report costs the mechanism's credibility.
//!
//! Names are read with Python 3's own identifier rule, not ASCII: `主驾门解锁驱动()`
//! is a call in a Python file, and a scanner that only knows `[A-Za-z_]` reports a
//! contract written in Chinese as unusable. The second shape a name can take — a
//! string argument of a call that addresses the device, `dut.can_send("CAN-H")` —
//! is read from the original text at the argument positions [`mask_code`] blanked,
//! which is why it can carry CJK and a hyphen without letting a docstring or a
//! `CASE_TITLE = "..."` constant become a citation.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use regex::Regex;

/// One `name(...)` in the source.
pub(super) struct CallSite {
    pub offset: usize,
    pub name: String,
    /// Byte offset of the `(` that opens the argument list.
    pub open: usize,
    /// `None` when the argument list cannot be counted: unpacking, `lambda`, a
    /// comprehension, or unbalanced parentheses.
    pub arguments: Option<Vec<String>>,
}

/// One string literal used as an argument of a call that addresses the device:
/// `dut.can_send("CAN-H")` → `CAN-H`.
pub(super) struct NamedLiteral {
    /// Byte offset of the call site, so the caller can report the line the
    /// argument is on.
    pub offset: usize,
    pub text: String,
}

/// Replace string literals, triple-quoted blocks and `#` comments with spaces,
/// keeping byte offsets and newlines intact.
///
/// Everything downstream reads this copy, so a name that only appears inside a
/// docstring or a comment can never produce a violation and a `)` inside a string
/// can never unbalance a call. An unterminated single-line string is abandoned at
/// the end of its line instead of swallowing the rest of the file.
pub(super) fn mask_code(source: &str) -> String {
    #[derive(Clone, Copy, PartialEq)]
    enum State {
        Code,
        LineComment,
        Quoted(u8),
        Triple(u8),
    }
    fn blank(out: &mut [u8], at: usize, count: usize) {
        for slot in out.iter_mut().skip(at).take(count) {
            if *slot != b'\n' {
                *slot = b' ';
            }
        }
    }

    let bytes = source.as_bytes();
    let mut out = bytes.to_vec();
    let mut state = State::Code;
    let mut index = 0usize;
    while index < bytes.len() {
        let byte = bytes[index];
        let width = char_width(byte);
        match state {
            State::Code => {
                if byte == b'#' {
                    blank(&mut out, index, 1);
                    state = State::LineComment;
                    index += 1;
                } else if byte == b'"' || byte == b'\'' {
                    let triple = index + 2 < bytes.len()
                        && bytes[index + 1] == byte
                        && bytes[index + 2] == byte;
                    if triple {
                        blank(&mut out, index, 3);
                        state = State::Triple(byte);
                        index += 3;
                    } else {
                        blank(&mut out, index, 1);
                        state = State::Quoted(byte);
                        index += 1;
                    }
                } else {
                    index += width;
                }
            }
            State::LineComment => {
                if byte == b'\n' {
                    state = State::Code;
                    index += 1;
                } else {
                    blank(&mut out, index, 1);
                    index += 1;
                }
            }
            State::Quoted(quote) => {
                if byte == b'\\' {
                    let count = 2.min(bytes.len() - index);
                    blank(&mut out, index, count);
                    index += count;
                } else if byte == quote {
                    blank(&mut out, index, 1);
                    state = State::Code;
                    index += 1;
                } else if byte == b'\n' {
                    state = State::Code;
                    index += 1;
                } else {
                    blank(&mut out, index, width);
                    index += width;
                }
            }
            State::Triple(quote) => {
                if byte == b'\\' {
                    let count = 2.min(bytes.len() - index);
                    blank(&mut out, index, count);
                    index += count;
                } else if byte == quote
                    && index + 2 < bytes.len()
                    && bytes[index + 1] == quote
                    && bytes[index + 2] == quote
                {
                    blank(&mut out, index, 3);
                    state = State::Code;
                    index += 3;
                } else {
                    blank(&mut out, index, width);
                    index += width;
                }
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| source.to_string())
}

fn char_width(byte: u8) -> usize {
    if byte < 0x80 {
        1
    } else if byte < 0xE0 {
        2
    } else if byte < 0xF0 {
        3
    } else {
        4
    }
}

/// Python's identifier rule, as far as the scanner needs it: a letter (CJK
/// included) or `_` to start, then letters, digits or `_`.
///
/// `char::is_alphabetic` is the closest stable approximation of `XID_Start` the
/// standard library offers, and it is exact for the two alphabets this product
/// meets — ASCII and Han. It is also what makes a Chinese contract name callable
/// at all; the ASCII-only class it replaces read `主驾门解锁驱动` as no word.
pub(super) fn is_identifier_start(character: char) -> bool {
    character == '_' || character.is_alphabetic()
}

pub(super) fn is_identifier_continue(character: char) -> bool {
    character == '_' || character.is_alphanumeric()
}

/// Whether `text` is a single Python identifier: `ReadVin`, `主驾门解锁驱动`.
/// A name with a space, a hyphen or a slash is not — and must not be treated as
/// one, or `CAN-H` would silently become the two names `CAN` and `H`.
pub(super) fn is_identifier(text: &str) -> bool {
    let mut characters = text.chars();
    let Some(first) = characters.next() else {
        return false;
    };
    is_identifier_start(first) && characters.all(is_identifier_continue)
}

/// Every call site in the masked text. `def Name(` and `class Name(` are
/// definitions, not calls.
///
/// A hand-written scan rather than a regex: the identifier class is
/// Unicode-aware and a byte-oriented regex over UTF-8 text needs the same
/// boundary care anyway, so the explicit loop is shorter than the character class
/// it would take to express this.
pub(super) fn call_sites(masked: &str) -> Vec<CallSite> {
    let bytes = masked.as_bytes();
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let Some(character) = masked[cursor..].chars().next() else {
            break;
        };
        if !is_identifier_start(character) {
            cursor += character.len_utf8();
            continue;
        }
        // A name starts a word only when the byte before it does not continue one:
        // `a.foo(` names `foo`, `defoo(` names `defoo`.
        let starts_word = cursor == 0 || !continues_identifier_byte(bytes, cursor);
        if !starts_word {
            cursor += character.len_utf8();
            continue;
        }
        let mut end = cursor;
        for (index, item) in masked[cursor..].char_indices() {
            if is_identifier_continue(item) {
                end = cursor + index + item.len_utf8();
            } else {
                break;
            }
        }
        let name = &masked[cursor..end];
        // Skip the spaces Python allows between the name and its `(`.
        let mut open = end;
        while open < bytes.len() && (bytes[open] == b' ' || bytes[open] == b'\t') {
            open += 1;
        }
        if open < bytes.len() && bytes[open] == b'(' && !is_definition(masked, cursor) {
            out.push(CallSite {
                offset: cursor,
                name: name.to_string(),
                open,
                arguments: call_arguments(masked, open),
            });
        }
        cursor = end;
    }
    out
}

/// `def Name(` / `class Name(` — the name is being bound, not called.
fn is_definition(masked: &str, name_offset: usize) -> bool {
    let before = masked[..name_offset].trim_end();
    ["def", "class"]
        .iter()
        .any(|keyword| before.ends_with(keyword))
}

/// Whether the byte at `offset` continues the identifier that precedes it.
fn continues_identifier_byte(bytes: &[u8], offset: usize) -> bool {
    if offset == 0 {
        return false;
    }
    // A UTF-8 continuation byte means the preceding character is not ASCII, so it
    // cannot be `_` or an ASCII letter: for `a中` the byte before `中` is `a`.
    let previous = bytes[offset - 1];
    if previous == b'_' || previous.is_ascii_alphanumeric() {
        return true;
    }
    previous >= 0x80
}

fn call_arguments(masked: &str, open: usize) -> Option<Vec<String>> {
    let close = matching_close(masked, open)?;
    let inner = &masked[open + 1..close];
    if inner.contains("lambda") || inner.contains(" for ") {
        return None;
    }
    let mut arguments: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut depth = 0i32;
    for character in inner.chars() {
        match character {
            '(' | '[' | '{' => {
                depth += 1;
                current.push(character);
            }
            ')' | ']' | '}' => {
                depth -= 1;
                current.push(character);
            }
            ',' if depth == 0 => {
                arguments.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(character),
        }
    }
    let tail = current.trim().to_string();
    if !tail.is_empty() {
        arguments.push(tail);
    }
    if arguments.iter().any(|argument| argument.starts_with('*')) {
        return None;
    }
    Some(arguments)
}

/// Byte offset of the `)` that closes the `(` at `open`, counting `(`, `[` and `{`
/// alike. `None` when the text is unbalanced, which is the scanner's "do not
/// know".
fn matching_close(masked: &str, open: usize) -> Option<usize> {
    let mut depth = 0i32;
    for (offset, byte) in masked.bytes().enumerate().skip(open) {
        match byte {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(offset);
                }
            }
            _ => {}
        }
    }
    None
}

/// The verbs whose string argument names the thing acted on rather than
/// describing it. Deliberately a list of *operations on a device*, not "any
/// function": `pytest.skip("...")` and `print("...")` take a sentence, and a
/// sentence that happens to contain a documented name is not a reference to it.
const NAMING_VERBS: [&str; 14] = [
    "call",
    "drive",
    "execute",
    "get",
    "invoke",
    "monitor",
    "notify",
    "query",
    "read",
    "request",
    "run",
    "send",
    "set",
    "unlock",
];

/// Receivers that are the device under test or its client. A call on one of these
/// is a device operation whatever it is named — `dut.check("单体电压超限")` reads a
/// documented condition, and refusing it would push the generator back to
/// inventing an API name for every Chinese entry.
const DEVICE_RECEIVERS: [&str; 6] = ["bench", "client", "dev", "device", "dut", "ecu"];

/// String literals passed to a call that addresses the device — the second shape
/// a documented name takes in a script: `dut.can_send("CAN-H")`,
/// `client.read_signal("单体电压")`.
///
/// Only an argument of a *call* counts, and only when the whole argument is one
/// quoted literal. That is what keeps the two shapes this module must not treat
/// as references out of the answer:
///
/// * a name inside a docstring or a comment never becomes a call site at all,
///   because `masked` has already blanked it;
/// * `CASE_TITLE = "CAN-H"` and `STEPS = ["..."]` are literals in an assignment,
///   not arguments, so the metadata every skeleton carries cannot cite the book
///   on its own.
///
/// The literal is read from `source` at the offsets `masked` kept, the way
/// [`field_accesses`] reads a `["field"]` name.
pub(super) fn named_string_arguments(masked: &str, source: &str) -> Vec<NamedLiteral> {
    let mut out = Vec::new();
    for call in call_sites(masked) {
        if !is_naming_call(masked, &call.name, call.offset) {
            continue;
        }
        let Some(close) = matching_close(masked, call.open) else {
            continue;
        };
        if close > source.len() {
            continue;
        }
        let mut depth = 0i32;
        let mut start = call.open + 1;
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for (offset, byte) in masked.bytes().enumerate().take(close).skip(call.open + 1) {
            match byte {
                b'(' | b'[' | b'{' => depth += 1,
                b')' | b']' | b'}' => depth -= 1,
                b',' if depth == 0 => {
                    spans.push((start, offset));
                    start = offset + 1;
                }
                _ => {}
            }
        }
        spans.push((start, close));
        for (from, to) in spans {
            let Some(argument) = source.get(from..to) else {
                continue;
            };
            if let Some(text) = whole_string_literal(argument) {
                out.push(NamedLiteral {
                    offset: call.offset,
                    text,
                });
            }
        }
    }
    out
}

/// Whether this call is the kind whose argument names something: a device
/// receiver (`dut.…`) or an operation verb (`…send(…)`, `…read(…)`).
fn is_naming_call(masked: &str, name: &str, offset: usize) -> bool {
    let callee = name.rsplit('.').next().unwrap_or(name).to_lowercase();
    if NAMING_VERBS.contains(&callee.as_str()) {
        return true;
    }
    receiver_of(masked, offset)
        .map(|receiver| {
            DEVICE_RECEIVERS.contains(&receiver.to_lowercase().as_str())
        })
        .unwrap_or(false)
}

/// The name before the `.` that precedes `offset`: `dut.can_send(` → `dut`.
fn receiver_of(masked: &str, offset: usize) -> Option<String> {
    let trimmed = masked[..offset].trim_end();
    let head = trimmed.strip_suffix('.')?;
    let start = head
        .char_indices()
        .rev()
        .find(|(_, character)| !is_identifier_continue(*character))
        .map(|(index, character)| index + character.len_utf8())
        .unwrap_or(0);
    let name = &head[start..];
    if name.is_empty() {
        None
    } else {
        Some(name.to_string())
    }
}

/// `"CAN-H"` → `Some("CAN-H")`; `"a" + "b"`, `f"{x}"`, `b"..."` and a literal
/// with an escape are `None`: none of them is *one* name, and a partial match
/// would attribute a name the script never wrote.
fn whole_string_literal(argument: &str) -> Option<String> {
    let text = strip_keyword(argument);
    let bytes = text.as_bytes();
    if bytes.len() < 3 {
        return None;
    }
    let quote = bytes[0];
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    if bytes[bytes.len() - 1] != quote {
        return None;
    }
    let inner = &text[1..text.len() - 1];
    if inner.is_empty()
        || inner.contains(quote as char)
        || inner.contains('\\')
        || inner.contains('\n')
        || inner.contains('\r')
    {
        return None;
    }
    Some(inner.to_string())
}

/// `pattern="CAN-H"` → the literal, `pattern == x` → the whole text unchanged.
fn strip_keyword(argument: &str) -> &str {
    let text = argument.trim();
    let Some((left, right)) = text.split_once('=') else {
        return text;
    };
    if right.starts_with('=') {
        return text;
    }
    if is_identifier(left.trim()) {
        right.trim()
    } else {
        text
    }
}

/// `timeout_ms=1000` → `Some("timeout_ms")`. Comparisons (`x == 1`) are positional
/// arguments, not keywords.
pub(super) fn keyword_name(argument: &str) -> Option<String> {
    let (left, right) = argument.split_once('=')?;
    if right.starts_with('=') || argument.starts_with('=') {
        return None;
    }
    let name = left.trim();
    if is_identifier(name) {
        Some(name.to_string())
    } else {
        None
    }
}

/// `resp = client.ReadDataByIdentifier(...)` → `Some("resp")`. Only a plain
/// assignment through a dotted name qualifies; anything else is a call whose
/// result the validator will not claim to know.
pub(super) fn assigned_variable(masked: &str, call_offset: usize) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let pattern = RE.get_or_init(|| {
        Regex::new(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)*$")
            .expect("static pattern")
    });
    let line_start = masked[..call_offset]
        .rfind('\n')
        .map(|position| position + 1)
        .unwrap_or(0);
    let head = &masked[line_start..call_offset];
    pattern
        .captures(head)
        .and_then(|found| found.get(1))
        .map(|found| found.as_str().to_string())
}

/// Names the script defines itself — a model's own helper is not an unknown
/// callable. `\w` is Unicode-aware, so `def 主驾门解锁驱动():` is a definition here
/// just as `def read_vin():` is.
pub(super) fn defined_names(masked: &str) -> BTreeSet<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let pattern = RE.get_or_init(|| {
        Regex::new(r"\b(?:def|class)\s+(\w+)").expect("static pattern")
    });
    pattern
        .captures_iter(masked)
        .filter_map(|found| found.get(1))
        .map(|found| found.as_str().to_string())
        .collect()
}

/// `variable["field"]` and `variable.field` occurrences. The literal between the
/// brackets is read from the original text, because [`mask_code`] blanks it.
pub(super) fn field_accesses(masked: &str, source: &str, variable: &str) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let bytes = masked.as_bytes();
    let needle = variable.as_bytes();
    let mut cursor = 0usize;
    while let Some(position) = find_bytes(bytes, needle, cursor) {
        cursor = position + needle.len();
        let starts_word = position == 0 || !is_word_byte(bytes[position - 1]);
        let ends_word = cursor >= bytes.len() || !is_word_byte(bytes[cursor]);
        if !(starts_word && ends_word) || cursor >= source.len() {
            continue;
        }
        let rest = &source[cursor..];
        if let Some(after_bracket) = rest.strip_prefix('[') {
            if let Some(field) = literal_field(after_bracket) {
                out.push((cursor, field));
            }
        } else if let Some(after_dot) = rest.strip_prefix('.') {
            let name: String = after_dot
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if name.is_empty() {
                continue;
            }
            // `response.get(...)` is a method call, not a field read.
            if after_dot[name.len()..].trim_start().starts_with('(') {
                continue;
            }
            out.push((cursor + 1, name));
        }
    }
    out
}

fn literal_field(rest: &str) -> Option<String> {
    let end = rest.find(']')?;
    let text = rest[..end].trim();
    let text = text.trim_matches(|c| c == '\'' || c == '"');
    let simple = !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if simple {
        Some(text.to_string())
    } else {
        None
    }
}

fn find_bytes(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from >= haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|position| position + from)
}

fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// 1-based line number of a byte offset.
pub(super) fn line_of(masked: &str, offset: usize) -> usize {
    masked[..offset.min(masked.len())]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count()
        + 1
}

/// `L12: resp = client.ReadDataByIdentifier(0xF190)`.
pub(super) fn span_hint(lines: &[&str], line: usize) -> String {
    let text = lines
        .get(line.saturating_sub(1))
        .map(|text| text.trim())
        .unwrap_or("");
    format!("L{line}: {text}")
}

pub(super) fn line_contains(masked: &str, line: usize, needle: &str) -> bool {
    masked
        .lines()
        .nth(line.saturating_sub(1))
        .map(|text| text.contains(needle))
        .unwrap_or(false)
}

/// Keywords that make a hex literal a claim about an identifier rather than a
/// payload byte.
pub(super) fn line_mentions_identifier(masked: &str, line: usize) -> bool {
    let text = masked
        .lines()
        .nth(line.saturating_sub(1))
        .unwrap_or("")
        .to_lowercase();
    ["did", "service", "svc", "identifier", "服务", "数据标识"]
        .iter()
        .any(|keyword| text.contains(keyword))
}

/// `0xF190` → `Some("F190")`; `0x` alone or a non-hex tail → `None`.
pub(super) fn hex_digits(text: &str) -> Option<&str> {
    let trimmed = text.trim();
    let start = trimmed.find("0x").or_else(|| trimmed.find("0X"))?;
    if start > 0 && is_word_byte(trimmed.as_bytes()[start - 1]) {
        return None;
    }
    let rest = trimmed.get(start + 2..)?;
    let end = rest
        .find(|c: char| !c.is_ascii_hexdigit())
        .unwrap_or(rest.len());
    let digits = &rest[..end];
    if digits.is_empty() {
        None
    } else {
        Some(digits)
    }
}

/// Case and leading zeros do not change an identifier: `0x0F190` is `0xF190`.
pub(super) fn normalise_hex(digits: &str) -> String {
    let upper = digits.trim_start_matches('0').to_uppercase();
    if upper.is_empty() {
        "0".to_string()
    } else {
        upper
    }
}

/// Field and keyword tokens of a documented shape: `dict{code, value}` →
/// `dict`, `code`, `value`.
pub(super) fn tokens(text: &str) -> Vec<String> {
    text.split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|token| !token.is_empty())
        .map(|token| token.to_string())
        .collect()
}
