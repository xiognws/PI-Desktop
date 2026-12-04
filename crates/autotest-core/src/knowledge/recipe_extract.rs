//! Deterministic extraction of the recipe book's contract entries.
//!
//! No model, no network, no re-reading the source file: the input is the text a
//! document was already extracted to, plus the chunk boundaries the importer
//! computed. Everything here is a pure function of that text, so the same bytes
//! always produce the same entries — which is the property that lets the author
//! step copy a signature verbatim instead of re-deriving it.
//!
//! Counts quoted in this file were measured on a private customer requirement
//! corpus that is not part of this repository. They are order-of-magnitude
//! evidence, not a reproducible benchmark.

//!
//! Three extractors run per document, in this order:
//!
//! 1. **Tables** — a Markdown pipe table, or a column-aligned table left behind
//!    by a PDF/Word extraction (tab or two-or-more-space separated). The header
//!    row is mapped onto column roles through a bilingual synonym table, and the
//!    rows become contract entries whose span is the row's own line.
//! 2. **DBC lines** — a CAN matrix is not a table: `BO_` and `SG_` have their own
//!    grammar, and the comments and value tables live in a section of their own.
//!    See [`super::dbc`].
//! 3. **Identifiers** — [`super::segment::extract_terms_spanned`] applied to the
//!    prose, so `DID 0x22` and `0x18FEF100` also land as entries with a span.
//!
//! A table row wins over the identifier pass for the same `(kind, name)`: the
//! row span is more useful to quote than the bare literal it contains.
//!
//! Unit 3 of the design (§5) is the first caller; until it lands the tests are
//! the only ones, so `dead_code` is off for the module.
#![allow(dead_code)]

use std::sync::OnceLock;

use regex::Regex;

use super::dbc;
use super::recipe::ContractKind;
use super::segment;

/// Bound on the entries one document may contribute. An interface document is
/// tens of rows; a hex dump would be thousands, and the recipe book is not a
/// transcript.
pub const MAX_DRAFTS_PER_DOCUMENT: usize = 512;

/// A document chunk: its text, plus the code-point offset of that text inside
/// the document. The importer knows these offsets; a caller that only has the
/// chunk sequence accumulates them (see [`super::recipe_ingest::rebuild_document`]).
#[derive(Debug, Clone)]
pub struct DocChunk {
    pub content: String,
    pub char_start: usize,
}

impl DocChunk {
    pub fn new(content: impl Into<String>, char_start: usize) -> Self {
        Self {
            content: content.into(),
            char_start,
        }
    }
}

/// One parameter of a callable, in the shape the author step copies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParamDraft {
    pub name: String,
    pub data_type: String,
    pub range: String,
    pub description: String,
}

impl ParamDraft {
    fn empty(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            data_type: String::new(),
            range: String::new(),
            description: String::new(),
        }
    }

    fn is_empty(&self) -> bool {
        self.data_type.is_empty() && self.range.is_empty() && self.description.is_empty()
    }
}

/// One extracted contract entry, still unattached to a document id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContractDraft {
    pub kind: ContractKind,
    pub name: String,
    pub service: String,
    pub did: String,
    pub params: Vec<ParamDraft>,
    pub returns: Vec<String>,
    pub errors: Vec<String>,
    pub char_start: usize,
    pub char_end: usize,
}

impl ContractDraft {
    fn new(kind: ContractKind, name: String) -> Self {
        Self {
            kind,
            name,
            service: String::new(),
            did: String::new(),
            params: Vec::new(),
            returns: Vec::new(),
            errors: Vec::new(),
            char_start: 0,
            char_end: 0,
        }
    }

    /// The `doc:start-end` label the recipe view quotes back.
    pub fn span_label(&self, doc_id: &str) -> String {
        format!("{}:{}-{}", doc_id, self.char_start, self.char_end)
    }
}

/// What a header cell means. `Index` is "the 序号 column": it proves a line is a
/// table header, but it never names an entry and never satisfies the second-role
/// requirement on its own — a table of nothing but sequence numbers is not a
/// parameter list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Column {
    Name,
    Type,
    Range,
    Desc,
    /// 备注/note: a description, but the weakest one — used only when the table
    /// has no real description column.
    Note,
    Returns,
    Errors,
    Service,
    Did,
    Index,
}

