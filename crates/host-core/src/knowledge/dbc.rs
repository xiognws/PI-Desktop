//! A minimal DBC reader: the CAN matrix a real project ships.
//!
//! A DBC file is a plain-text database. `BO_` declares a frame, the `SG_` lines
//! under it declare its signals, and the `CM_`/`VAL_` sections further down carry
//! the comments and the value tables. The structure is regular enough to read
//! without a parser generator, and this module keeps exactly the four shapes a
//! recipe entry needs. Everything else (`BA_`, `BA_DEF_`, `SIG_GROUP_`,
//! `BO_TX_BU_`, the `NS_` name list, …) is tool configuration, not a contract
//! fact, and is skipped without an error.
//!
//! Two stages, because the extractor downstream only ever reads text:
//!
//! 1. [`to_text`] decodes the file and renders it as **the file's own lines**:
//!    every frame and signal line verbatim, immediately followed by the `CM_`
//!    line that comments it and the `VAL_` line that enumerates it. Those two
//!    sections sit at the end of a DBC file, so they are moved next to their
//!    owner — moved, never rewritten, which is what keeps a span into this text
//!    quotable against the source file.
//! 2. [`super::recipe_extract`] reads those lines back into contract drafts,
//!    through the same `chunk → extract → insert` path every other format uses.
//!
//! Encoding: a Chinese OEM matrix is written in GB18030 far more often than in
//! UTF-8 — the real 24 KB file this was built against is. Every other text format
//! in this crate refuses that (there is no GB18030 table in the frozen crate
//! set), but for a DBC the *structure* is ASCII and only the comments are not,
//! so refusing the file would throw away the whole matrix over its prose. On
//! Windows the operating system already owns that code page, so the bytes are
//! converted by the OS; where that is unavailable the file is refused rather
//! than imported as mojibake.

use std::collections::HashMap;
use std::sync::OnceLock;

use regex::Regex;

/// One `BO_ <id> <name>: <dlc> <sender>` line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MessageLine {
    /// The raw CAN identifier as the file writes it, decoded.
    pub id: u32,
    pub name: String,
    pub dlc: String,
    pub sender: String,
}

/// One `SG_ <name> [mux] : <start>|<len>@<order><sign> (f,o) [min|max] "unit"
/// <receivers>` line, split into the fields an author copies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignalLine {
    pub name: String,
    pub start: String,
    pub len: String,
    /// `0` is Motorola (big endian), `1` is Intel (little endian).
    pub byte_order: String,
    /// `+` unsigned, `-` signed.
    pub sign: String,
    pub factor: String,
    pub offset: String,
    pub min: String,
    pub max: String,
    pub unit: String,
    pub receivers: String,
}

impl SignalLine {
    /// `u8` / `i16`: the type an unpacking helper is generated from.
    pub fn data_type(&self) -> String {
        let prefix = if self.sign == "-" { 'i' } else { 'u' };
        format!("{prefix}{}", self.len)
    }
}

/// One `CM_ BO_ …` or `CM_ SG_ …` line: the comment of a frame or a signal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommentLine {
    pub id: u32,
    /// `None` for a frame comment, `Some(signal)` for a signal comment.
    pub signal: Option<String>,
    pub text: String,
}

/// One `VAL_ <id> <signal> <value> "<label>" …` line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValuesLine {
    pub id: u32,
    pub signal: String,
    pub pairs: Vec<(String, String)>,
}

impl ValuesLine {
    /// `0=NoCrash, 1=crash` — the value domain as one copyable string.
    pub fn render(&self) -> String {
        self.pairs
            .iter()
            .map(|(value, label)| format!("{value}={label}"))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

fn message_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"^\s*BO_\s+(0[xX][0-9A-Fa-f]+|\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d+)\s+(\S+)",
        )
        .expect("dbc message regex")
    })
}

/// The signal grammar, in one pattern: name, optional multiplexer, bit layout,
/// scaling, limits, unit, receivers. `(?:[Mm]\d*\s*)?` is the multiplexer
/// indicator (`M`, `m0`, `m12`) — it is parseable but not part of the contract a
/// script author copies, so it is not captured.
fn signal_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r#"^\s*SG_\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:[Mm]\d*\s*)?:"#,
            r"\s*(\d+)\|(\d+)@([01])([+-])",
            r"\s*\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)",
            r#"\s*\[\s*([^|\]\s]*)\s*\|\s*([^\]\s]*)\s*\]"#,
            r#"\s*"([^"]*)""#,
            r"\s*(.*?)\s*$",
        ))
        .expect("dbc signal regex")
    })
}

