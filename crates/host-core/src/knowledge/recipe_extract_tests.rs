//! Extractor unit tests: table shapes, identifier kinds and span arithmetic.
//!
//! These stay next to the extraction rules rather than next to the database:
//! every assertion here is about what the text says, not about what was stored.
//!
//! Counts quoted in this file were measured on a private customer requirement
//! corpus that is not part of this repository. They are order-of-magnitude
//! evidence, not a reproducible benchmark.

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

| signal_buck_en | 充电使能，高有效 | 0 |

| signal_vbuck | 端电压监测 | 0 |
";

#[test]
fn a_table_separated_by_blank_lines_still_opens() {
    let doc = extract_document(&[DocChunk::new(WORD_SIGNAL_TABLE, 0)]);
    let enable = draft(&doc, ContractKind::Param, "signal_buck_en");
    assert_eq!(enable.params.len(), 1);
    assert_eq!(enable.params[0].description, "充电使能，高有效");
    assert!(doc.iter().any(|draft| draft.name == "signal_vbuck"));

    // The span still quotes the row itself, not the block it sits in.
    let quoted: String = WORD_SIGNAL_TABLE
        .chars()
        .skip(enable.char_start)
        .take(enable.char_end - enable.char_start)
        .collect();
    assert_eq!(quoted, "| signal_buck_en | 充电使能，高有效 | 0 |");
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

| 1 | 碰撞解锁驱动 | 碰撞后驱动两轮四门解锁 | 详细需求见附件 |

| 2 | 电容温度采样 | [-40,+125]℃，≤±2℃ |  |

| 3 | 充放电MOS控制 |  | 待确认 |
";

#[test]
fn a_requirement_table_is_read_through_its_own_headers() {
    let doc = extract_document(&[DocChunk::new(REQUIREMENT_TABLE, 0)]);
    let unlock = draft(&doc, ContractKind::Param, "碰撞解锁驱动");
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
/// one cell short. The real corpus has this shape in all three documents.
const WRAPPED_CELL_TABLE: &str = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| signal_buck_en | 充电使能，高有效 | 0 |

| signal_buck_fb | 充电方式切换：
输出高：恒流充电
输入高阻：恒压充电。 | 不配置 |

| signal_vbuck | 端电压监测，同时接入ADC和比较器输入端。 |  |

| 信号名 | 描述 | 上电/唤醒默认 |

| signal_wake | AFE唤醒信号，高有效 |  |
";

#[test]
fn a_wrapped_cell_is_completed_from_the_lines_below_it() {
    let doc = extract_document(&[DocChunk::new(WRAPPED_CELL_TABLE, 0)]);
    let feedback = draft(&doc, ContractKind::Param, "signal_buck_fb");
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
        doc.iter().any(|draft| draft.name == "signal_vbuck"),
        "{doc:?}"
    );
    // …and the repeated header still opens the next block instead of a row.
    assert!(
        doc.iter().any(|draft| draft.name == "signal_wake"),
        "{doc:?}"
    );
}

#[test]
fn a_completed_row_span_covers_every_line_it_was_built_from() {
    let doc = extract_document(&[DocChunk::new(WRAPPED_CELL_TABLE, 0)]);
    let feedback = draft(&doc, ContractKind::Param, "signal_buck_fb");
    let quoted: String = WRAPPED_CELL_TABLE
        .chars()
        .skip(feedback.char_start)
        .take(feedback.char_end - feedback.char_start)
        .collect();
    assert_eq!(
        quoted,
        "| signal_buck_fb | 充电方式切换：\n输出高：恒流充电\n输入高阻：恒压充电。 | 不配置 |"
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
fn a_wrapped_name_cell_is_not_joined_into_one_name() {
    // `signal_data` and `signal_clock` are two signals in one cell. Joining them
    // into the single name `signal_data signal_clock` would put a name in the
    // book that no document writes and no script can call, so the row is read
    // as two entries — one per name — each quoting the row it comes from.
    let text = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| signal_int1 | AFE故障上报中断输入，低有效 |  |

| signal_data
signal_clock | IIC总线，通过IIC总线下达均衡指令。 |  |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains(' ')),
        "a name is never assembled from two lines: {doc:?}"
    );
    assert!(
        doc.iter().any(|draft| draft.name == "signal_data"),
        "{doc:?}"
    );
    assert!(
        doc.iter().any(|draft| draft.name == "signal_clock"),
        "{doc:?}"
    );
}

// ---- Unit 6e: 类别/信号 headers, and a name cell that wrapped in Word ----

#[test]
fn a_requirement_table_names_its_rows_under_类别() {
    // `序号 | 类别 | 要求说明 | 备注` is the sheet a technical requirement
    // workbook uses; 类别 names the row (`工作温度`), 序号 is only a shape.
    let text = "\
| 序号 | 类别 | 要求说明 | 备注 |

| 1 | 工作温度 | -40℃~85℃ |  |

| 2 | 防水等级 | IP67 |  |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let temperature = draft(&doc, ContractKind::Param, "工作温度");
    // 要求说明 is the description column; the value stays in it.
    assert_eq!(temperature.params[0].description, "-40℃~85℃");
    assert!(doc.iter().any(|draft| draft.name == "防水等级"), "{doc:?}");
    // The value cell stays a value: IP67 is a description, never a name.
    assert!(doc.iter().all(|draft| draft.name != "IP67"), "{doc:?}");
    assert!(
        !doc.iter()
            .any(|draft| draft.name == "1" || draft.name == "2"),
        "{doc:?}"
    );
}

#[test]
fn a_bare_信号_column_names_the_rows() {
    // A signal table often leaves 名称 implicit: the column is just 信号.
    let text = "\
| 信号 | 描述 | 上电默认 |

| signal_buck_en | 充电使能，高有效 | 0 |

| signal_buck_fb | 充电状态反馈 | 0 |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    let enable = draft(&doc, ContractKind::Param, "signal_buck_en");
    assert_eq!(enable.params[0].description, "充电使能，高有效");
    assert!(
        doc.iter().any(|draft| draft.name == "signal_buck_fb"),
        "{doc:?}"
    );
}

/// The corpus shape: a signal table row whose **name** cell holds two names on
/// two lines, followed by the temperature table that shares its width.
const WRAPPED_NAME_TABLE: &str = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| signal_int1 | AFE故障上报中断输入，低有效 |  |

| signal_data
signal_clock | IIC总线，通过IIC总线下达均衡指令。 |  |

| signal_wake | AFE唤醒信号，高有效 |  |

| 温度 | Uov_cell | Uno_cell |

| Tamb≤60℃ | 2.8 | 2.7 |
";

#[test]
fn a_wrapped_name_cell_yields_one_entry_per_name_with_the_rows_span() {
    let doc = extract_document(&[DocChunk::new(WRAPPED_NAME_TABLE, 0)]);
    let data = draft(&doc, ContractKind::Param, "signal_data");
    let clock = draft(&doc, ContractKind::Param, "signal_clock");
    // Both names share the row's description…
    assert!(data.params[0].description.contains("IIC总线"), "{doc:?}");
    assert_eq!(data.params[0].description, clock.params[0].description);
    // …and both quote the two source lines verbatim, not a synthesised row.
    for entry in [data, clock] {
        let quoted: String = WRAPPED_NAME_TABLE
            .chars()
            .skip(entry.char_start)
            .take(entry.char_end - entry.char_start)
            .collect();
        assert_eq!(
            quoted,
            "| signal_data\nsignal_clock | IIC总线，通过IIC总线下达均衡指令。 |  |"
        );
    }
}

#[test]
fn a_name_fold_that_is_not_two_identifiers_drops_the_whole_row() {
    // A fragment followed by prose is not a name list: the joined cell would be
    // `probe_x1 充电使能，高有效`. Emitting either half would invent a name or a
    // description-shaped entry, so the row produces nothing at all.
    let text = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| signal_buck_en | 充电使能，高有效 | 0 |

| probe_x1
充电使能，高有效 | 0 |  |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains("probe_x")),
        "a row that cannot be split into identifiers must be dropped: {doc:?}"
    );
    assert!(
        doc.iter().any(|draft| draft.name == "signal_buck_en"),
        "{doc:?}"
    );

    // A fragment completed by a bare value is refused for the same reason.
    let numeric = "\
| 信号名 | 描述 | 默认 |