/// Header-cell synonyms, most specific first: the first entry whose text the
/// normalised header *contains* wins, so `返回类型` is `Returns` and not `Type`.
///
/// Both languages are listed because the real documents mix them inside one
/// table (`| Name | 类型 | 取值范围 | Description |`).
const COLUMN_SYNONYMS: &[(&str, Column)] = &[
    // Returns before Type: 返回类型 contains 类型.
    ("返回值", Column::Returns),
    ("返回类型", Column::Returns),
    ("返回结果", Column::Returns),
    ("返回数据", Column::Returns),
    ("返回", Column::Returns),
    ("应答", Column::Returns),
    ("returnvalue", Column::Returns),
    ("returns", Column::Returns),
    ("return", Column::Returns),
    ("response", Column::Returns),
    // Errors before Type/Desc: 错误码/错误信息 are neither.
    ("错误码", Column::Errors),
    ("错误信息", Column::Errors),
    ("错误描述", Column::Errors),
    ("否定响应", Column::Errors),
    ("错误", Column::Errors),
    ("异常码", Column::Errors),
    ("异常", Column::Errors),
    ("errorcode", Column::Errors),
    ("errors", Column::Errors),
    ("error", Column::Errors),
    ("nrc", Column::Errors),
    // Description before Name: 参数说明 contains 参数.
    ("参数说明", Column::Desc),
    ("参数描述", Column::Desc),
    ("字段说明", Column::Desc),
    ("功能说明", Column::Desc),
    ("功能描述", Column::Desc),
    ("含义", Column::Desc),
    ("说明", Column::Desc),
    ("描述", Column::Desc),
    ("释义", Column::Desc),
    // 备注 is a description of last resort: a note is about the row, not about
    // the parameter, so it is read only when no real description column exists.
    ("备注", Column::Note),
    ("用途", Column::Desc),
    ("description", Column::Desc),
    ("desc", Column::Desc),
    ("meaning", Column::Desc),
    ("comment", Column::Note),
    ("note", Column::Note),
    // Range.
    ("取值范围", Column::Range),
    ("取值域", Column::Range),
    ("允许值", Column::Range),
    ("可选值", Column::Range),
    ("枚举值", Column::Range),
    ("范围", Column::Range),
    ("值域", Column::Range),
    ("取值", Column::Range),
    ("枚举", Column::Range),
    ("range", Column::Range),
    ("domain", Column::Range),
    ("values", Column::Range),
    ("value", Column::Range),
    ("enum", Column::Range),
    // Type.
    ("数据类型", Column::Type),
    ("参数类型", Column::Type),
    ("类型", Column::Type),
    ("datatype", Column::Type),
    ("type", Column::Type),
    // Service / DID before Name: 服务名 and DID 数据标识符 are identifiers.
    ("服务标识", Column::Service),
    ("服务id", Column::Service),
    ("服务名", Column::Service),
    ("服务", Column::Service),
    ("serviceid", Column::Service),
    ("service", Column::Service),
    ("sid", Column::Service),
    ("数据标识符", Column::Did),
    ("数据标识", Column::Did),
    ("标识符", Column::Did),
    ("did", Column::Did),
    // Name last: 参数名/字段/接口/name. Requirement documents name the row
    // with 功能项/信号名 rather than 参数名; 序号 is deliberately *not* here —
    // see Column::Index.
    ("参数名称", Column::Name),
    ("功能名称", Column::Name),
    ("功能项", Column::Name),
    ("信号名称", Column::Name),
    ("信号名", Column::Name),
    // A requirement sheet writes its row label under 类别 (`序号 | 类别 |
    // 要求说明 | 备注`), and a signal table writes the signal name under a bare
    // 信号 column with 名称 left implicit. Both name the entry; every other
    // synonym above still wins for its own spelling because exact matches are
    // tried before containment (`信号描述` is a Description, not a Name).
    ("信号", Column::Name),
    ("类别", Column::Name),
    ("项目", Column::Name),
    ("参数名", Column::Name),
    ("接口名称", Column::Name),
    ("接口名", Column::Name),
    ("字段名称", Column::Name),
    ("字段名", Column::Name),
    ("参数", Column::Name),
    ("名称", Column::Name),
    ("字段", Column::Name),
    ("接口", Column::Name),
    ("方法", Column::Name),
    ("函数", Column::Name),
    ("命令", Column::Name),
    ("用例", Column::Name),
    ("parametername", Column::Name),
    ("parameter", Column::Name),
    ("param", Column::Name),
    ("name", Column::Name),
    ("field", Column::Name),
    ("api", Column::Name),
    ("method", Column::Name),
    ("function", Column::Name),
    ("command", Column::Name),
    ("key", Column::Name),
    // Sequence numbers prove a table shape but never name an entry: a table
    // whose only recognisable column is 序号 is not a parameter list.
    ("序号", Column::Index),
    ("序列号", Column::Index),
    ("编号", Column::Index),
];

