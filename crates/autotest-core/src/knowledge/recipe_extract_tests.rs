//! Extractor unit tests: table shapes, identifier kinds and span arithmetic.
//!
//! These stay next to the extraction rules rather than next to the database:
//! every assertion here is about what the text says, not about what was stored.

use super::recipe::ContractKind;
use super::recipe_extract::{extract_document, ContractDraft, DocChunk};

const INTERFACE_DOC: &str = "\
# 诊断服务

## 0x22 读取数据

| 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- |
| 0x22 | hex | 0x00~0xFF | 按标识符读取数据 |
| timeout_ms | int | 1~5000 | 应答超时，默认 500 |

DID 0xF190 用于读取 VIN。
";

fn draft<'a>(drafts: &'a [ContractDraft], kind: ContractKind, name: &str) -> &'a ContractDraft {
    drafts
        .iter()
        .find(|draft| draft.kind == kind && draft.name == name)
        .unwrap_or_else(|| panic!("missing {kind:?} {name}: {drafts:?}"))
}

#[test]
fn markdown_table_yields_a_parameter_with_a_span() {
    let doc = extract_document(&[DocChunk::new(INTERFACE_DOC, 0)]);
    let timeout = draft(&doc, ContractKind::Param, "timeout_ms");
    assert_eq!(timeout.params.len(), 1);
    assert_eq!(timeout.params[0].data_type, "int");
    assert_eq!(timeout.params[0].range, "1~5000");
    assert!(timeout.params[0].description.contains("应答超时"));

    // The span covers exactly the row's own line, and re-reading it gives the
    // row back verbatim.
    let text: String = INTERFACE_DOC
        .chars()
        .skip(timeout.char_start)
        .take(timeout.char_end - timeout.char_start)
        .collect();
    assert_eq!(text, "| timeout_ms | int | 1~5000 | 应答超时，默认 500 |");
    assert_eq!(
        timeout.span_label("doc-1"),
        format!("doc-1:{}-{}", timeout.char_start, timeout.char_end)
    );
}

#[test]
fn did_identifier_is_one_entry_of_the_documented_kind() {
    // `0x22` appears in the heading, the table and the prose; `$22` is the same
    // DID. Exactly one entry, kind `did`.
    let text = "# DID 0x22\n\n读取 0x22 数据，也写作 $22。\n";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let dids: Vec<&ContractDraft> = doc
        .iter()
        .filter(|draft| draft.kind == ContractKind::Did && draft.name == "0x22")
        .collect();
    assert_eq!(dids.len(), 1, "{doc:?}");
    assert_eq!(dids[0].did, "0x22");
    // The span points at the first literal, not at the whole document.
    assert_eq!(
        text.chars()
            .skip(dids[0].char_start)
            .take(dids[0].char_end - dids[0].char_start)
            .collect::<String>(),
        "0x22"
    );
}

#[test]
fn mixed_language_headers_are_recognised() {
    let text = "\
Name | 类型 | 取值范围 | Description
voltage | float | 0~30 | 母线电压
current | float | 0~100 | 母线电流
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let voltage = draft(&doc, ContractKind::Param, "voltage");
    assert_eq!(voltage.params[0].data_type, "float");
    assert_eq!(voltage.params[0].range, "0~30");
    assert_eq!(voltage.params[0].description, "母线电压");
    assert!(doc.iter().any(|draft| draft.name == "current"));
}

#[test]
fn an_interface_table_names_callables_not_parameters() {
    let text = "\
| 接口名 | 参数 | 返回值 | 错误码 |
| --- | --- | --- | --- |
| ReadDataByIdentifier | did | data, status | 0x31, 0x22 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let callable = draft(&doc, ContractKind::Callable, "ReadDataByIdentifier");
    assert_eq!(callable.returns, vec!["data", "status"]);
    assert_eq!(callable.errors, vec!["0x31", "0x22"]);
}

#[test]
fn prose_with_double_spaces_is_not_a_table() {
    let text = "母线  电压  超过  30V  时  进入  过压保护\n控制器  报故障\n";
    assert!(extract_document(&[DocChunk::new(text, 0)])
        .iter()
        .all(|draft| draft.kind != ContractKind::Param));
}

#[test]
fn spans_are_absolute_across_chunks() {
    let first = "# 一\n\nDID 0x22 读数据\n";
    let second = "DID 0xF190 读 VIN\n";
    let offset = first.chars().count() + 2;
    let doc = extract_document(&[DocChunk::new(first, 0), DocChunk::new(second, offset)]);
    let vin = draft(&doc, ContractKind::Did, "0xf190");
    assert!(vin.char_start >= offset);
    let whole = format!("{first}\n\n{second}");
    assert_eq!(
        whole
            .chars()
            .skip(vin.char_start)
            .take(vin.char_end - vin.char_start)
            .collect::<String>()
            .to_lowercase(),
        "0xf190"
    );
}

// ---- Unit 5c: blank-line tables, requirement headers, and the noise they fed ----

/// The shape a `.docx`/`.xlsx` import produces: one paragraph per row, so every
/// row is separated from the next by an empty line.
const WORD_SIGNAL_TABLE: &str = "\
## 信号定义