| signal_buck_en | 充电使能 | 0 |

| probe_y1
1 | 0 |  |
";
    let doc = extract_document(&[DocChunk::new(numeric, 0)]);
    assert!(
        doc.iter()
            .all(|draft| !draft.name.contains("probe_y") && draft.name != "1"),
        "{doc:?}"
    );
}

#[test]
fn a_repaired_name_row_does_not_swallow_the_temperature_table() {
    // Regression for the +4-rows-per-document failure unit 5d measured: the
    // temperature table below the signal table has the same width and no header
    // of its own, so reading past the repaired row turns it into parameters.
    let doc = extract_document(&[DocChunk::new(WRAPPED_NAME_TABLE, 0)]);
    for junk in ["温度", "Tamb≤60℃", "Uov_cell", "2.8"] {
        assert!(
            doc.iter().all(|draft| draft.name != junk),
            "{junk} came from the temperature table: {doc:?}"
        );
    }
    assert_eq!(
        doc.iter()
            .filter(|draft| draft.params[0].description.contains("IIC总线"))
            .count(),
        2,
        "{doc:?}"
    );
}

#[test]
fn a_form_legend_is_not_read_as_a_table() {
    // The diagnostic questionnaire writes a legend as `内容类 | 类别 | 描述…`.
    // 类别 names a *cell pair*, not a column, and the third cell is a sentence:
    // without the label rule the twenty rows under it become parameters named
    // 子类/显示码/…
    let text = "\
| 内容类 | 类别 | 描述诊断的总体所属范围，系统级诊断类别如下： |

|  | 子类 | 描述该诊断所属的具体类型 |

|  | 显示码 | 五位标准故障码+两位低字节 |
";
    assert!(
        extract_document(&[DocChunk::new(text, 0)]).is_empty(),
        "a legend whose cells are sentences is not a header"
    );
}