/// Header text that marks a table as an interface list rather than a parameter
/// list: its name column names callables, so a non-identifier name is `callable`.
const INTERFACE_MARKERS: &[&str] = &[
    "接口", "方法", "函数", "命令", "服务", "callable", "api", "method", "function", "command",
    "service", "cmd",
];

fn wide_space_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        // Column alignment in an extracted PDF/Word table: a tab run, or two or
        // more spaces. Two spaces is the threshold because prose and single
        // spaces between Chinese words must not become column breaks.
        Regex::new(r"[ \u{3000}]{2,}|\t+").expect("column separator regex")
    })
}

/// `**参数名**` → `参数名`: cells and headers keep Markdown emphasis out of the
/// dictionary lookup.
fn clean_cell(cell: &str) -> String {
    cell.trim()
        .trim_matches(['`', '*', '"', '\''])
        .trim()
        .to_string()
}

fn normalize_header(header: &str) -> String {
    clean_cell(header)
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '*' && *ch != '`')
        .collect::<String>()
        .to_lowercase()
}

fn column_role(header: &str) -> Option<Column> {
    let key = normalize_header(header);
    if key.is_empty() {
        return None;
    }
    for (synonym, role) in COLUMN_SYNONYMS {
        if key == *synonym {
            return Some(*role);
        }
    }
    for (synonym, role) in COLUMN_SYNONYMS {
        if key.contains(synonym) {
            return Some(*role);
        }
    }
    None
}

fn header_roles(headers: &[String]) -> Vec<Option<Column>> {
    headers
        .iter()
        .map(|header| {
            if is_header_label(header) {
                column_role(header)
            } else {
                None
            }
        })
        .collect()
}

/// A header cell is a label, never a sentence.
///
/// [`COLUMN_SYNONYMS`] now contains 类别, a word forms use for a *row* label as
/// well (`| 内容类 | 类别 | 描述诊断的总体所属范围，… |`). Without this rule that
/// legend line reads as a header — 类别 names the entry, 描述 is its description
/// — and the twenty rows under it become parameters named 子类/显示码/….
///
/// A real header cell is a short label (`上电/唤醒默认`, `额定电流（A） 12V`,
/// `取值 范围`); a sentence is not. The bound is 24 characters, and clause
/// punctuation means the cell is a sentence.
const MAX_HEADER_CELL_CHARS: usize = 24;

fn is_header_label(cell: &str) -> bool {
    let cell = clean_cell(cell);
    cell.chars().count() <= MAX_HEADER_CELL_CHARS
        && !cell
            .chars()
            .any(|ch| matches!(ch, '。' | '；' | '！' | '？' | '，' | ','))
}

/// A header is usable when it names at least one `Name` column and at least one
/// other recognised role. That pair is what separates a parameter table from a
/// prose line that happens to contain a double space.
///
/// More than one `Name` column is allowed because an interface table says
/// `接口名` *and* `参数`, and a requirement table says `序号` *and* `功能项`; the
/// entry's name is decided by [`name_column`]. `Column::Index` counts as neither:
/// on its own it only proves the line is a table header.
fn usable_header(roles: &[Option<Column>]) -> bool {
    let names = roles
        .iter()
        .filter(|role| **role == Some(Column::Name))
        .count();
    let others = roles
        .iter()
        .filter(
            |role| matches!(role, Some(column) if !matches!(column, Column::Name | Column::Index)),
        )
        .count();
    names >= 1 && others >= 1
}

fn is_interface_header(headers: &[String]) -> bool {
    let joined = headers
        .iter()
        .map(|header| normalize_header(header))
        .collect::<Vec<_>>()
        .join(" ");
    INTERFACE_MARKERS
        .iter()
        .any(|marker| joined.contains(marker))
}

fn is_pipe_row(line: &str) -> bool {
    // A table copied out of a PDF often loses the leading and trailing pipe:
    // `Name | 类型 | 取值` is still a row. Two pipes is the threshold — one pipe
    // in prose is a separator, two is a shape.
    line.trim().matches('|').count() >= 2
}

fn is_separator_row(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.contains('|')
        && trimmed.contains('-')
        && trimmed
            .chars()
            .all(|ch| matches!(ch, '|' | '-' | ':' | ' ') || ch == '\u{3000}')
}

fn split_pipe(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    let trimmed = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let trimmed = trimmed.strip_suffix('|').unwrap_or(trimmed);
    trimmed.split('|').map(clean_cell).collect()
}