| 信号名 | 描述 | 上电默认 |

| uC_DOH_BUCK_EN | 充电使能，高有效 | 0 |

| uC_IA_VBuck_OUT | 超级电容端电压监测 | 0 |
";

#[test]
fn a_table_separated_by_blank_lines_still_opens() {
    let doc = extract_document(&[DocChunk::new(WORD_SIGNAL_TABLE, 0)]);
    let enable = draft(&doc, ContractKind::Param, "uC_DOH_BUCK_EN");
    assert_eq!(enable.params.len(), 1);
    assert_eq!(enable.params[0].description, "充电使能，高有效");
    assert!(doc.iter().any(|draft| draft.name == "uC_IA_VBuck_OUT"));

    // The span still quotes the row itself, not the block it sits in.
    let quoted: String = WORD_SIGNAL_TABLE
        .chars()
        .skip(enable.char_start)
        .take(enable.char_end - enable.char_start)
        .collect();
    assert_eq!(quoted, "| uC_DOH_BUCK_EN | 充电使能，高有效 | 0 |");
}

#[test]
fn more_than_two_blank_lines_end_the_table() {
    // A gap that large is a section break; reading across it would swallow the
    // prose that follows as if it were table rows.
    let text = "\
| 参数名 | 说明 |

| first_signal | 第一 |



| second_signal | 第二 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let names: Vec<&str> = doc.iter().map(|draft| draft.name.as_str()).collect();
    assert_eq!(names, vec!["first_signal"], "{doc:?}");
}

#[test]
fn a_row_of_a_different_width_ends_the_table() {
    let text = "\
| 信号名 | 描述 |

| first_signal | 第一行 |

| second_signal | 第二行 |

| wrapped | more | cells |

| orphan_signal | 第三行 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let names: Vec<&str> = doc.iter().map(|draft| draft.name.as_str()).collect();
    assert!(names.contains(&"first_signal"), "{doc:?}");
    assert!(names.contains(&"second_signal"), "{doc:?}");
    // The three-cell row closes the block; the row after it must not be
    // attributed to a table it is not part of.
    assert!(!names.contains(&"orphan_signal"), "{doc:?}");
}

/// The requirement-table headers of the real corpus (`序号 | 功能项 | 参数说明 | 备注`),
/// which no synonym table entry covered before unit 5c.
const REQUIREMENT_TABLE: &str = "\
| 序号 | 功能项 | 参数说明 | 备注 |

| 1 | 碰撞CPM控制解锁 | 碰撞后驱动两轮四门解锁 | 详细需求见附件 |

| 2 | 电容温度采样 | [-40,+125]℃，≤±2℃ |  |

| 3 | 充放电MOS控制 |  | 待确认 |
";

#[test]
fn a_requirement_table_is_read_through_its_own_headers() {
    let doc = extract_document(&[DocChunk::new(REQUIREMENT_TABLE, 0)]);
    let unlock = draft(&doc, ContractKind::Param, "碰撞CPM控制解锁");
    assert!(unlock.params[0].description.contains("两轮四门"));

    // 序号 names no entry: sequence numbers are a shape, not a name.
    assert!(
        !doc.iter()
            .any(|draft| draft.name == "1" || draft.name == "2" || draft.name == "3"),
        "{doc:?}"
    );

    // 备注 is the description of last resort.
    let mos = draft(&doc, ContractKind::Param, "充放电MOS控制");
    assert_eq!(mos.params[0].description, "待确认");
}

#[test]
fn a_table_of_sequence_numbers_only_is_not_a_parameter_list() {
    let text = "\
| 序号 | 描述 |

| 1 | 第一条 |

| 2 | 第二条 |
";
    assert!(
        extract_document(&[DocChunk::new(text, 0)]).is_empty(),
        "序号 alone must not open a parameter table"
    );
}

#[test]
fn a_column_of_bare_literals_is_not_a_name_column() {
    // Unit 5 measured six `param` rows that were nothing but these values.
    let text = "\
| 参数名 | 说明 |

| 0x00 | 无效值 |

| 0x01 | 开关按下 |

| 0xFF | 保留 |
";
    assert!(
        extract_document(&[DocChunk::new(text, 0)]).is_empty(),
        "a value column must not become parameter names"
    );

    // Inside a column that does hold names, the literal rows are skipped too.
    let mixed = "\
| 参数名 | 说明 |

| 0x00 | 无效值 |

| voltage | 母线电压 |
";
    let doc = extract_document(&[DocChunk::new(mixed, 0)]);
    let names: Vec<&str> = doc.iter().map(|draft| draft.name.as_str()).collect();
    assert_eq!(names, vec!["voltage"], "{doc:?}");
}

/// A table row whose *description* cell wraps in Word: the row arrives as three
/// paragraphs and the first one stops before the closing pipe, so the row looks
/// one cell short. The real corpus has this shape in all three CPM documents.
const WRAPPED_CELL_TABLE: &str = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| uC_DOH_BUCK_EN | 充电使能，高有效 | 0 |