fn comment_message_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"^\s*CM_\s+BO_\s+(0[xX][0-9A-Fa-f]+|\d+)\s+"(.*)"\s*;?\s*$"#)
            .expect("dbc message comment regex")
    })
}

fn comment_signal_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"^\s*CM_\s+SG_\s+(0[xX][0-9A-Fa-f]+|\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+"(.*)"\s*;?\s*$"#,
        )
        .expect("dbc signal comment regex")
    })
}

fn values_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"^\s*VAL_\s+(0[xX][0-9A-Fa-f]+|\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*?)\s*;?\s*$"#,
        )
        .expect("dbc values regex")
    })
}

fn pair_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"([-+]?[0-9A-Za-z.]+)\s+"([^"]*)""#).expect("dbc value pair regex")
    })
}

fn parse_id(raw: &str) -> Option<u32> {
    let digits = raw.trim();
    if let Some(hex) = digits
        .strip_prefix("0x")
        .or_else(|| digits.strip_prefix("0X"))
    {
        u32::from_str_radix(hex, 16).ok()
    } else {
        digits.parse::<u32>().ok()
    }
}

/// The canonical spelling of a raw frame id: upper-case hex, the form a script
/// writes (`0x18FEF100`). The file's decimal spelling is kept next to it in the
/// entry's description so both can be matched.
pub fn hex_id(id: u32) -> String {
    format!("0x{id:X}")
}

pub fn parse_message(line: &str) -> Option<MessageLine> {
    let captures = message_re().captures(line)?;
    Some(MessageLine {
        id: parse_id(&captures[1])?,
        name: captures[2].to_string(),
        dlc: captures[3].to_string(),
        sender: captures[4].to_string(),
    })
}

pub fn parse_signal(line: &str) -> Option<SignalLine> {
    let captures = signal_re().captures(line)?;
    Some(SignalLine {
        name: captures[1].to_string(),
        start: captures[2].to_string(),
        len: captures[3].to_string(),
        byte_order: captures[4].to_string(),
        sign: captures[5].to_string(),
        factor: captures[6].to_string(),
        offset: captures[7].to_string(),
        min: captures[8].to_string(),
        max: captures[9].to_string(),
        unit: captures[10].to_string(),
        receivers: captures[11].to_string(),
    })
}

pub fn parse_comment(line: &str) -> Option<CommentLine> {
    if let Some(captures) = comment_signal_re().captures(line) {
        return Some(CommentLine {
            id: parse_id(&captures[1])?,
            signal: Some(captures[2].to_string()),
            text: captures[3].trim().to_string(),
        });
    }
    let captures = comment_message_re().captures(line)?;
    Some(CommentLine {
        id: parse_id(&captures[1])?,
        signal: None,
        text: captures[2].trim().to_string(),
    })
}

pub fn parse_values(line: &str) -> Option<ValuesLine> {
    let captures = values_re().captures(line)?;
    let pairs: Vec<(String, String)> = pair_re()
        .captures_iter(&captures[3])
        .map(|pair| (pair[1].to_string(), pair[2].to_string()))
        .collect();
    if pairs.is_empty() {
        return None;
    }
    Some(ValuesLine {
        id: parse_id(&captures[1])?,
        signal: captures[2].to_string(),
        pairs,
    })
}

/// Decode the file: UTF-8, else GB18030 through the operating system.
///
/// The same rule as the rest of the crate — never import mojibake — with one
/// exception that is specific to this format: a GB18030 matrix is the norm, and
/// the alternative is refusing the entire file because its comments are Chinese.
fn decode(raw: &[u8]) -> Result<String, String> {
    match std::str::from_utf8(raw) {
        Ok(text) => Ok(text.trim_start_matches('\u{feff}').to_string()),
        Err(_) => decode_gb18030(raw)
            .ok_or_else(|| "DBC 文件既不是 UTF-8 也不是 GB18030 文本，无法读取".to_string()),
    }
}

#[cfg(windows)]
fn decode_gb18030(raw: &[u8]) -> Option<String> {
    use windows_sys::Win32::Globalization::MultiByteToWideChar;

    // GB18030 is code page 54936; one byte never becomes more than one UTF-16
    // unit, so a buffer of `len` units is enough for any input.
    const GB18030: u32 = 54936;
    if raw.is_empty() || raw.len() > i32::MAX as usize {
        return None;
    }
    let mut wide: Vec<u16> = vec![0; raw.len()];
    let written = unsafe {
        MultiByteToWideChar(
            GB18030,
            0,
            raw.as_ptr(),
            raw.len() as i32,
            wide.as_mut_ptr(),
            wide.len() as i32,
        )
    };
    if written <= 0 {
        return None;
    }
    wide.truncate(written as usize);
    String::from_utf16(&wide).ok()
}