fn split_columns(line: &str) -> Option<Vec<String>> {
    if !line.contains('\t') && !wide_space_re().is_match(line) {
        return None;
    }
    let cells: Vec<String> = wide_space_re()
        .split(line.trim())
        .map(clean_cell)
        .filter(|cell| !cell.is_empty())
        .collect();
    if cells.len() >= 2 {
        Some(cells)
    } else {
        None
    }
}

/// A line with the code-point offset of its first character.
struct Line<'a> {
    text: &'a str,
    start: usize,
}

fn lines_with_offsets(content: &str) -> Vec<Line<'_>> {
    let mut out = Vec::new();
    let mut offset = 0usize;
    for line in content.split('\n') {
        let text = line.trim_end_matches('\r');
        out.push(Line {
            text,
            start: offset,
        });
        offset += line.chars().count() + 1;
    }
    out
}

fn cell_at(cells: &[String], roles: &[Option<Column>], wanted: Column) -> String {
    roles
        .iter()
        .position(|role| *role == Some(wanted))
        .and_then(|index| cells.get(index))
        .map(|cell| cell.trim().to_string())
        .unwrap_or_default()
}

fn split_list(cell: &str) -> Vec<String> {
    cell.split([',', '，', ';', '；', '、', '/'])
        .map(|item| item.trim().to_string())
        .filter(|item| !item.is_empty())
        .collect()
}

/// The kind an identifier-shaped name carries, using the unit-1 rules. `None`
/// means "not an identifier", so the table's own shape decides the kind.
fn identifier_kind(cell: &str) -> Option<ContractKind> {
    let term = segment::extract_terms(cell).into_iter().next()?;
    ContractKind::from_term_kind(&term.kind)
}

/// A cell whose every part is a bare literal: `0x00`, `12`, `0xFF,0x01`.
///
/// Such a cell holds one parameter's *value domain*. The book exists to hand the
/// author step a name it can copy, so a value is never chosen as a name — unit 5
/// measured six `param` entries named `0x00`, `0x01`, `0x0000`… precisely because
/// this distinction was missing.
fn is_value_cell(cell: &str) -> bool {
    let mut parts = 0usize;
    for part in cell.split(|ch: char| {
        ch.is_whitespace()
            || matches!(
                ch,
                ',' | '，' | ';' | '；' | '、' | '/' | '\\' | '|' | '~' | '～'
            )
    }) {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        parts += 1;
        let digits = part.strip_prefix("0x").or_else(|| part.strip_prefix("0X"));
        let numeric = match digits {
            Some(rest) => !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_hexdigit()),
            None => part.chars().all(|ch| ch.is_ascii_digit()),
        };
        if !numeric {
            return false;
        }
    }
    parts > 0
}

/// Filler cells that carry no name, so an empty lookup result cannot become an
/// entry called `NA`.
fn is_filler_cell(cell: &str) -> bool {
    let key = cell.trim().to_lowercase();
    matches!(
        key.as_str(),
        "na" | "n/a" | "n.a." | "/" | "-" | "—" | "无" | "暂无" | "tbd"
    )
}

/// Index of the column that names the entry: the first `Name` column whose
/// values are not all bare literals.
///
/// `| 0x22 | hex | 0x00~0xFF |` is a row whose name column holds one value, and a
/// table of nothing but such cells is a value table, not a parameter table.
fn name_column(roles: &[Option<Column>], rows: &[TableRow]) -> Option<usize> {
    for (index, role) in roles.iter().enumerate() {
        if *role != Some(Column::Name) {
            continue;
        }
        let mut values = 0usize;
        let mut literals = 0usize;
        for row in rows {
            let Some(cell) = row.cells.get(index) else {
                continue;
            };
            if cell.trim().is_empty() {
                continue;
            }
            values += 1;
            if is_value_cell(cell) {
                literals += 1;
            }
        }
        if values > 0 && literals < values {
            return Some(index);
        }
    }
    None
}

/// The description of a row: the real description column when the table has one,
/// the note column (备注) otherwise.
fn description_at(cells: &[String], roles: &[Option<Column>]) -> String {
    let description = cell_at(cells, roles, Column::Desc);
    if description.is_empty() {
        cell_at(cells, roles, Column::Note)
    } else {
        description
    }
}