#[test]
fn noise_tokens_never_become_entry_names() {
    // The tokens unit 5 found in the book, now inside a 类别 table's value
    // column: they stay values.
    let text = "\
| 序号 | 类别 | 要求说明 | 备注 |

| 1 | 防水等级 | IP67 |  |

| 2 | 唤醒源 | KL15 硬线唤醒、KL30 常电 | 详见 TSR015 |

| 3 | 无效值 | 0x00 / 0xFF |  |
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    for token in ["KL15", "KL30", "IP67", "0x00", "0xFF", "TSR015"] {
        assert!(
            doc.iter().all(|draft| !draft.name.contains(token)),
            "{token} became a name: {doc:?}"
        );
    }
    assert!(doc.iter().any(|draft| draft.name == "防水等级"), "{doc:?}");
}

#[test]
fn a_repaired_block_stops_at_an_unclosed_line() {
    // `| TSR No. | FSR-ID | TSR内容` is the wrapped header of the next table. Its
    // width happens to match, and it does not end with a pipe: once this block
    // has been repaired, that is a sibling table, not a row.
    let text = "\
| 信号名 | 描述 | 上电/唤醒默认 |

| signal_buck_en | 充电使能，高有效 | 0 |

| signal_buck_fb | 充电方式切换：
输出高：恒流充电
输入高阻：恒压充电。 | 不配置 |

| signal_vbuck | 端电压监测。 |  |

| TSR No. | FSR-ID | TSR内容
TSR Content | 安全等级
";
    let doc = extract_document(&[DocChunk::new(text, 0)]);
    assert!(
        doc.iter().all(|draft| !draft.name.contains("TSR")),
        "a sibling table's wrapped header is not a row: {doc:?}"
    );
    assert!(
        doc.iter().any(|draft| draft.name == "signal_vbuck"),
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

/// A DBC matrix in the shape a real project ships: a name list, two frames with
/// signals, the comment and value sections at the end, and tool settings
/// (`BA_DEF_`, `BA_`, `SIG_GROUP_`) that are not contract facts.
const DBC: &str = r#"VERSION ""

NS_ :
	NS_DESC_
	CM_
	BA_DEF_
	VAL_

BS_:

BU_: NodeA

BO_ 80 Srs50: 8 Vector__XXX
 SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] "" NodeA
 SG_ SrsCycCntr050 : 51|4@0+ (1,0) [0|15] "" NodeA

BO_ 419361024 ExtFrame: 8 NodeA
 SG_ Cell1Vol m0 : 7|8@1- (0.1,0) [0|25.5] "V" Vector__XXX

BO_ 597 Frame255: 32 NodeA
 SG_ BoardTemp : 55|8@0+ (1,-50) [-50|205] "C" Vector__XXX

CM_ BO_ 80 "碰撞报文";
CM_ SG_ 80 SrsCrashOutpStsChks "碰撞校验信号";
CM_ BO_ 597 "";
VAL_ 80 SrsCrashOutpStsChks 0 "NoCrash" 1 "crash" ;
BA_DEF_ SG_ "GenSigStartValue" FLOAT 0 2147483647;
BA_ "GenSigStartValue" SG_ 80 SrsCrashOutpStsChks 0;
"#;

/// The rendered document, which is what the extractor and the stored chunks see.
fn dbc_text() -> String {
    super::dbc::to_text(DBC.as_bytes()).expect("dbc text")
}

fn slice(text: &str, start: usize, end: usize) -> String {
    text.chars().skip(start).take(end - start).collect()
}

#[test]
fn a_dbc_frame_becomes_a_message_with_its_raw_id() {
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text.clone(), 0)]);

    let frame = draft(&doc, ContractKind::Message, "Srs50");
    assert_eq!(frame.did, "0x50");
    assert_eq!(frame.params[0].range, "dlc 8");
    assert!(frame.params[0].description.contains("sender Vector__XXX"));

    // A 29-bit id is stored in the form a script writes, not the decimal the
    // file prints.
    let extended = draft(&doc, ContractKind::Message, "ExtFrame");
    assert_eq!(extended.did, "0x18FEF100");
    assert!(extended.params[0].description.contains("raw id 419361024"));
}

