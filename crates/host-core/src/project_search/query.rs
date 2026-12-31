//! Query layer for project-wide search.
//!
//! Two decisions live here: [`PathMatcher`] answers "may the walk offer this
//! file?", and [`SearchQuery`] answers "does this line contain a hit, and
//! where?". Neither touches the file system, so both are cheap to unit test.
//!
//! Include patterns are globs relative to the project root and are matched as
//! written: `*` does not cross a `/`, so a cross-directory pattern needs
//! `**/`. Exclude patterns always win over include patterns — a file that
//! matches both is excluded, because "ignore this" is the stronger statement.

use anyhow::{Context, Result};
use globset::{Glob, GlobSet, GlobSetBuilder};
use regex::{Regex, RegexBuilder};

/// Longest line we keep verbatim in a match excerpt. A minified bundle is one
/// multi-megabyte line; keeping it whole would inflate the reply and stall the
/// renderer for no reader benefit.
pub const MAX_LINE_BYTES: usize = 4096;

/// Decides which project-relative paths a search may look at.
#[derive(Debug, Clone)]
pub struct PathMatcher {
    include: GlobSet,
    has_include: bool,
    exclude: GlobSet,
    has_exclude: bool,
}

impl PathMatcher {
    /// Build a matcher from glob lists. An empty include list means "any file";
    /// an empty exclude list means "exclude nothing".
    pub fn new(include: &[String], exclude: &[String]) -> Result<Self> {
        Ok(Self {
            include: build_set(include)?,
            has_include: !include.is_empty(),
            exclude: build_set(exclude)?,
            has_exclude: !exclude.is_empty(),
        })
    }

    /// `rel` must use `/` separators, relative to the project root.
    pub fn is_match(&self, rel: &str) -> bool {
        if self.has_include && !self.include.is_match(rel) {
            return false;
        }
        if self.has_exclude && self.exclude.is_match(rel) {
            return false;
        }
        true
    }
}

fn build_set(patterns: &[String]) -> Result<GlobSet> {
    let mut builder = GlobSetBuilder::new();
    for raw in patterns {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let glob = Glob::new(trimmed).with_context(|| format!("invalid glob: {trimmed}"))?;
        builder.add(glob);
    }
    builder.build().context("failed to build glob set")
}

/// How the pattern is interpreted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryMode {
    /// Literal substring.
    Text,
    /// Regular expression.
    Regex,
}

/// A compiled content query.
#[derive(Debug, Clone)]
pub struct SearchQuery {
    needle: String,
    mode: QueryMode,
    case_sensitive: bool,
    whole_word: bool,
    /// Set for the Unicode case-insensitive path, where a lowercase fold can
    /// change byte lengths and so cannot be aligned back to the haystack.
    /// A regex match reports offsets into the original text, so it can.
    unicode_fold: Option<Regex>,
}

impl SearchQuery {
    pub fn new(
        pattern: &str,
        mode: QueryMode,
        case_sensitive: bool,
        whole_word: bool,
    ) -> Result<Self> {
        if pattern.is_empty() {
            anyhow::bail!("search pattern is empty");
        }
        let unicode_fold = match mode {
            QueryMode::Regex => Some(
                RegexBuilder::new(pattern)
                    .case_insensitive(!case_sensitive)
                    .multi_line(true)
                    .crlf(true)
                    .build()
                    .with_context(|| format!("invalid regex: {pattern}"))?,
            ),
            QueryMode::Text => {
                if !case_sensitive && !pattern.is_ascii() {
                    // Folding non-ASCII text changes byte lengths, so match the
                    // original bytes through a case-insensitive escaped regex.
                    Some(
                        RegexBuilder::new(&regex::escape(pattern))
                            .case_insensitive(true)
                            .multi_line(true)
                            .crlf(true)
                            .build()
                            .context("failed to build case-insensitive literal matcher")?,
                    )
                } else {
                    None
                }
            }
        };
        Ok(Self {
            needle: pattern.to_string(),
            mode,
            case_sensitive,
            whole_word,
            unicode_fold,
        })
    }

    /// Byte ranges of every non-overlapping hit in one line.
    pub fn find_in_line(&self, line: &str) -> Vec<(usize, usize)> {
        let raw = match (&self.unicode_fold, self.mode) {
            (Some(re), _) => re
                .find_iter(line)
                .map(|m| (m.start(), m.end()))
                .collect::<Vec<_>>(),
            (None, QueryMode::Regex) => {
                // Unreachable for regex mode (unicode_fold is always Some), but
                // keep the arm total rather than panicking.
                return Vec::new();
            }
            (None, QueryMode::Text) => self.find_literal(line),
        };
        if self.whole_word {
            raw.into_iter()
                .filter(|(start, end)| is_whole_word(line, *start, *end))
                .collect()
        } else {
            raw
        }
    }

