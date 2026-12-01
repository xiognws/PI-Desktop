//! The scanner behind [`super::script_validate`]: Python text in, call sites and
//! field reads out.
//!
//! Deliberately not a parser. It knows three things about Python — string
//! literals, `#` comments, and rule-of-parentheses nesting — which is exactly what
//! is needed to stop a name inside a docstring from being read as a call. Every
//! function here returns "I do not know" (`None`, an empty list) rather than a
//! guess, because the validator's contract is that a miss costs nothing and a
//! false report costs the mechanism's credibility.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use regex::Regex;

/// One `name(...)` in the source.
pub(super) struct CallSite {
    pub offset: usize,
    pub name: String,
    /// `None` when the argument list cannot be counted: unpacking, `lambda`, a
    /// comprehension, or unbalanced parentheses.
    pub arguments: Option<Vec<String>>,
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

/// Every call site in the masked text. `def Name(` and `class Name(` are
/// definitions, not calls.
pub(super) fn call_sites(masked: &str) -> Vec<CallSite> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let pattern =
        RE.get_or_init(|| Regex::new(r"[A-Za-z_][A-Za-z0-9_]*[ \t]*\(").expect("static pattern"));
    let mut out = Vec::new();
    for found in pattern.find_iter(masked) {
        let open = found.end() - 1;
        let name = masked[found.start()..open].trim_end().to_string();
        if name.is_empty() {
            continue;
        }
        let before = masked[..found.start()].trim_end();
        if before.ends_with("def") || before.ends_with("class") {
            continue;
        }
        out.push(CallSite {
            offset: found.start(),
            name,
            arguments: call_arguments(masked, open),
        });
    }
    out
}

fn call_arguments(masked: &str, open: usize) -> Option<Vec<String>> {
    let bytes = masked.as_bytes();
    let mut depth = 0i32;
    let mut close = None;
    for (offset, byte) in bytes.iter().enumerate().skip(open) {
        match byte {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => {
                depth -= 1;
                if depth == 0 {
                    close = Some(offset);
                    break;
                }
            }
            _ => {}
        }
    }
    let close = close?;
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

/// `timeout_ms=1000` → `Some("timeout_ms")`. Comparisons (`x == 1`) are positional
/// arguments, not keywords.
pub(super) fn keyword_name(argument: &str) -> Option<String> {
    let (left, right) = argument.split_once('=')?;
    if right.starts_with('=') || argument.starts_with('=') {
        return None;
    }
    let name = left.trim();
    let simple = !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    if simple {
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
/// callable.
pub(super) fn defined_names(masked: &str) -> BTreeSet<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let pattern = RE.get_or_init(|| {
        Regex::new(r"\b(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)").expect("static pattern")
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
