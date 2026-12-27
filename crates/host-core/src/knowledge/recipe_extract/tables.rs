use super::*;

pub(super) struct TableRow {
    pub(super) cells: Vec<String>,
    pub(super) char_start: usize,
    pub(super) char_end: usize,
    /// Names the row states when its name cell listed several (`signal_data` +
    /// `signal_clock`); empty for an ordinary row.
    pub(super) names: Vec<String>,
}

/// Blank lines a table may contain between two rows.
///
/// `.docx`/`.xlsx` extraction writes one paragraph per row, so a table arrives as
/// `header, "", row, "", row, …`. Without this tolerance no Word or Excel table
/// ever opens: unit 5 measured 281 table rows in this corpus and zero entries.
/// Two is the bound because a longer gap is a section break, and reading across
/// it would swallow the prose that follows.
pub(super) const MAX_BLANK_LINES_IN_BLOCK: usize = 2;

/// Continuation lines one short row may absorb.
///
/// A cell that wraps in a `.docx` arrives as several paragraphs, so the row is
/// split into a first line that ends before the closing pipe plus one or two
/// more lines. Two is the bound: every wrapped row measured in this corpus is
/// two continuation lines (`充电方式切换：` + `输出高：…` + `输入高阻：… | 不配置 |`),
/// and a longer run is prose that happens to follow the table.
pub(super) const MAX_CONTINUATION_LINES: usize = 2;

/// A cell that reads as the *start* of a new row rather than the tail of one: a
/// bare sequence number (`15`), or a short marker (`1-M`, `3-E`, `A2`).
///
/// A row broken by a wrapped cell continues with prose or with the rest of a
/// sentence, never with one of these.
pub(super) fn is_row_start_cell(cell: &str) -> bool {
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
pub(super) struct CompletedRow {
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
pub(super) fn is_identifier_token(text: &str) -> bool {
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
pub(super) fn complete_row(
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
pub(super) fn complete_name_row(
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
pub(super) fn extract_tables(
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
pub(super) fn collect_rows(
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

pub(super) struct TableHeader {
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
pub(super) fn table_header(lines: &[Line<'_>], index: usize) -> Option<TableHeader> {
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
pub(super) fn next_non_blank(lines: &[Line<'_>], from: usize) -> Option<usize> {
    (from..lines.len()).find(|index| !lines[*index].text.trim().is_empty())
}

/// Cells of any table line, whatever its shape.
pub(super) fn data_cells(line: &str) -> Option<Vec<String>> {
    if is_pipe_row(line) {
        Some(split_pipe(line))
    } else {
        split_columns(line)
    }
}

pub(super) fn row_cells(line: &Line<'_>, width: usize) -> Option<Vec<String>> {
    let cells = data_cells(line.text)?;
    if cells.len() == width {
        Some(cells)
    } else {
        None
    }
}