| uC_DOH_BUCK_FB | 充电方式切换：
输出高：恒流充电
输入高阻：恒压充电。 | 不配置 |

| uC_IA_VBuck_OUT | 超级电容端电压监测，同时接入ADC和比较器输入端。 |  |

| 信号名 | 描述 | 上电/唤醒默认 |

| uC_DOH_TS | AFE唤醒信号，高有效 |  |
";

#[test]
fn a_wrapped_cell_is_completed_from_the_lines_below_it() {
    let doc = extract_document(&[DocChunk::new(WRAPPED_CELL_TABLE, 0)]);
    let feedback = draft(&doc, ContractKind::Param, "uC_DOH_BUCK_FB");
    // The whole cell, joined with a space, and no continuation left as prose.
    assert!(
        feedback.params[0].description.contains("充电方式切换"),
        "{doc:?}"
    );
    assert!(
        feedback.params[0].description.contains("恒流充电"),
        "{doc:?}"
    );
    assert!(
        feedback.params[0].description.contains("恒压充电"),
        "{doc:?}"
    );
    assert!(!feedback.params[0].description.contains('\n'), "{doc:?}");
    // The row that follows the repaired one is still part of the block.
    assert!(
        doc.iter().any(|draft| draft.name == "uC_IA_VBuck_OUT"),
        "{doc:?}"
    );
    // …and the repeated header still opens the next block instead of a row.
    assert!(doc.iter().any(|draft| draft.name == "uC_DOH_TS"), "{doc:?}");
}

#[test]
fn a_completed_row_span_covers_every_line_it_was_built_from() {
    let doc = extract_document(&[DocChunk::new(WRAPPED_CELL_TABLE, 0)]);
    let feedback = draft(&doc, ContractKind::Param, "uC_DOH_BUCK_FB");
    let quoted: String = WRAPPED_CELL_TABLE
        .chars()
        .skip(feedback.char_start)
        .take(feedback.char_end - feedback.char_start)
        .collect();
    assert_eq!(
        quoted,
        "| uC_DOH_BUCK_FB | 充电方式切换：\n输出高：恒流充电\n输入高阻：恒压充电。 | 不配置 |"
    );
}

#[test]
fn a_closed_short_row_is_not_joined_to_the_row_below() {
    // Both rows are short but closed, which means the missing cell was left out
    // on purpose: this is a temperature table, not a wrapped signal row. Joining
    // them would invent a row `温度 | Uov_cell Tamb≤60℃ | 2.8`.
    let text = "\
| 信号名 | 描述 | 默认 |

| 温度 | Uov_cell |

| Tamb≤60℃ | 2.8 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains("温度")),
        "a closed short row must not absorb the next row: {doc:?}"
    );
    assert!(
        doc.iter().all(|draft| !draft.name.contains("Tamb")),
        "{doc:?}"
    );
}

#[test]
fn more_than_two_continuation_lines_are_not_merged() {
    // Three continuation lines is prose after the table, not a wrapped cell.
    let text = "\
| 信号名 | 描述 | 默认 |

| broken_signal | 第一段
第二段
第三段
第四段 | 0 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.is_empty(),
        "no row may be built from four lines: {doc:?}"
    );
}

#[test]
fn a_wrapped_name_cell_is_not_joined_into_a_name() {
    // `uC_AFE_SDA1` and `uC_AFE_SCL1` are two signals in one cell. Joining them
    // would put the name `uC_AFE_SDA1 uC_AFE_SCL1` in the book, which no
    // document writes and no script can call.
    let text = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| uC_AFE_SDA1
uC_AFE_SCL1 | IIC总线，通过IIC总线下达均衡指令。 |  |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains(' ')),
        "a name is never assembled from two lines: {doc:?}"
    );
    assert!(
        doc.iter().all(|draft| !draft.name.contains("uC_AFE")),
        "{doc:?}"
    );
}

#[test]
fn a_repaired_block_stops_at_an_unclosed_line() {
    // `| TSR No. | FSR-ID | TSR内容` is the wrapped header of the next table. Its
    // width happens to match, and it does not end with a pipe: once this block
    // has been repaired, that is a sibling table, not a row.
    let text = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| uC_DOH_BUCK_EN | 充电使能，高有效 | 0 |

| uC_DOH_BUCK_FB | 充电方式切换：
输出高：恒流充电
输入高阻：恒压充电。 | 不配置 |

| uC_IA_VBuck_OUT | 超级电容端电压监测。 |  |

| TSR No. | FSR-ID | TSR内容
TSR Content | 安全等级
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains("TSR")),
        "a sibling table's wrapped header is not a row: {doc:?}"
    );
    assert!(
        doc.iter().any(|draft| draft.name == "uC_IA_VBuck_OUT"),
        "{doc:?}"
    );
}

#[test]
fn terminal_names_and_ratings_are_not_model_entries() {
    // The exact identifiers unit 5 found in the book: a clamp signal, a ground
    // label, an ingress-protection rating and a test-report id.
    let text = "\
# 接口

KL15 硬线唤醒；KL30 常电；KL31 接地；防护等级 IP67；详见 TSR015。
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(doc.is_empty(), "{doc:?}");
}