    fn find_literal(&self, line: &str) -> Vec<(usize, usize)> {
        let mut out = Vec::new();
        if self.case_sensitive {
            let mut from = 0;
            while let Some(idx) = line[from..].find(&self.needle) {
                let start = from + idx;
                let end = start + self.needle.len();
                out.push((start, end));
                from = end.max(start + 1);
                if from >= line.len() {
                    break;
                }
            }
            return out;
        }
        // ASCII-only at this point: `to_ascii_lowercase` preserves byte lengths,
        // so offsets computed on the folded copy address the original line.
        let hay = line.to_ascii_lowercase();
        let needle = self.needle.to_ascii_lowercase();
        let mut from = 0;
        while let Some(idx) = hay[from..].find(&needle) {
            let start = from + idx;
            let end = start + needle.len();
            out.push((start, end));
            from = end.max(start + 1);
            if from >= hay.len() {
                break;
            }
        }
        out
    }
}

/// A hit counts as a whole word when the bytes just outside it are not word
/// characters. Byte-level is deliberate: a multi-byte character never looks
/// like an ASCII word byte, which is what we want at a boundary.
fn is_whole_word(line: &str, start: usize, end: usize) -> bool {
    let bytes = line.as_bytes();
    let before_ok = start == 0 || !is_word_byte(bytes[start - 1]);
    let after_ok = end >= bytes.len() || !is_word_byte(bytes[end]);
    before_ok && after_ok
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matcher_allows_everything_when_empty() {
        let m = PathMatcher::new(&[], &[]).unwrap();
        assert!(m.is_match("src/main.rs"));
        assert!(m.is_match("README.md"));
    }

    #[test]
    fn matcher_restricts_to_include() {
        let m = PathMatcher::new(&["**/*.rs".into()], &[]).unwrap();
        assert!(m.is_match("src/main.rs"));
        assert!(m.is_match("main.rs"));
        assert!(!m.is_match("README.md"));
    }

    #[test]
    fn exclude_beats_include() {
        let m = PathMatcher::new(&["**/*.rs".into()], &["tests/**".into()]).unwrap();
        assert!(m.is_match("src/main.rs"));
        assert!(!m.is_match("tests/thing.rs"));
    }

    #[test]
    fn exclude_applies_without_include() {
        let m = PathMatcher::new(&[], &["target".into()]).unwrap();
        assert!(m.is_match("src/main.rs"));
        assert!(!m.is_match("target"));
    }

    #[test]
    fn literal_is_case_sensitive_on_request() {
        let q = SearchQuery::new("Foo", QueryMode::Text, true, false).unwrap();
        assert_eq!(q.find_in_line("foo Foo FOO"), vec![(4, 7)]);
    }

    #[test]
    fn literal_is_case_insensitive_by_default() {
        let q = SearchQuery::new("foo", QueryMode::Text, false, false).unwrap();
        assert_eq!(q.find_in_line("foo Foo FOO"), vec![(0, 3), (4, 7), (8, 11)]);
    }

    #[test]
    fn literal_reports_every_occurrence() {
        let q = SearchQuery::new("ab", QueryMode::Text, true, false).unwrap();
        assert_eq!(q.find_in_line("ababab"), vec![(0, 2), (2, 4), (4, 6)]);
    }

    #[test]
    fn whole_word_filters_partial_hits() {
        let q = SearchQuery::new("cat", QueryMode::Text, true, true).unwrap();
        assert_eq!(
            q.find_in_line("cat concatenate cat"),
            vec![(0, 3), (16, 19)]
        );
    }

    #[test]
    fn regex_reports_match_ranges() {
        let q = SearchQuery::new(r"fn\s+(\w+)", QueryMode::Regex, true, false).unwrap();
        let hits = q.find_in_line("pub fn main() {}");
        assert_eq!(hits, vec![(4, 11)]);
    }

    #[test]
    fn non_ascii_case_insensitive_keeps_offsets() {
        // "Ä" is two bytes in UTF-8; folding must not shift the reported range.
        let q = SearchQuery::new("ä", QueryMode::Text, false, false).unwrap();
        let line = "x Ä y";
        let hits = q.find_in_line(line);
        assert_eq!(hits.len(), 1);
        let (start, end) = hits[0];
        assert_eq!(&line[start..end], "Ä");
    }

    #[test]
    fn empty_pattern_is_rejected() {
        assert!(SearchQuery::new("", QueryMode::Text, true, false).is_err());
    }

    #[test]
    fn invalid_regex_is_rejected() {
        assert!(SearchQuery::new("(", QueryMode::Regex, true, false).is_err());
    }
}
