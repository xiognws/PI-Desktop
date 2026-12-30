//! Bounded foreground Bash capture. Keep metadata out of the bytes handed
//! to background jobs, spilled to scratch or selected for the preview.
//!
//! The buffer holds the child's raw bytes, not decoded text. Windows shells and
//! tools emit localized output in the ANSI code page (GBK on a Chinese system),
//! so decoding per chunk into UTF-8 would replace every non-ASCII byte with U+FFFD
//! before the budget rules ever see it. Both the budget accounting and the exits
//! (`result`, `snapshot`, `preview`) therefore work on bytes and decode through
//! `native_text`, which picks the code page per line.
use std::collections::VecDeque;
use std::path::Path;

use super::{
    truncate_with_spill, Direction, OutputBudget, BUDGET_SHELL, CAPTURE_MAX_BYTES,
    CAPTURE_MAX_LINES, INTERNAL_RUNNER_ERROR_PREFIX,
};

pub(super) struct CapturedOutput {
    budget: OutputBudget,
    bytes: VecDeque<u8>,
    newlines: usize,
    omitted_bytes: u64,
    omitted_newlines: u64,
    omitted_partial_line: bool,
    runner_failed: bool,
    /// Set when the caller knows the content was cut before reaching this
    /// capture (a detached run, a resumed job). `result` reports it even when
    /// this buffer itself dropped nothing.
    pub(super) truncated: bool,
}

fn runner_error(text: &str) -> Option<(&str, &str)> {
    text.split_once(INTERNAL_RUNNER_ERROR_PREFIX)?
        .1
        .lines()
        .next()?
        .split_once('\t')
}

/// Byte counterpart of `clip_head`: keep at most `max` leading bytes without
/// starting the result inside a UTF-8 sequence.
fn clip_head_bytes(bytes: &[u8], max: usize) -> &[u8] {
    if bytes.len() <= max {
        return bytes;
    }
    let mut end = max;
    while end > 0 && bytes[end] & 0xc0 == 0x80 {
        end -= 1;
    }
    &bytes[..end]
}

impl CapturedOutput {
    pub(super) fn new(budget: OutputBudget) -> Self {
        Self {
            budget,
            bytes: VecDeque::new(),
            newlines: 0,
            omitted_bytes: 0,
            omitted_newlines: 0,
            omitted_partial_line: false,
            runner_failed: false,
            truncated: false,
        }
    }

    pub(super) fn push(&mut self, bytes: &[u8]) -> String {
        self.retain_bytes(bytes);
        // Streaming consumers (job notifications, live output) want text now, so
        // this one chunk is decoded on its own. A character split across two
        // chunks can still degrade here; `result` decodes the whole buffer and is
        // the authoritative text.
        native_text::decode_native_text(bytes)
    }

    pub(super) fn finish(&mut self) -> String {
        // Nothing is held back between chunks: `push` already forwarded each
        // chunk's text, and the trailing partial character (if any) belongs to
        // the next chunk rather than to a flush.
        String::new()
    }

    fn text(&mut self) -> String {
        native_text::decode_native_text(self.bytes.make_contiguous())
    }

    fn retain_bytes(&mut self, mut text: &[u8]) {
        if text.is_empty() {
            return;
        }
        // Probe exactly the original capture prefix for runner failures.
        // Pin that prefix on failure instead of allocating a second buffer
        // or interpreting arbitrary later command output as a runner error.
        if self.omitted_bytes == 0 {
            let mut head = if self.newlines == CAPTURE_MAX_LINES {
                &[][..]
            } else {
                clip_head_bytes(text, CAPTURE_MAX_BYTES - self.bytes.len())
            };
            let mut consumed = 0;
            for (index, &byte) in head.iter().enumerate() {
                if byte == b'\n' {
                    self.newlines += 1;
                    if self.newlines == CAPTURE_MAX_LINES {
                        consumed = index + 1;
                        break;
                    }
                }
            }
            if consumed > 0 {
                head = &head[..consumed];
            }
            self.bytes.extend(head);
            text = &text[head.len()..];
            if text.is_empty() {
                return;
            }
            if self.budget.direction == Direction::Tail {
                self.runner_failed = runner_error(&self.text()).is_some();
            }
        }
        if self.budget.direction == Direction::Head || self.runner_failed {
            self.omitted_bytes += text.len() as u64;
            self.omitted_newlines += text.iter().filter(|&&byte| byte == b'\n').count() as u64;
            self.omitted_partial_line = text.last() != Some(&b'\n');
            return;
        }

        // Evict before appending. Only scan the incoming and discarded
        // bytes, never shift or re-scan the retained window on each read.
        self.newlines += text.iter().filter(|&&byte| byte == b'\n').count();
        let mut len = self.bytes.len() + text.len();
        let max_newlines = CAPTURE_MAX_LINES - usize::from(text.last() != Some(&b'\n'));
        let mut discard = 0;
        // A UTF-8 continuation byte (10xxxxxx) cannot start the suffix.
        for &byte in self.bytes.iter().chain(text.iter()) {
            if len <= CAPTURE_MAX_BYTES && self.newlines <= max_newlines && byte & 0xc0 != 0x80 {
                break;
            }
            discard += 1;
            len -= 1;
            self.omitted_partial_line = byte != b'\n';
            if byte == b'\n' {
                self.newlines -= 1;
                self.omitted_newlines += 1;
            }
        }
        self.omitted_bytes += discard as u64;
        let buffered = discard.min(self.bytes.len());
        self.bytes.drain(..buffered);
        self.bytes.extend(&text[discard - buffered..]);
    }