fn row_draft(
    roles: &[Option<Column>],
    name: &str,
    cells: &[String],
    interface: bool,
    char_start: usize,
    char_end: usize,
) -> Option<ContractDraft> {
    let name = name.trim().to_string();
    if name.is_empty() || is_value_cell(&name) || is_filler_cell(&name) {
        return None;
    }
    let kind = identifier_kind(&name).unwrap_or(if interface {
        ContractKind::Callable
    } else {
        ContractKind::Param
    });
    let mut draft = ContractDraft::new(kind, name.clone());
    draft.service = cell_at(cells, roles, Column::Service);
    draft.did = cell_at(cells, roles, Column::Did);
    if kind == ContractKind::Service && draft.service.is_empty() {
        draft.service = name.clone();
    }
    if kind == ContractKind::Did && draft.did.is_empty() {
        draft.did = name.clone();
    }
    let mut param = ParamDraft::empty(name);
    param.data_type = cell_at(cells, roles, Column::Type);
    param.range = cell_at(cells, roles, Column::Range);
    param.description = description_at(cells, roles);
    if !param.is_empty() {
        draft.params.push(param);
    }
    draft.returns = split_list(&cell_at(cells, roles, Column::Returns));
    draft.errors = split_list(&cell_at(cells, roles, Column::Errors));
    draft.char_start = char_start;
    draft.char_end = char_end;
    Some(draft)
}

fn push_unique(
    out: &mut Vec<ContractDraft>,
    seen: &mut Vec<(ContractKind, String)>,
    draft: ContractDraft,
) {
    if out.len() >= MAX_DRAFTS_PER_DOCUMENT {
        return;
    }
    let key = (draft.kind, draft.name.to_lowercase());
    if seen.contains(&key) {
        return;
    }
    seen.push(key);
    out.push(draft);
}

/// One body row of a table block, split into cells, with its own span.
struct TableRow {
    cells: Vec<String>,
    char_start: usize,
    char_end: usize,
    /// Names the row states when its name cell listed several (`signal_data` +
    /// `signal_clock`); empty for an ordinary row.
    names: Vec<String>,
}

/// Blank lines a table may contain between two rows.
///
/// `.docx`/`.xlsx` extraction writes one paragraph per row, so a table arrives as
/// `header, "", row, "", row, …`. Without this tolerance no Word or Excel table
/// ever opens: unit 5 measured 281 table rows in this corpus and zero entries.
/// Two is the bound because a longer gap is a section break, and reading across
/// it would swallow the prose that follows.
const MAX_BLANK_LINES_IN_BLOCK: usize = 2;

/// Continuation lines one short row may absorb.
///
/// A cell that wraps in a `.docx` arrives as several paragraphs, so the row is
/// split into a first line that ends before the closing pipe plus one or two
/// more lines. Two is the bound: every wrapped row measured in this corpus is
/// two continuation lines (`充电方式切换：` + `输出高：…` + `输入高阻：… | 不配置 |`),
/// and a longer run is prose that happens to follow the table.
const MAX_CONTINUATION_LINES: usize = 2;

/// A cell that reads as the *start* of a new row rather than the tail of one: a
/// bare sequence number (`15`), or a short marker (`1-M`, `3-E`, `A2`).
///
/// A row broken by a wrapped cell continues with prose or with the rest of a
/// sentence, never with one of these.
fn is_row_start_cell(cell: &str) -> bool {
    let cell = cell.trim();
    if cell.is_empty() {
        return true;
    }
    if cell.chars().all(|ch| ch.is_ascii_digit()) {
        return true;
    }
    cell.chars().count() <= 4
        && cell.chars().any(|ch| ch.is_ascii_digit())
        && cell
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '/'))
}

/// A row that a wrapped cell left short of the header width, completed from the
/// lines that follow it.
struct CompletedRow {
    cells: Vec<String>,
    char_start: usize,
    char_end: usize,
    /// Index of the last line the row consumed.
    last_line: usize,
    /// The entry names this row states, when its *name* cell was the wrapped
    /// one. Empty means "the cell at the name column is the name".
    names: Vec<String>,
}

/// A single whitespace-free identifier: `signal_data`, `KL15`, `V2.1`.
///
/// Used only to decide whether a name cell that spanned two lines is a list of
/// names (`signal_data` + `signal_clock`) or something that must not become an
/// entry. A token that is prose, a number or a lone character is refused, and a
/// refused row produces no entry at all — a missing row is recoverable, a name
/// the document never wrote is not.
fn is_identifier_token(text: &str) -> bool {
    let mut chars = text.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first.is_ascii_alphabetic() || first == '_') {
        return false;
    }
    let mut length = 1usize;
    for ch in chars {
        if !(ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-')) {
            return false;
        }
        length += 1;
    }
    length >= 3
}

