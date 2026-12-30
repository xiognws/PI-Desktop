use super::*;

#[test]
fn suffixes_follow_python_path_semantics() {
    assert_eq!(suffix_of("a/b/c.MD"), ".md");
    assert_eq!(suffix_of(r"a\b\c.TXT"), ".txt");
    assert_eq!(suffix_of("noext"), "");
    assert_eq!(suffix_of(".bashrc"), "");
    assert!(is_supported("需求.md"));
    assert!(!is_supported("需求.doc"));
}

#[test]
fn markdown_is_read_verbatim_and_normalised() {
    let raw = "\u{feff}# 标题\r\n\r\n正文  \r\n".as_bytes();
    let extracted = extract_text("a.md", raw).expect("extract");
    assert_eq!(extracted.format, "text");
    assert_eq!(extracted.text, "# 标题\n\n正文");
    assert!(!extracted.truncated);
}

#[test]
fn json_is_pretty_printed_keeping_key_order() {
    // Python's json.dumps(indent=2) keeps insertion order and prints
    // `: ` after a key; the source order must survive.
    let extracted = extract_text(
        "spec.json",
        "{\"名称\":\"单体电压\",\"范围\":[0,5000],\"空\":{},\"列表\":[]}".as_bytes(),
    )
    .expect("extract");
    assert_eq!(extracted.format, "json");
    assert_eq!(
            extracted.text,
            "{\n  \"名称\": \"单体电压\",\n  \"范围\": [\n    0,\n    5000\n  ],\n  \"空\": {},\n  \"列表\": []\n}"
        );
}

#[test]
fn invalid_json_stays_as_written() {
    let extracted = extract_text("data.jsonl", b"{\"a\":1}\n{\"b\":2}").expect("extract");
    assert_eq!(extracted.format, "json");
    assert_eq!(extracted.text, "{\"a\":1}\n{\"b\":2}");
}

#[test]
fn html_keeps_text_nodes_and_drops_scripts() {
    let html = b"<html><head><style>b{}</style><script>var x=1;</script></head>\
                     <body><h1>Report</h1><p>a &amp; b</p><p>l&nbsp;m</p></body></html>";
    let extracted = extract_text("page.html", html).expect("extract");
    assert_eq!(extracted.format, "html");
    assert_eq!(extracted.text, "Report\na & b\nl\u{a0}m");
}

#[test]
fn empty_text_is_an_error_not_an_empty_document() {
    assert_eq!(
        extract_text("blank.md", b"   \n\n").unwrap_err(),
        "文件里没有可读文本（可能是扫描版 PDF 或空文档）"
    );
}

#[test]
fn pdf_says_so_explicitly() {
    assert!(extract_text("a.pdf", b"%PDF-1.4")
        .unwrap_err()
        .starts_with("PDF "));
}

#[test]
fn xlsx_matches_the_openpyxl_reading() {
    // Same bytes the Python service imported; same text it produced.
    let bytes = super::super::office_fixtures::unhex(super::super::office_fixtures::XLSX_HEX);
    let extracted = extract_text("指标.xlsx", &bytes).expect("extract");
    assert_eq!(extracted.format, "xlsx");
    assert_eq!(extracted.text, super::super::office_fixtures::XLSX_TEXT);
}

#[test]
fn docx_heading_paragraph_and_table_match_python_docx() {
    let document = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>电池需求</w:t></w:r></w:p>
<w:p><w:r><w:t>单体电压 0~5000 mV，周期 100 ms。</w:t></w:r></w:p>
<w:tbl>
  <w:tr><w:tc><w:p><w:r><w:t>信号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>单位</w:t></w:r></w:p></w:tc></w:tr>
  <w:tr><w:tc><w:p><w:r><w:t>单体电压</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>mV</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
</w:body></w:document>"#;
    let bytes = super::zip::build_stored_zip(&[("word/document.xml", document.as_bytes(), false)]);
    let extracted = extract_text("需求.docx", &bytes).expect("extract");
    assert_eq!(extracted.format, "docx");
    assert_eq!(extracted.text, super::super::office_fixtures::DOCX_TEXT);
}

#[test]
fn unknown_suffix_lists_what_is_supported() {
    let message = extract_text("a.doc", b"x").unwrap_err();
    assert!(message.starts_with("不支持的文件类型 .doc；支持：.bat, .c, .cfg"));
}

#[test]
fn docx_reads_a_real_word_file() {
    // Word writes the same shape as this sample: paragraphs with styles, and
    // a table after the body.
    let document = r#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>需求</w:t></w:r></w:p>
<w:p><w:r><w:t>单体电压 0~5000 mV</w:t></w:r><w:r><w:tab/><w:t>周期 100 ms</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>信号</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>单位</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>"#;
    let bytes = super::zip::build_stored_zip(&[("word/document.xml", document.as_bytes(), true)]);
    let extracted = extract_text("spec.docx", &bytes).expect("extract");
    assert_eq!(extracted.format, "docx");
    assert_eq!(
        extracted.text,
        "# 需求\n\n单体电压 0~5000 mV\t周期 100 ms\n\n| 信号 | 单位 |"
    );
}

#[test]
fn dbc_is_read_as_a_can_matrix() {
    let raw = b"BO_ 80 Srs50: 8 Vector__XXX\n \
                    SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA\n";
    let extracted = extract_text("Matrix.dbc", raw).expect("extract");
    assert_eq!(extracted.format, "dbc");
    assert!(is_supported("Matrix.dbc"));
    assert!(
        extracted
            .text
            .starts_with("# CAN 矩阵（DBC）：1 报文 / 1 信号"),
        "{}",
        extracted.text
    );
    // The line is kept verbatim: the span into this text is what a recipe
    // entry quotes back.
    assert!(extracted
        .text
        .contains("SG_ SrsCrashOutpStsChks : 3|4@0+ (1,0) [0|15] \"\" NodeA"));
}

#[test]
fn a_dbc_without_frames_says_so() {
    assert_eq!(
        extract_text("empty.dbc", b"VERSION \"\"\n").unwrap_err(),
        "DBC 文件里没有 BO_ 或 SG_ 行，无法读取 CAN 矩阵"
    );
}