    /// Authoritative text for this capture, plus whether it is incomplete.
    ///
    /// Unlike `snapshot` and `preview`, this decodes the whole retained buffer in
    /// one pass, so a localized (GBK) character split across two chunks still
    /// comes out right.
    pub(super) fn result(&mut self) -> (String, bool) {
        let mut text = self.text();
        let truncated = self.truncated || self.omitted_bytes > 0;
        if self.truncated {
            let lines = self.omitted_newlines + u64::from(self.omitted_partial_line);
            text.push_str(&format!(
                "\n\n[truncated: output exceeded {}KB or {} lines; omitted {} bytes and {} lines]",
                CAPTURE_MAX_BYTES / 1024,
                CAPTURE_MAX_LINES,
                self.omitted_bytes,
                lines,
            ));
        }
        (text, truncated)
    }

    pub(super) fn snapshot(&mut self) -> (String, bool) {
        (self.text(), self.omitted_bytes > 0)
    }

    pub(super) fn preview(
        mut self,
        scratch: Option<&Path>,
        label: &str,
    ) -> Result<(String, bool), (String, String)> {
        let budget = self.budget;
        if budget.direction == Direction::Tail && (self.omitted_bytes == 0 || self.runner_failed) {
            let decoded = self.text();
            if let Some((code, message)) = runner_error(&decoded) {
                return Err((code.to_owned(), message.to_owned()));
            }
        }
        let omission = (self.omitted_bytes > 0).then(|| {
            let end = match budget.direction {
                Direction::Head => "end",
                Direction::Tail => "start",
            };
            let bytes = self.omitted_bytes;
            let lines = self.omitted_newlines + u64::from(self.omitted_partial_line);
            let byte_unit = if bytes == 1 { "byte" } else { "bytes" };
            let line_unit = if lines == 1 { "line" } else { "lines" };
            format!(
                "Capture output exceeded {}KB or {} lines; omitted {bytes} {byte_unit} from the {end} ({lines} {line_unit} affected).",
                CAPTURE_MAX_BYTES / 1024, CAPTURE_MAX_LINES,
            )
        });
        let decoded = self.text();
        Ok(truncate_with_spill(
            &decoded,
            budget,
            scratch,
            label,
            omission.as_deref(),
        ))
    }
}

