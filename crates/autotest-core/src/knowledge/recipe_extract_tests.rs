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