#[test]
fn a_dbc_signal_becomes_a_param_with_limits_and_unit() {
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text, 0)]);

    let signal = draft(&doc, ContractKind::Param, "BoardTemp");
    let param = &signal.params[0];
    assert_eq!(param.range, "-50|205");
    assert_eq!(param.data_type, "u8");
    assert!(param.description.contains("unit \"C\""), "{param:?}");
    assert!(param.description.contains("bit 55|8@0+"), "{param:?}");
    assert!(
        param.description.contains("factor 1 offset -50"),
        "{param:?}"
    );
    assert!(
        param.description.contains("message Frame255 (0x255)"),
        "{param:?}"
    );

    // Signed and little-endian: `u`/`i` and the order token come from the line.
    let scaled = draft(&doc, ContractKind::Param, "Cell1Vol");
    assert_eq!(scaled.params[0].data_type, "i8");
    assert_eq!(scaled.params[0].range, "0|25.5");
    assert!(scaled.params[0].description.contains("bit 7|8@1-"));
    assert!(scaled.params[0].description.contains("factor 0.1"));
}

#[test]
fn a_dbc_comment_lands_on_the_entry_it_comments() {
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text, 0)]);

    let frame = draft(&doc, ContractKind::Message, "Srs50");
    assert!(
        frame.params[0].description.contains("碰撞报文"),
        "{:?}",
        frame.params[0]
    );
    let signal = draft(&doc, ContractKind::Param, "SrsCrashOutpStsChks");
    assert!(
        signal.params[0].description.contains("碰撞校验信号"),
        "{:?}",
        signal.params[0]
    );
    // An empty comment is not an attachment: the entry keeps only what the line
    // says, rather than a dangling separator.
    let empty = draft(&doc, ContractKind::Message, "Frame255");
    assert_eq!(empty.params[0].description, "sender NodeA; raw id 597");
}

#[test]
fn a_dbc_value_table_becomes_the_value_domain() {
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text, 0)]);

    let signal = draft(&doc, ContractKind::Param, "SrsCrashOutpStsChks");
    assert_eq!(signal.params[0].range, "0|15; 0=NoCrash, 1=crash");
    // A signal without a value table keeps its bare limits.
    let plain = draft(&doc, ContractKind::Param, "SrsCycCntr050");
    assert_eq!(plain.params[0].range, "0|15");
}