/// The default capture matches the foreground shell budget, so a caller that
/// only needs decoding (a test, or a resumed job) gets the same ceilings as a
/// live run instead of an unbounded buffer.
impl Default for CapturedOutput {
    fn default() -> Self {
        Self::new(BUDGET_SHELL)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::{clip_tail, BUDGET_SHELL, BUDGET_SHELL_ERR};

    #[test]
    fn captured_output_reports_what_it_omitted() {
        // The capture layer is what backs the spill file, so its ceiling and its
        // omission accounting are asserted here rather than through a tool call,
        // where the per-result budget would clip the evidence away.
        let mut captured = CapturedOutput::new(BUDGET_SHELL);
        let line = "y".repeat(1023);
        let mut pushed_lines = 0_usize;
        while pushed_lines * 1024 < CAPTURE_MAX_BYTES + 64 * 1024 {
            captured.push(format!("{line}\n").as_bytes());
            pushed_lines += 1;
        }
        assert!(captured.bytes.len() <= CAPTURE_MAX_BYTES);

        assert!(
            captured.omitted_bytes > 0 && captured.omitted_newlines > 0,
            "omissions accounted: {} bytes / {} lines",
            captured.omitted_bytes,
            captured.omitted_newlines
        );
        let (text, truncated) = captured.preview(None, "test").unwrap();
        assert!(truncated);
        assert!(
            text.contains(&format!(
                "output exceeded {}KB or {} lines",
                CAPTURE_MAX_BYTES / 1024,
                CAPTURE_MAX_LINES
            )),
            "marker names the real ceilings"
        );
        // Retention is bounded by bytes, and the ceiling sits above the result
        // budget so a spilled copy can be fuller than the excerpt it backs.
        const { assert!(CAPTURE_MAX_BYTES > BUDGET_SHELL.max_bytes) };
        const { assert!(CAPTURE_MAX_LINES > BUDGET_SHELL.max_lines) };
    }

    fn capture(text: &str) -> CapturedOutput {
        let mut stream = CapturedOutput::new(BUDGET_SHELL_ERR);
        for chunk in text.as_bytes().chunks(8192) {
            stream.push(chunk);
        }
        stream.finish();
        stream
    }

    #[test]
    fn stderr_spill_is_full_only_through_the_exact_byte_limit() {
        let marker = "FINAL_ERROR";
        for size in [200 * 1024, CAPTURE_MAX_BYTES, CAPTURE_MAX_BYTES + 1] {
            let raw = "x".repeat(size - marker.len()) + marker;
            let dir = tempfile::tempdir().unwrap();
            let (preview, cut) = capture(&raw).preview(Some(dir.path()), "stderr").unwrap();
            assert!(cut && preview.ends_with(marker));
            assert_eq!(
                preview.contains("Full output saved"),
                size <= CAPTURE_MAX_BYTES
            );
            assert_eq!(
                preview.contains("Partial output saved"),
                size > CAPTURE_MAX_BYTES
            );
            let spill = std::fs::read_dir(dir.path().join("tool-output"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap();
            let saved = std::fs::read_to_string(spill.path()).unwrap();
            assert_eq!(saved, &raw[size.saturating_sub(CAPTURE_MAX_BYTES)..]);
        }
    }

    #[test]
    fn stderr_marker_locates_the_preview_before_trailing_blanks() {
        let raw = "x\n".repeat(4000) + "FINAL_ERROR\n\n";
        let (preview, _) = capture(&raw).preview(None, "stderr").unwrap();
        let (marker, body) = preview.split_once("\n\n").unwrap();
        assert!(marker.contains("kept lines 2-4001 of 4002"));
        assert_eq!(body, "x\n".repeat(3999) + "FINAL_ERROR");

        let raw = "FINAL_ERROR\n".to_owned() + &" \t\r\n".repeat(4000);
        let (preview, _) = capture(&raw).preview(None, "stderr").unwrap();
        assert!(preview.contains("kept line 1 of 4001"));
        assert!(preview.ends_with("FINAL_ERROR"));
    }

    #[test]
    fn capture_marker_counts_affected_lines_for_partial_cuts() {
        let raw = "x".repeat(CAPTURE_MAX_BYTES + 1);
        let (preview, _) = capture(&raw).preview(None, "stderr").unwrap();
        assert!(preview.contains("omitted 1 byte from the start (1 line affected)"));

        let mut stdout = CapturedOutput::new(BUDGET_SHELL);
        stdout.push(raw.as_bytes());
        stdout.push(b"y\nz");
        let (preview, _) = stdout.preview(None, "stdout").unwrap();
        assert!(preview.contains("omitted 4 bytes from the end (2 lines affected)"));
    }

    #[test]
    fn stderr_line_limit_rolls_across_the_background_snapshot() {
        let mut stream = CapturedOutput::new(BUDGET_SHELL_ERR);
        stream.push("x\n".repeat(CAPTURE_MAX_LINES).as_bytes());
        assert!(!stream.snapshot().1);
        stream.push(b"before\n");
        let (initial, cut) = stream.snapshot();
        assert!(cut && initial.ends_with("before\n"));
        assert_eq!(initial.lines().count(), CAPTURE_MAX_LINES);
        assert!(!initial.contains("[truncated:"));
        assert_eq!(stream.push(b"after"), "after");
        let (preview, cut) = stream.preview(None, "stderr").unwrap();
        assert!(cut && preview.ends_with("before\nafter"));
        assert!(preview.contains("omitted 4 bytes from the start (2 lines affected)"));
        assert_eq!(
            preview.split_once("\n\n").unwrap().1.lines().count(),
            BUDGET_SHELL_ERR.max_lines
        );
    }

    #[test]
    fn stderr_clips_the_last_nonempty_line_even_when_spill_fails() {
        let file = tempfile::NamedTempFile::new().unwrap();
        for ending in ["", "\n", "\r\n\r\n", "\n\n\n", "\n \t\n"] {
            let raw = "错".repeat(210_000) + "FINAL_ERROR" + ending;
            let mut stream = capture(&raw);
            let (saved, cut) = stream.snapshot();
            assert!(cut && saved.len() <= CAPTURE_MAX_BYTES && raw.ends_with(&saved));
            let (preview, cut) = stream.preview(Some(file.path()), "stderr").unwrap();
            assert!(cut && !preview.contains("saved to"));
            let body = preview.split_once("\n\n").unwrap().1;
            assert!(body.len() <= BUDGET_SHELL_ERR.max_bytes);
            assert_eq!(body, clip_tail(raw.trim_end(), BUDGET_SHELL_ERR.max_bytes));
        }
    }

    #[test]
    fn runner_failure_survives_eviction_even_with_a_split_prefix() {
        let mut stream = CapturedOutput::new(BUDGET_SHELL_ERR);
        stream.push(b"PI_DESKTOP_RUN");
        stream.push(b"NER_ERROR\tPROCESS_RESOURCE_EXHAUSTED\tbusy\n");
        stream.push(&vec![b'x'; CAPTURE_MAX_BYTES + 1]);
        assert_eq!(
            stream.preview(None, "stderr").unwrap_err(),
            ("PROCESS_RESOURCE_EXHAUSTED".into(), "busy".into())
        );
    }
}
