//! Character-counted string helpers.
//!
//! Python's `len(str)` counts code points and its slicing is code-point based,
//! so chunking has to be too: a `chars().count()` and a `char`-indexed slice are
//! what keep the chunk boundaries identical to the Python service. Byte offsets
//! would split a CJK character in half and change every downstream count.

/// `len(text)` in Python terms.
pub fn char_len(text: &str) -> usize {
    text.chars().count()
}

/// `text[start:end]` in Python terms.
pub fn slice_chars(text: &str, start: usize, end: usize) -> String {
    text.chars()
        .skip(start)
        .take(end.saturating_sub(start))
        .collect()
}

/// `text[-count:]` in Python terms.
pub fn tail_chars(text: &str, count: usize) -> String {
    if count == 0 {
        return String::new();
    }
    let total = char_len(text);
    if total <= count {
        return text.to_string();
    }
    slice_chars(text, total - count, total)
}

/// `text.replace("\r\n", "\n").replace("\r", "\n")`.
pub fn normalize_newlines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Characters of context a search result shows.
pub const SEARCH_EXCERPT_CHARS: usize = 400;

/// A fixed-size window of `content` around the first hit of any of `terms`.
///
/// Search used to excerpt the head of every chunk, so a hit that landed past
/// character 400 was invisible in the result the model reads: the row came back
/// claiming a match while the visible text contained none of it. The window is
/// centred on the earliest match instead, keeping a quarter of the width as
/// lead-in so the quoted line still reads in context.
///
/// A term that the content does not contain verbatim (`LIKE` matched a different
/// case, or the index matched a segmented bigram of a longer word) falls back to
/// the head, which is the previous behaviour.
pub fn excerpt_around(content: &str, terms: &[&str], width: usize) -> String {
    if width == 0 {
        return String::new();
    }
    let chars: Vec<char> = content.chars().collect();
    let total = chars.len();
    if total <= width {
        return content.to_string();
    }
    let position = earliest_hit(&chars, terms);
    let Some(position) = position else {
        return format!("{}…", chars[..width].iter().collect::<String>().trim_end());
    };
    let lead = width / 4;
    let start = position.saturating_sub(lead).min(total - width);
    let end = (start + width).min(total);
    let body: String = chars[start..end].iter().collect();
    let body = body.trim();
    let mut out = String::with_capacity(body.len() + 3);
    if start > 0 {
        out.push('…');
    }
    out.push_str(body);
    if end < total {
        out.push('…');
    }
    out
}

/// Code-point index of the earliest occurrence of any non-empty term.
fn earliest_hit(chars: &[char], terms: &[&str]) -> Option<usize> {
    let haystack: Vec<char> = chars
        .iter()
        .map(|ch| ch.to_lowercase().next().unwrap_or(*ch))
        .collect();
    let mut earliest: Option<usize> = None;
    for term in terms {
        let needle: Vec<char> = term
            .trim()
            .chars()
            .map(|ch| ch.to_lowercase().next().unwrap_or(ch))
            .collect();
        if needle.is_empty() || needle.len() > haystack.len() {
            continue;
        }
        if let Some(found) = haystack
            .windows(needle.len())
            .position(|window| window == needle.as_slice())
        {
            earliest = Some(match earliest {
                Some(best) => best.min(found),
                None => found,
            });
        }
    }
    earliest
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_code_points_not_bytes() {
        assert_eq!(char_len("单体电压"), 4);
        assert_eq!(slice_chars("单体电压", 1, 3), "体电");
        assert_eq!(tail_chars("单体电压", 2), "电压");
        assert_eq!(tail_chars("单体电压", 9), "单体电压");
    }

    #[test]
    fn normalizes_crlf_and_cr() {
        assert_eq!(normalize_newlines("a\r\nb\rc"), "a\nb\nc");
    }

    #[test]
    fn short_content_is_its_own_excerpt() {
        assert_eq!(
            excerpt_around("过压保护动作", &["过压"], 400),
            "过压保护动作"
        );
    }

    #[test]
    fn excerpt_centres_on_the_hit_instead_of_the_head() {
        let filler = "前置填充文字。".repeat(200); // 1400 chars, no hit
        let content = format!("{filler}命中关键词在这里。{filler}");
        let excerpt = excerpt_around(&content, &["命中关键词"], 400);

        assert!(excerpt.contains("命中关键词"), "the hit must be visible");
        assert!(excerpt.starts_with('…'), "the cut head is marked");
        assert!(excerpt.ends_with('…'), "the tail continues");

        let body: String = excerpt.trim_matches('…').chars().collect();
        assert!(body.chars().count() <= 400);
    }

    #[test]
    fn a_hit_at_the_end_keeps_the_lookahead_window() {
        let filler = "甲".repeat(1000);
        let content = format!("{filler}0x22");
        let excerpt = excerpt_around(&content, &["0x22"], 400);
        assert!(excerpt.starts_with('…'));
        assert!(excerpt.ends_with("0x22"));
        assert!(!excerpt.ends_with('…'));
    }

    #[test]
    fn a_term_absent_verbatim_falls_back_to_the_head() {
        let content = "乙".repeat(1000);
        let excerpt = excerpt_around(&content, &["过压"], 400);
        assert!(excerpt.starts_with('乙'));
        assert!(excerpt.ends_with('…'));
    }

    #[test]
    fn the_earliest_of_several_terms_wins() {
        let content = format!("{}{}{}", "甲".repeat(500), "DTC", "乙".repeat(500));
        let position = earliest_hit(&content.chars().collect::<Vec<_>>(), &["乙", "DTC"]);
        assert_eq!(position, Some(500));
    }
}