#[test]
fn dbc_noise_lines_are_skipped_without_an_entry_or_a_panic() {
    // The tool settings, the name list and a line that only looks like a frame
    // are not entries. `BA_ … SG_ 80 …` also contains two pipes once split.
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text.clone(), 0)]);
    assert!(doc.iter().all(|draft| !draft.name.contains('"')), "{doc:?}");
    assert!(
        doc.iter()
            .all(|draft| !draft.name.starts_with("BA_") && !draft.name.starts_with("NS_")),
        "{doc:?}"
    );
    let messages = doc
        .iter()
        .filter(|draft| draft.kind == ContractKind::Message)
        .count();
    let params = doc
        .iter()
        .filter(|draft| draft.kind == ContractKind::Param)
        .count();
    assert_eq!((messages, params), (3, 4), "{doc:?}");

    // A file with no frame and no signal is refused, not imported empty.
    assert!(super::dbc::to_text(b"VERSION \"\"\n").is_err());
}

#[test]
fn a_dbc_span_quotes_the_source_lines_verbatim() {
    let text = dbc_text();
    let doc = extract_document(&[DocChunk::new(text.clone(), 0)]);

    // A frame span is its own `BO_` line plus the comment line that belongs to
    // it — both verbatim from the file.
    let frame = draft(&doc, ContractKind::Message, "Srs50");
    assert_eq!(
        slice(&text, frame.char_start, frame.char_end),
        "BO_ 80 Srs50: 8 Vector__XXX\nCM_ BO_ 80 \"碰撞报文\";"
    );

    // A signal span covers its line, its comment and its value table.
    let signal = draft(&doc, ContractKind::Param, "SrsCrashOutpStsChks");
    assert_eq!(
        slice(&text, signal.char_start, signal.char_end),
        "SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA\n\
         CM_ SG_ 80 SrsCrashOutpStsChks \"碰撞校验信号\";\n\
         VAL_ 80 SrsCrashOutpStsChks 0 \"NoCrash\" 1 \"crash\" ;"
    );

    // Every quoted line is a line of the source file, byte for byte.
    for draft in &doc {
        let quoted = slice(&text, draft.char_start, draft.char_end);
        for line in quoted.lines() {
            assert!(
                DBC.lines().any(|source| source.trim() == line),
                "span quotes a line the file does not have: {line:?}"
            );
        }
    }
}

#[test]
fn dbc_offsets_survive_a_chunk_split() {
    // The importer hands the extractor chunks with their own offsets; a frame
    // and its signals must still quote the document, not the chunk.
    let text = dbc_text();
    let split = text.chars().count() / 2;
    let first: String = text.chars().take(split).collect();
    let second: String = text.chars().skip(split).collect();
    let doc = extract_document(&[DocChunk::new(first, 0), DocChunk::new(second, split)]);
    let frame = draft(&doc, ContractKind::Message, "Frame255");
    assert_eq!(
        slice(&text, frame.char_start, frame.char_end),
        "BO_ 597 Frame255: 32 NodeA"
    );
}

/// A Chinese checklist/requirement table names its rows under 准入不合格类型,
/// with prose under 详细描述 and exceptions under 特殊情况说明. All three must
/// map onto the extractor's roles so the row becomes a contract entry.
const CHECKLIST_TABLE: &str = "\
| 序号 | 准入不合格类型 | 详细描述 | 特殊情况说明 |\n\
| 1 | 冒烟失败 | 针对所有版本，上游测试报告合格但系统测试P0用例执行失败即冒烟失败 | 偶现问题导致冒烟失败等情况不做考核 |\n\
| 2 | 准入文档缺失 | 项目的功能清单、功能定义文档缺失 |  |\n";

#[test]
fn a_chinese_checklist_table_becomes_contract_entries() {
    let doc = extract_document(&[DocChunk::new(CHECKLIST_TABLE, 0)]);
    assert!(
        doc.iter().any(|d| d.name == "冒烟失败"),
        "the 准入不合格类型 column must name the row: {doc:?}"
    );
    assert!(
        doc.iter().any(|d| d.name == "准入文档缺失"),
        "every checklist row, not just the first: {doc:?}"
    );
}
