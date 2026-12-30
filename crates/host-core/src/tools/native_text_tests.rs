//! The Bash capture and the line scan decode through `native_text`, so a child
//! that never chose an encoding writes the ANSI code page and the tool reads it
//! back as Chinese instead of one replacement character per byte.

use super::{CapturedOutput, LineReader};
use std::io::BufReader;

/// The result the capture accumulator hands to the transcript.
#[test]
fn captured_output_decodes_gbk_instead_of_replacement_characters() {
    let mut capture = CapturedOutput::default();
    // "本炸" in GBK. A lossy UTF-8 read answers one replacement character per
    // byte, so these 4 bytes become 4 U+FFFD.
    capture.push(b"\xb1\xbe\xd5\xa8");
    let (text, truncated) = capture.result();
    assert_eq!(text, "本炸");
    assert!(!truncated);
    assert!(
        !text.contains('\u{fffd}'),
        "a GBK capture must not carry replacement characters: {text:?}"
    );
}

/// One buffer can hold two encodings, because two tools wrote into it. This is
/// why the decision is per line rather than per buffer.
#[test]
fn captured_output_decodes_mixed_encodings_line_by_line() {
    let mut capture = CapturedOutput::default();
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"utf8 ");
    bytes.extend_from_slice("中文".as_bytes());
    bytes.push(b'\n');
    bytes.extend_from_slice(b"\xd6\xd0\xce\xc4 gbk\n");
    capture.push(&bytes);
    let (text, _) = capture.result();
    assert_eq!(text, "utf8 中文\n中文 gbk\n");
}

/// The truncation note still lands after decoding.
#[test]
fn captured_output_keeps_the_truncation_note_when_it_decoded_gbk() {
    let mut capture = CapturedOutput::default();
    capture.push(b"\xd6\xd0\xce\xc4");
    capture.truncated = true;
    let (text, truncated) = capture.result();
    assert!(truncated);
    assert!(text.starts_with("中文"), "{text:?}");
    assert!(text.contains("[truncated:"), "{text:?}");
}

/// The line scanner shares the same decode, so Grep and Read see it too.
#[test]
fn line_reader_decodes_a_gbk_line() {
    let mut reader = LineReader {
        reader: BufReader::new(b"\xd6\xd0\xce\xc4 line\n" as &[u8]),
    };
    let line = reader.next_line(1_000).unwrap().expect("one line");
    assert_eq!(line.text, "中文 line");
    assert!(!line.clipped);
}

/// The old per-byte lossy answer, pinned so the regression stays visible.
#[test]
fn the_lossy_answer_would_have_lost_every_gbk_character() {
    let lossy = String::from_utf8_lossy(b"\xd6\xd0\xce\xc4");
    assert_ne!(lossy, "中文");
    assert_eq!(lossy.chars().filter(|c| *c == '\u{fffd}').count(), 4);
}
