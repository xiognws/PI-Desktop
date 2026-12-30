use super::*;

/// What a header cell means. `Index` is "the 序号 column": it proves a line is a
/// table header, but it never names an entry and never satisfies the second-role
/// requirement on its own — a table of nothing but sequence numbers is not a
/// parameter list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Column {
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
pub(super) const COLUMN_SYNONYMS: &[(&str, Column)] = &[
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
pub(super) const INTERFACE_MARKERS: &[&str] = &[
    "接口", "方法", "函数", "命令", "服务", "callable", "api", "method", "function", "command",
    "service", "cmd",
];

pub(super) fn wide_space_re() -> &'static Regex {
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
pub(super) fn clean_cell(cell: &str) -> String {
    cell.trim()
        .trim_matches(['`', '*', '"', '\''])
        .trim()
        .to_string()
}

pub(super) fn normalize_header(header: &str) -> String {
    clean_cell(header)
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '*' && *ch != '`')
        .collect::<String>()
        .to_lowercase()
}

pub(super) fn column_role(header: &str) -> Option<Column> {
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

pub(super) fn header_roles(headers: &[String]) -> Vec<Option<Column>> {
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
pub(super) const MAX_HEADER_CELL_CHARS: usize = 24;

pub(super) fn is_header_label(cell: &str) -> bool {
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
pub(super) fn usable_header(roles: &[Option<Column>]) -> bool {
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

pub(super) fn is_interface_header(headers: &[String]) -> bool {
    let joined = headers
        .iter()
        .map(|header| normalize_header(header))
        .collect::<Vec<_>>()
        .join(" ");
    INTERFACE_MARKERS
        .iter()
        .any(|marker| joined.contains(marker))
}

pub(super) fn is_pipe_row(line: &str) -> bool {
    // A table copied out of a PDF often loses the leading and trailing pipe:
    // `Name | 类型 | 取值` is still a row. Two pipes is the threshold — one pipe
    // in prose is a separator, two is a shape.
    line.trim().matches('|').count() >= 2
}

pub(super) fn is_separator_row(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.contains('|')
        && trimmed.contains('-')
        && trimmed
            .chars()
            .all(|ch| matches!(ch, '|' | '-' | ':' | ' ') || ch == '\u{3000}')
}

pub(super) fn split_pipe(line: &str) -> Vec<String> {
    let trimmed = line.trim();
    let trimmed = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let trimmed = trimmed.strip_suffix('|').unwrap_or(trimmed);
    trimmed.split('|').map(clean_cell).collect()
}

pub(super) fn split_columns(line: &str) -> Option<Vec<String>> {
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
