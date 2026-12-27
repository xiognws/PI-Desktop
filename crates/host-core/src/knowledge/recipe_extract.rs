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
    // Chinese requirement/checklist tables name the row under a compound header
    // like 准入不合格类型 or 检查项类型. These must be listed before the bare
    // 类型 (Type) below: containment matching walks in order, so otherwise the
    // 类型 suffix would win and the row would have no Name column to key on.
    ("不合格类型", Column::Name),
    ("准入不合格", Column::Name),
    ("不合格项", Column::Name),
    ("检查项", Column::Name),
    ("准入项", Column::Name),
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
mod dbc_entries;
mod tables;

use self::dbc_entries::*;
use self::tables::*;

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