#[cfg(not(windows))]
fn decode_gb18030(_raw: &[u8]) -> Option<String> {
    // No code page table is compiled in, and guessing at one would be worse
    // than refusing the file.
    None
}

/// The rendered document: the file's own lines, every frame and signal followed
/// by the `CM_`/`VAL_` lines that belong to it.
///
/// Blank lines separate the blocks so the chunker breaks between entries rather
/// than through one. The heading exists so the chunks carry a title instead of
/// `正文`; it states a count, which is a fact this function just computed.
///
/// Each line is trimmed. That is not cosmetic: the chunker trims every paragraph
/// it stores, so a rendering that kept the `SG_` indentation would disagree with
/// the text the extractor is handed by one character per signal — and a span is
/// only quotable against the text it indexes.
pub fn to_text(raw: &[u8]) -> Result<String, String> {
    let text = decode(raw)?;
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();

    // One pass to find the attachments: they live in the file's tail, far from
    // the lines they describe.
    let mut frame_comments: HashMap<u32, &str> = HashMap::new();
    let mut signal_comments: HashMap<(u32, String), &str> = HashMap::new();
    let mut signal_values: HashMap<(u32, String), &str> = HashMap::new();
    for line in &lines {
        if let Some(comment) = parse_comment(line) {
            if comment.text.is_empty() {
                continue;
            }
            match comment.signal {
                Some(signal) => {
                    signal_comments.insert((comment.id, signal), line);
                }
                None => {
                    frame_comments.insert(comment.id, line);
                }
            }
        } else if let Some(values) = parse_values(line) {
            signal_values.insert((values.id, values.signal), line);
        }
    }

    let mut blocks: Vec<Vec<&str>> = Vec::new();
    let mut frames = 0usize;
    let mut signals = 0usize;
    let mut current: Option<u32> = None;
    for line in &lines {
        if let Some(message) = parse_message(line) {
            frames += 1;
            current = Some(message.id);
            let mut block = vec![line.trim()];
            if let Some(comment) = frame_comments.get(&message.id) {
                block.push(comment.trim());
            }
            blocks.push(block);
            continue;
        }
        if let Some(signal) = parse_signal(line) {
            signals += 1;
            let mut block = vec![line.trim()];
            // The frame id is not on the signal line; it is the frame the signal
            // was declared under, which is why the file's order is preserved.
            if let Some(id) = current {
                let key = (id, signal.name.clone());
                if let Some(comment) = signal_comments.get(&key) {
                    block.push(comment.trim());
                }
                if let Some(values) = signal_values.get(&key) {
                    block.push(values.trim());
                }
            }
            blocks.push(block);
        }
    }

    if frames == 0 && signals == 0 {
        return Err("DBC 文件里没有 BO_ 或 SG_ 行，无法读取 CAN 矩阵".to_string());
    }

    let mut parts: Vec<String> = Vec::with_capacity(blocks.len() + 1);
    parts.push(format!("# CAN 矩阵（DBC）：{frames} 报文 / {signals} 信号"));
    for block in &blocks {
        parts.push(block.join("\n"));
    }
    Ok(parts.join("\n\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_line_yields_id_name_dlc_and_sender() {
        let message = parse_message("BO_ 419361024 ExtFrame: 8 NodeA").expect("frame");
        assert_eq!(message.id, 0x18FEF100);
        assert_eq!(message.name, "ExtFrame");
        assert_eq!(message.dlc, "8");
        assert_eq!(message.sender, "NodeA");
        assert_eq!(hex_id(message.id), "0x18FEF100");

        // A hex id in the source is accepted as well.
        assert_eq!(parse_message("BO_ 0x50 Srs50: 8 NodeA").unwrap().id, 80);
        assert!(parse_message("BO_TX_BU_ 80 : NodeA;").is_none());
        assert!(parse_message("VERSION \"\"").is_none());
    }

    #[test]
    fn a_signal_line_yields_its_whole_layout() {
        let signal = parse_signal(" SG_ Cell1Vol m0 : 7|8@1- (0.1,-10) [0|25.5] \"V\" Vector__XXX")
            .expect("signal");
        assert_eq!(signal.name, "Cell1Vol");
        assert_eq!(signal.start, "7");
        assert_eq!(signal.len, "8");
        assert_eq!(signal.byte_order, "1");
        assert_eq!(signal.sign, "-");
        assert_eq!(signal.factor, "0.1");
        assert_eq!(signal.offset, "-10");
        assert_eq!(signal.min, "0");
        assert_eq!(signal.max, "25.5");
        assert_eq!(signal.unit, "V");
        assert_eq!(signal.receivers, "Vector__XXX");
        assert_eq!(signal.data_type(), "i8");

        // A line that is not a signal is not guessed at.
        assert!(parse_signal(" SG_ broken : 3|4").is_none());
        assert!(parse_signal("CM_ SG_ 80 Srs50 \"x\";").is_none());
    }

    #[test]
    fn comments_and_value_tables_keep_their_owner() {
        let frame = parse_comment("CM_ BO_ 80 \"碰撞报文\";").expect("frame comment");
        assert_eq!(frame.id, 80);
        assert_eq!(frame.signal, None);
        assert_eq!(frame.text, "碰撞报文");

        let signal =
            parse_comment("CM_ SG_ 80 SrsCrashOutpStsChks \"碰撞校验信号\";").expect("comment");
        assert_eq!(signal.signal.as_deref(), Some("SrsCrashOutpStsChks"));
        assert_eq!(signal.text, "碰撞校验信号");

        let values = parse_values("VAL_ 80 SrsCrashOutpStsChks 0 \"NoCrash\" 1 \"crash\" ;")
            .expect("values");
        assert_eq!(values.pairs.len(), 2);
        assert_eq!(values.render(), "0=NoCrash, 1=crash");

        // A `VAL_` with no pair is not a value domain.
        assert!(parse_values("VAL_ 80 SrsCrashOutpStsChks ;").is_none());
    }

    #[test]
    fn the_rendering_keeps_the_file_lines_and_moves_the_attachments() {
        let raw = b"VERSION \"\"\n\nBO_ 80 Srs50: 8 Vector__XXX\n \
                    SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA\n\n\
                    CM_ BO_ 80 \"\";\n\
                    CM_ SG_ 80 SrsCrashOutpStsChks \"crash status\";\n\
                    VAL_ 80 SrsCrashOutpStsChks 0 \"NoCrash\" 1 \"crash\" ;\n\
                    BA_DEF_ SG_ \"GenSigStartValue\" FLOAT 0 2147483647;\n";
        let text = to_text(raw).expect("text");
        let expected = [
            "# CAN 矩阵（DBC）：1 报文 / 1 信号",
            "",
            "BO_ 80 Srs50: 8 Vector__XXX",
            "",
            "SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA",
            "CM_ SG_ 80 SrsCrashOutpStsChks \"crash status\";",
            "VAL_ 80 SrsCrashOutpStsChks 0 \"NoCrash\" 1 \"crash\" ;",
        ]
        .join("\n");
        assert_eq!(text, expected);
        // Every line of the rendering is a line of the file, byte for byte —
        // that is what makes a span into it quotable.
        for line in text.lines().filter(|line| !line.starts_with('#')) {
            assert!(
                std::str::from_utf8(raw)
                    .unwrap()
                    .lines()
                    .any(|source| source.trim() == line || line.is_empty()),
                "{line:?}"
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_gb18030_matrix_is_decoded_through_the_operating_system() {
        // The real corpus file is GB18030: `碰撞校验信号` is not valid UTF-8, and
        // refusing the whole matrix over its comments would lose 95 signals.
        let mut raw =
            b"BO_ 80 Srs50: 8 Vector__XXX\n SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA\nCM_ SG_ 80 SrsCrashOutpStsChks \""
                .to_vec();
        raw.extend_from_slice(&[
            0xC5, 0xF6, 0xD7, 0xB2, 0xD0, 0xA3, 0xD1, 0xE9, 0xD0, 0xC5, 0xBA, 0xC5,
        ]);
        raw.extend_from_slice(b"\";\n");
        let text = to_text(&raw).expect("gb18030 dbc");
        assert!(text.contains("碰撞校验信号"), "{text}");
    }

    #[test]
    fn a_file_without_frames_is_an_error_not_an_empty_document() {
        assert_eq!(
            to_text(b"VERSION \"\"\n\nBU_: NodeA\n").unwrap_err(),
            "DBC 文件里没有 BO_ 或 SG_ 行，无法读取 CAN 矩阵"
        );
    }
}