/// Complete the short row at `at` from the lines that follow it, or `None`.
///
/// Every guard here exists because a wrong merge is worse than a missing row: it
/// fuses two rows into one entry that the document never states, and the rest of
/// the block then reads as if the fused row were real.
///
/// All of these must hold:
///
/// * the row is a pipe row that does **not** end with `|` — an unclosed row is
///   what a wrapped cell leaves behind, while a closed short row was written
///   short on purpose;
/// * the incomplete cell is past the name column, so an entry's name is never
///   built by concatenation;
/// * the next line is not a separator, not a repeated header, and — when it is a
///   pipe line — does not start with a sequence number or a short marker;
/// * joining does not exceed the header width, and the result **is** the header
///   width, so a still-short line is never promoted to a row;
/// * at most [`MAX_CONTINUATION_LINES`] lines are absorbed.
fn complete_row(
    lines: &[Line<'_>],
    at: usize,
    header: &[String],
    name_index: Option<usize>,
    base: usize,
) -> Option<CompletedRow> {
    let width = header.len();
    let first = &lines[at];
    let base_cells = data_cells(first.text)?;
    if base_cells.len() >= width {
        return None;
    }
    // The name cell must already be complete: `| signal_data` + `signal_clock | …`
    // is two signal names in one cell, and joining them would put a name in the
    // book that the document never wrote.
    if base_cells.len() <= name_index.map_or(0, |index| index + 1) {
        return None;
    }
    if !is_pipe_row(first.text) || first.text.trim_end().ends_with('|') {
        return None;
    }

    let mut text = first.text.trim().to_string();
    let mut last = at;
    let mut appended = 0usize;
    while appended < MAX_CONTINUATION_LINES {
        let Some(next) = next_non_blank(lines, last + 1) else {
            break;
        };
        if next - last > MAX_BLANK_LINES_IN_BLOCK + 1 {
            break;
        }
        let next_text = lines[next].text.trim();
        if is_separator_row(next_text) {
            break;
        }
        let next_cells = data_cells(next_text);
        if let Some(cells) = &next_cells {
            // A repeated header opens the next table; it never continues a row.
            if *cells == header || usable_header(&header_roles(cells)) {
                break;
            }
        }
        if is_pipe_row(next_text) {
            // A line that starts with a sequence number or a short marker is a row
            // of its own, not the tail of the row above.
            let starts_a_row = match next_cells.as_ref().and_then(|cells| cells.first()) {
                Some(cell) => is_row_start_cell(cell),
                None => true,
            };
            if starts_a_row {
                break;
            }
        }
        let candidate = format!("{text} {next_text}");
        let Some(cells) = data_cells(&candidate) else {
            break;
        };
        // Wider than the header means the line is a row of its own, not a tail.
        if cells.len() > width {
            break;
        }
        text = candidate;
        last = next;
        appended += 1;
        if cells.len() == width {
            let char_start = base + first.start;
            let char_end = base + lines[last].start + lines[last].text.trim_end().chars().count();
            return Some(CompletedRow {
                cells,
                char_start,
                char_end,
                last_line: last,
                names: Vec::new(),
            });
        }
    }
    None
}

/// Complete a row whose **name cell** is the wrapped one, or `None`.
///
/// The real shape (three documents, one row each):
///
/// ```text
/// | signal_data
/// signal_clock | IIC总线，通过IIC总线下达均衡指令。 |  |
/// ```
///
/// The first line has one pipe and therefore no cell boundary at all; the line
/// below finishes the row. Joining the two lines *as one name* would put
/// `signal_data signal_clock` in the book — a name no document writes, and the
/// failure unit 5d measured. So the branch splits the reconstructed cell into
/// tokens and emits one entry per token, each with the row's own span.
///
/// Every guard defaults to "no row"; the block then ends exactly as before.
///
/// * the wrapped line carries **only** the first fragment — it starts with `|`,
///   holds no second `|`, and the fragment is itself an identifier;
/// * the name column is the first one (a fragment cannot skip earlier cells);
/// * the next non-blank line is a **closed** pipe row of exactly the header
///   width (an unclosed or wider line is a row of its own, not this row's tail);
/// * that line does not start with a sequence number, is not a repeated header;
/// * every token in the reconstructed cell is an identifier — otherwise the
///   whole row is dropped instead of being turned into a name.
fn complete_name_row(
    lines: &[Line<'_>],
    at: usize,
    header: &[String],
    name_index: Option<usize>,
    base: usize,
) -> Option<CompletedRow> {
    if name_index != Some(0) {
        return None;
    }
    let width = header.len();
    let first = &lines[at];
    let text = first.text.trim();
    if !text.starts_with('|') || text.trim_end().ends_with('|') || is_separator_row(text) {
        return None;
    }
    let fragment = text.trim_start_matches('|').trim();
    if !is_identifier_token(fragment) {
        return None;
    }
    let next = next_non_blank(lines, at + 1)?;
    if next - at > MAX_BLANK_LINES_IN_BLOCK + 1 {
        return None;
    }
    let next_text = lines[next].text.trim();
    if is_separator_row(next_text) || !is_pipe_row(next_text) || !next_text.ends_with('|') {
        return None;
    }
    let next_cells = split_pipe(next_text);
    if next_cells.len() != width {
        return None;
    }
    if next_cells == header || usable_header(&header_roles(&next_cells)) {
        return None;
    }
    let tail_name = next_cells.first()?;
    if is_row_start_cell(tail_name) || !is_identifier_token(tail_name) {
        return None;
    }
    // Both halves were checked above, so the cell is a list of names and this
    // row states one entry per name.
    let names = vec![fragment.to_string(), tail_name.clone()];
    let mut cells = next_cells;
    cells[0] = names.join(" ");
    let char_start = base + first.start;
    let char_end = base + lines[next].start + next_text.chars().count();
    Some(CompletedRow {
        cells,
        char_start,
        char_end,
        last_line: next,
        names,
    })
}

/// Table rows of one chunk become drafts. The block is consumed in one pass:
/// header, optional Markdown separator, then rows of the same width — blank
/// lines, separators and repeated headers in between are tolerated.
fn extract_tables(
    content: &str,
    base: usize,
    out: &mut Vec<ContractDraft>,
    seen: &mut Vec<(ContractKind, String)>,
) {
    let lines = lines_with_offsets(content);
    let mut index = 0usize;
    while index < lines.len() {
        // A DBC frame or signal line is not a table row, even though its bit
        // layout and its range each contain a `|`.
        if dbc::parse_message(lines[index].text).is_some()
            || dbc::parse_signal(lines[index].text).is_some()
        {
            index += 1;
            continue;
        }
        let header = match table_header(&lines, index) {
            Some(header) => header,
            None => {
                index += 1;
                continue;
            }
        };
        let roles = header_roles(&header.cells);
        if !usable_header(&roles) {
            index += 1;
            continue;
        }
        // Where the entry's name comes from, used by the continuation merge to
        // keep a wrapped name cell from being joined into a name of its own.
        let name_hint = roles.iter().position(|role| *role == Some(Column::Name));
        let (rows, next) =
            collect_rows(&lines, index + header.skip, &header.cells, name_hint, base);
        if let Some(name_index) = name_column(&roles, &rows) {
            let interface = is_interface_header(&header.cells);
            for row in &rows {
                // One row, one name — unless the name cell itself listed several
                // names, in which case the row states one entry per name and all
                // of them quote the same row.
                let names: Vec<&str> = if row.names.is_empty() {
                    row.cells
                        .get(name_index)
                        .map(|cell| vec![cell.as_str()])
                        .unwrap_or_default()
                } else {
                    row.names.iter().map(String::as_str).collect()
                };
                for name in names {
                    if let Some(draft) = row_draft(
                        &roles,
                        name,
                        &row.cells,
                        interface,
                        row.char_start,
                        row.char_end,
                    ) {
                        push_unique(out, seen, draft);
                    }
                }
            }
        }
        index = next.max(index + 1);
    }
}

/// Rows of the block that starts at `start`, in document order.
///
/// Returns the rows and the line index where the block ended, so the caller can
/// continue scanning from there. A row of a different width ends the block, and
/// so does a row that is itself a header — Word repeats the header after every
/// page break, and the repeat opens the next block instead of becoming a data
/// row named `信号名`.
///
/// A row of a different width is not always a wrong row: a cell that wrapped in
/// Word leaves the row short of the header width, and [`complete_row`] rebuilds
/// it from the lines below when that is provable.
fn collect_rows(
    lines: &[Line<'_>],
    start: usize,
    header: &[String],
    name_index: Option<usize>,
    base: usize,
) -> (Vec<TableRow>, usize) {
    let width = header.len();
    let mut rows = Vec::new();
    let mut row = start;
    let mut blanks = 0usize;
    // True once a row in this block had to be rebuilt from a wrapped cell. From
    // then on an unclosed line is another table's wrapped header rather than a
    // row: the block that needed the repair is wider than a single table.
    let mut repaired = false;
    while row < lines.len() {
        let text = lines[row].text;
        if is_separator_row(text) {
            blanks = 0;
            row += 1;
            continue;
        }
        if text.trim().is_empty() {
            blanks += 1;
            if blanks > MAX_BLANK_LINES_IN_BLOCK {
                break;
            }
            row += 1;
            continue;
        }
        blanks = 0;
        let Some(cells) = row_cells(&lines[row], width) else {
            // A wrapped cell leaves the row short of the header width. Rebuild it
            // from the lines that follow, or end the block as before. The second
            // branch is the name cell wrapping onto a line of its own.
            let Some(completed) = complete_row(lines, row, header, name_index, base)
                .or_else(|| complete_name_row(lines, row, header, name_index, base))
            else {
                break;
            };
            rows.push(TableRow {
                cells: completed.cells,
                char_start: completed.char_start,
                char_end: completed.char_end,
                names: completed.names.clone(),
            });
            repaired = true;
            row = completed.last_line + 1;
            // A name cell that wrapped means the text no longer proves where this
            // table ends: in all three documents the very next rows are the
            // *temperature* table (`| 温度 | Uov_cell | Uno_cell |`), which has the
            // same width and no header of its own. Reading past the repaired row
            // turns those four rows into parameters named 温度/Tamb≤60℃ — the
            // measured +4-rows-per-document junk. So the repaired row is the last
            // row of the block: keep what is provable, swallow nothing.
            if !completed.names.is_empty() {
                break;
            }
            continue;
        };
        if cells == header || usable_header(&header_roles(&cells)) {
            break;
        }
        if repaired && is_pipe_row(text) && !text.trim_end().ends_with('|') {
            break;
        }
        let char_start = base + lines[row].start;
        let char_end = char_start + text.trim_end().chars().count();
        if char_end > char_start {
            rows.push(TableRow {
                cells,
                char_start,
                char_end,
                names: Vec::new(),
            });
        }
        row += 1;
    }
    (rows, row)
}

struct TableHeader {
    cells: Vec<String>,
    skip: usize,
}

/// The header of the block starting at `index`, if there is one.
///
/// Two shapes are recognised, and both tolerate blank lines between the header
/// and the line that proves it is a table:
///
/// * a pipe header followed by a Markdown separator row (`| --- | --- |`);
/// * a header followed by a body row of the same width — the shape a pipe-less
///   PDF/Word extraction leaves behind.
fn table_header(lines: &[Line<'_>], index: usize) -> Option<TableHeader> {
    let line = &lines[index];
    if is_separator_row(line.text) {
        return None;
    }
    let next = next_non_blank(lines, index + 1)?;
    if next - index > MAX_BLANK_LINES_IN_BLOCK + 1 {
        return None;
    }
    let gap = next - index;
    if is_pipe_row(line.text) {
        let cells = split_pipe(line.text);
        if is_separator_row(lines[next].text) {
            return Some(TableHeader {
                cells,
                skip: gap + 1,
            });
        }
        let body = data_cells(lines[next].text)?;
        if body.len() == cells.len() {
            return Some(TableHeader { cells, skip: gap });
        }
        return None;
    }
    let cells = data_cells(line.text)?;
    // The next line has to look like a body row of the same width, otherwise a
    // prose line with double spaces would open a one-row table.
    let next_cells = data_cells(lines[next].text)?;
    if next_cells.len() != cells.len() {
        return None;
    }
    Some(TableHeader { cells, skip: gap })
}

/// Index of the first non-blank line at or after `from`.
fn next_non_blank(lines: &[Line<'_>], from: usize) -> Option<usize> {
    (from..lines.len()).find(|index| !lines[*index].text.trim().is_empty())
}

/// Cells of any table line, whatever its shape.
fn data_cells(line: &str) -> Option<Vec<String>> {
    if is_pipe_row(line) {
        Some(split_pipe(line))
    } else {
        split_columns(line)
    }
}

fn row_cells(line: &Line<'_>, width: usize) -> Option<Vec<String>> {
    let cells = data_cells(line.text)?;
    if cells.len() == width {
        Some(cells)
    } else {
        None
    }
}

/// Identifiers in the prose become entries too, with the span of the literal.
///
/// Deduped by name, not by kind: a document that writes `DID 0x22` once and bare
/// `0x22` afterwards names one DID, so the second occurrence must not add a
/// second row. When the same name is seen again under a *more specific* kind
/// (`did` before `param`), the more specific one wins — a bare hex value earlier
/// in the text must not demote the documented kind to `param`.
fn extract_identifiers(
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
fn extract_dbc(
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

fn dbc_message_draft(message: &dbc::MessageLine) -> ContractDraft {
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

fn dbc_signal_draft(signal: &dbc::SignalLine, owner: Option<&dbc::MessageLine>) -> ContractDraft {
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

fn append_description(draft: &mut ContractDraft, text: &str) {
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
