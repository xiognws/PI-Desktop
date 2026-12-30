use super::*;
use crate::knowledge::recipe_citations;
use crate::knowledge::recipe_extract::ParamDraft;
use crate::workflow::store;

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("project schema");
    store::ensure_workflow_tables(&conn).expect("workflow tables");
    crate::knowledge::store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

fn callable(conn: &Connection, name: &str, service: &str, did: &str, start: usize) {
    let draft = crate::knowledge::recipe_extract::ContractDraft {
        kind: recipe::ContractKind::Callable,
        name: name.to_string(),
        service: service.to_string(),
        did: did.to_string(),
        params: vec![ParamDraft {
            name: "timeout_ms".to_string(),
            data_type: "int".to_string(),
            range: "1~5000".to_string(),
            description: "应答超时".to_string(),
        }],
        returns: vec!["dict{code, value}".to_string()],
        errors: Vec::new(),
        char_start: start,
        char_end: start + 40,
    };
    recipe::insert_entry(conn, "p1", "doc-a", &draft).expect("entry");
}

/// A `param` entry: a signal name or a requirement row, with its own span.
fn param(conn: &Connection, name: &str, doc: &str, start: usize, end: usize) {
    let draft = crate::knowledge::recipe_extract::ContractDraft {
        kind: recipe::ContractKind::Param,
        name: name.to_string(),
        service: String::new(),
        did: String::new(),
        params: Vec::new(),
        returns: Vec::new(),
        errors: Vec::new(),
        char_start: start,
        char_end: end,
    };
    recipe::insert_entry(conn, "p1", doc, &draft).expect("entry");
}

fn signal_case(name: &str) -> Value {
    json!({
        "title": format!("{name}-边界检查"),
        "function_point": name,
        "case_type": "功能",
        "priority": "中",
        "precondition": "台架就绪",
        "steps": [format!("给 {name} 输入边界值，读取返回")],
        "expected": [format!("{name} 有稳定读数")],
    })
}

fn vin_case() -> Value {
    json!({
        "title": "读取 VIN 主流程",
        "function_point": "读取VIN",
        "case_type": "功能",
        "priority": "高",
        "precondition": "台架就绪",
        "steps": ["发送 0x22 请求读取 VIN，ReadDataByIdentifier(0xF190)", "检查返回 17 字节 ASCII"],
        "expected": ["VIN 与整车铭牌一致"],
    })
}

fn unrelated_case() -> Value {
    json!({
        "title": "过压保护-主流程",
        "function_point": "过压保护",
        "case_type": "功能",
        "priority": "高",
        "precondition": "台架就绪",
        "steps": ["把输入置为 4200mV", "观察保护动作"],
        "expected": ["200ms 内上报过压故障"],
    })
}

/// ① The generated file names the entry — the fact the citation index reads.
#[test]
fn a_matched_case_carries_the_contract_call_into_the_script() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);

    let batch = plan(&conn, "p1", &[vin_case()]).expect("plan");
    assert_eq!(batch.entries, 1);
    assert_eq!(batch.citable, 1);
    assert_eq!(batch.matched_scripts(), 1);
    assert!(batch.skipped_reason.is_none());

    let authored = crate::workflow::scripts::author_scripts_with(
        &[vin_case()],
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let content = authored["scripts"][0]["content"]
        .as_str()
        .expect("content")
        .to_string();
    assert!(
        content.contains("client.ReadDataByIdentifier(0xF190, timeout_ms=1)"),
        "the call must be in the file:\n{content}"
    );
    assert!(content.contains("CONTRACT_DIDS = [0xF190]"), "{content}");
    // Still a runnable skeleton: the call is drafted, the test still skips.
    assert!(content.contains("pytest.skip("), "{content}");
    assert_eq!(authored["scripts"][0]["stats"]["contract_refs"], json!(1));
}

/// ② The index itself agrees, and it is the table the wiki reads.
#[test]
fn the_citation_index_counts_the_generated_script() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
    let cases = vec![vin_case(), unrelated_case()];
    let batch = plan(&conn, "p1", &cases).expect("plan");
    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");

    let mut indexed: Vec<(String, String)> = Vec::new();
    for (index, item) in authored["scripts"]
        .as_array()
        .expect("scripts")
        .iter()
        .enumerate()
    {
        indexed.push((
            format!("script_{index}"),
            item["content"].as_str().unwrap_or("").to_string(),
        ));
    }
    let rows = recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
    assert!(rows >= 1, "the index recorded nothing: {rows}");

    let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
    let report = audit(&conn, "p1", &ids).expect("audit");
    assert_eq!(report.scripts, 2);
    assert_eq!(report.cited_scripts, 1);
    assert_eq!(report.uncited, vec!["script_1".to_string()]);
    assert!(report.citation_rows >= 1);
    assert!(report.average() > 0.0);
}

/// ③ No contract: skeletons, and the reason is in the plan rather than
/// implied by an empty column.
#[test]
fn a_project_without_a_contract_says_so_instead_of_failing_silently() {
    let conn = memory_db();
    let cases = vec![vin_case()];
    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(batch.skipped_reason, Some("no_contract"));
    assert!(batch.blocks.is_empty());
    assert_eq!(batch.uncovered.len(), 1);
    assert_eq!(batch.uncovered[0]["reason"], json!("no_contract"));

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let content = authored["scripts"][0]["content"].as_str().unwrap_or("");
    assert!(content.contains("pytest.skip("));
    assert!(!content.contains("CONTRACT_CALLS"));
}

/// The other degradation: entries exist, but nothing in Python can name them.
///
/// A name with a space is the case that stays uncitable — a wrapped table cell
/// produced it, no script can write it as an identifier, and quoting it as one
/// string would claim the document wrote a name it never wrote. It is reported
/// with that reason rather than folded into a silent zero.
#[test]
fn a_name_with_a_space_is_reported_with_the_reason_it_cannot_be_cited() {
    let conn = memory_db();
    callable(&conn, "示例 解锁驱动", "", "", 10);

    let batch = plan(&conn, "p1", &[vin_case()]).expect("plan");
    assert_eq!(batch.entries, 1);
    assert_eq!(batch.citable, 0);
    assert_eq!(batch.skipped_reason, Some("no_citable_entry"));
    assert_eq!(batch.uncitable.len(), 1);
    let reason = batch.uncitable[0]["reason"].as_str().unwrap_or("");
    assert!(reason.contains("空格"), "{reason}");
    let summary = batch.summary();
    assert_eq!(
        summary["uncitable_by_reason"][reason],
        json!(1),
        "{summary}"
    );
    assert!(batch.blocks.is_empty());
}

/// The names a real Chinese requirement document yields — a Chinese identifier,
/// a name with a slash, and a hyphenated CAN pair — are all cited, end to end:
/// plan → file bytes → the index the wiki's column reads.
///
/// This is the shape the earlier unit could not produce: the generator wrote a
/// call for every entry, the lexer only knew `[A-Za-z_]`, and a contract of seven
/// Chinese callables reached **zero** citations.
#[test]
fn chinese_and_hyphenated_contract_names_are_cited_end_to_end() {
    let conn = memory_db();
    let names = [
        "SIG-A",
        "SIG-B",
        "示例公共端",
        "示例解锁驱动",
        "其他通道/备用解锁驱动",
        "对外供电",
        "碰撞硬线信号接收",
    ];
    for (index, name) in names.iter().enumerate() {
        callable(&conn, name, "", "", index * 60);
    }

    let mut cases: Vec<Value> = Vec::new();
    for index in 0..20 {
        let name = names[index % names.len()];
        cases.push(json!({
            "title": format!("{name}-功能验证-{index:02}"),
            "function_point": name,
            "case_type": "功能",
            "priority": "中",
            "precondition": "台架就绪",
            "steps": [format!("调用 {name}，检查返回")],
            "expected": [format!("{name} 返回成功")],
        }));
    }

    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(batch.entries, 7);
    assert_eq!(
        batch.citable, 7,
        "every name has a shape now: {:#?}",
        batch.uncitable
    );
    assert_eq!(batch.matched_scripts(), 20);
    assert_eq!(batch.matched_references(), 20);
    assert!(batch.skipped_reason.is_none());

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let scripts = authored["scripts"].as_array().cloned().unwrap_or_default();
    // The two shapes, visible in the bytes: an identifier is a callee, anything
    // else is one string argument that carries the name verbatim.
    let bodies: Vec<&str> = scripts
        .iter()
        .map(|script| script["content"].as_str().unwrap_or(""))
        .collect();
    assert!(
        bodies
            .iter()
            .any(|body| body.contains("client.示例解锁驱动(")),
        "a Chinese identifier must be drafted as a call"
    );
    assert!(
        bodies
            .iter()
            .any(|body| body.contains("client.call('SIG-A')")),
        "a hyphenated name must be drafted as an argument"
    );

    let indexed: Vec<(String, String)> = scripts
        .iter()
        .enumerate()
        .map(|(index, script)| {
            (
                format!("script_{index}"),
                script["content"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect();
    recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");

    let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
    let report = audit(&conn, "p1", &ids).expect("audit");
    assert_eq!(report.scripts, 20);
    assert_eq!(report.cited_scripts, 20, "{:?}", report.uncited);
    assert_eq!(report.citation_rows, 20);
    assert!(report.ok());

    // And the wiki's own column agrees: every documented entry is cited.
    let panorama = recipe_citations::panorama(&conn, "p1").expect("panorama");
    assert_eq!(panorama.cited, 7, "{:#?}", panorama.entries);
    assert_eq!(panorama.uncited, 0);
    assert_eq!(panorama.citing_scripts, 20);
}

/// Regression: a name in a docstring, a comment or the metadata every skeleton
/// carries is not a citation, however the name is spelled.
#[test]
fn a_chinese_name_in_prose_is_not_a_citation() {
    let conn = memory_db();
    callable(&conn, "示例解锁驱动", "", "", 10);
    let source = concat!(
        "CASE_TITLE = '示例解锁驱动'\n",
        "STEPS = ['示例解锁驱动']\n",
        "\n",
        "def test_unlock():\n",
        "    \"\"\"验证 示例解锁驱动 的动作\"\"\"\n",
        "    # 示例解锁驱动 只在注释里\n",
        "    import pytest\n",
        "    pytest.skip('示例解锁驱动 未实现')\n",
    );
    let indexed = vec![("script_prose".to_string(), source.to_string())];
    let written = recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
    assert_eq!(written, 0, "prose and metadata cite nothing");
    let report = audit(&conn, "p1", &["script_prose".to_string()]).expect("audit");
    assert_eq!(report.cited_scripts, 0);
    assert!(!report.ok());
}

/// An uncovered case is paired with nothing, and says which rule failed.
#[test]
fn a_case_the_contract_does_not_cover_is_reported_with_a_reason() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
    let batch = plan(&conn, "p1", &[unrelated_case()]).expect("plan");
    assert!(batch.blocks.is_empty());
    assert_eq!(batch.uncovered[0]["reason"], json!("no_match"));
    assert_eq!(batch.unused.len(), 1, "an unused entry is a finding too");
}

/// The identifier rule: a case that only quotes the DID still cites the entry.
#[test]
fn quoting_the_documented_identifier_is_enough_to_match() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
    let case = json!({
        "title": "读取零件号",
        "function_point": "读取零件号",
        "case_type": "功能",
        "steps": ["用服务 0x22、数据标识 0xF190 读取零件号"],
        "expected": ["返回 12 字节 ASCII"],
    });
    let batch = plan(&conn, "p1", &[case]).expect("plan");
    let matched = &batch.matched["读取零件号"];
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].basis, MatchBasis::Identifier);
}

/// The acceptance shape: a contract that covers the cases. Twenty cases, each
/// quoting a documented callable, and every generated script cites at least one
/// entry — measured end to end (plan → file bytes → citation index → audit),
/// not by counting what the plan intended.
#[test]
fn every_script_cites_an_entry_when_the_contract_covers_the_cases() {
    let conn = memory_db();
    callable(&conn, "ReadVin", "0x22", "0xF190", 10);
    callable(&conn, "ReadPartNumber", "0x22", "0xF187", 60);
    callable(&conn, "ReadBatteryId", "0x22", "0xF191", 110);

    let mut cases: Vec<Value> = Vec::new();
    for index in 0..20 {
        let (name, did) = match index % 3 {
            0 => ("ReadVin", "0xF190"),
            1 => ("ReadPartNumber", "0xF187"),
            _ => ("ReadBatteryId", "0xF191"),
        };
        cases.push(json!({
            "title": format!("诊断读取-{index}"),
            "function_point": "诊断读取",
            "case_type": "功能",
            "priority": "中",
            "steps": [format!("调用 {name}({did}) 读取数据")],
            "expected": ["返回值与整车记录一致"],
        }));
    }

    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(
        batch.matched_scripts(),
        20,
        "{}",
        batch.skipped_reason.unwrap_or("-")
    );

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let mut indexed: Vec<(String, String)> = Vec::new();
    for (index, item) in authored["scripts"]
        .as_array()
        .expect("scripts")
        .iter()
        .enumerate()
    {
        indexed.push((
            format!("script_{index}"),
            item["content"].as_str().unwrap_or("").to_string(),
        ));
    }
    recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
    let ids: Vec<String> = indexed.iter().map(|(id, _)| id.clone()).collect();
    let report = audit(&conn, "p1", &ids).expect("audit");
    assert_eq!(report.scripts, 20);
    assert_eq!(report.cited_scripts, 20, "{:?}", report.uncited);
    assert!(
        report.average() >= 1.0,
        "average {} rows per script",
        report.average()
    );
    assert!(report.ok());
}

#[test]
fn the_audit_names_an_empty_batch_as_cited_by_nothing() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
    let report = audit(&conn, "p1", &["script_a".to_string()]).expect("audit");
    assert_eq!(report.cited_scripts, 0);
    assert!(!report.ok());
    assert_eq!(report.uncited, vec!["script_a".to_string()]);
    assert_eq!(report.average(), 0.0);
    assert_eq!(report.payload()["citable_entries"], json!(1));
}

/// A signal row is a citable entry: the case naming it is paired with it, the
/// block drafts the name as one string argument, and the index reads it back.
///
/// This is the half that was missing — the 7-callable contract of a real project
/// left every `param` row with an empty column, so a signal the document spells
/// out (`signal_data`) could not be cited by any generated script.
#[test]
fn a_signal_row_is_drafted_as_an_argument_and_indexed() {
    let conn = memory_db();
    param(&conn, "signal_data", "doc-pin", 10, 50);
    let cases = vec![signal_case("signal_data")];

    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(batch.entries, 1);
    assert_eq!(batch.citable, 1, "{:#?}", batch.uncitable);
    assert_eq!(batch.uncitable.len(), 0);
    assert_eq!(batch.uncovered.len(), 0);
    let matched = &batch.matched["signal_data-边界检查"];
    assert_eq!(matched.len(), 1);
    assert_eq!(matched[0].kind, "param");
    assert_eq!(
        matched[0].shape,
        Some(recipe_citations::CiteShape::Literal),
        "a param is referenced by name, not as a method"
    );
    assert_eq!(
        matched[0].call.as_deref(),
        Some("client.read_signal('signal_data')")
    );

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let content = authored["scripts"][0]["content"]
        .as_str()
        .expect("content")
        .to_string();
    assert!(
        content.contains("client.read_signal('signal_data')"),
        "{content}"
    );
    // The skeleton still skips: naming the signal is a draft, not a run.
    assert!(content.contains("pytest.skip("), "{content}");

    let indexed = vec![("script_0".to_string(), content)];
    recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
    let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
    assert_eq!(report.citable, 1);
    assert_eq!(report.cited_scripts, 1);
    assert_eq!(report.citation_rows, 1);
    assert_eq!(report.direct_rows, 1);
    assert_eq!(report.borrowed_rows, 0);
}

/// The same signal documented in three document versions is one drafted line: the
/// index records every entry the name resolves to, so repeating the lambda would
/// only make the block repeat itself.
#[test]
fn a_name_documented_twice_is_drafted_once_and_cites_both_rows() {
    let conn = memory_db();
    param(&conn, "signal_data", "doc-v1", 10, 50);
    param(&conn, "signal_data", "doc-v2", 60, 100);
    let cases = vec![signal_case("signal_data")];

    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(batch.entries, 2);
    assert_eq!(batch.citable, 2);
    let matched = &batch.matched["signal_data-边界检查"];
    assert_eq!(matched.len(), 1, "one name, one line: {matched:#?}");
    assert_eq!(batch.matched_references(), 1);
    // Neither duplicate is reported as unused: the script names it.
    assert_eq!(batch.unused.len(), 0);

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let content = authored["scripts"][0]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    assert_eq!(
        content.matches("read_signal('signal_data')").count(),
        1,
        "{content}"
    );
    let indexed = vec![("script_0".to_string(), content)];
    recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");
    // One line in the script still cites both documented rows.
    let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
    assert_eq!(report.direct_rows, 2);
    assert_eq!(report.cited_scripts, 1);
}

/// A requirement row that Python cannot name is *borrowed* when it is documented
/// right under an addressable entry — reported in its own bucket, never as
/// citable and never as uncitable.
#[test]
fn a_requirement_row_under_a_callable_is_reported_as_borrowed() {
    let conn = memory_db();
    callable(&conn, "ReadDataByIdentifier", "0x22", "0xF190", 10);
    // `callable` writes 10..50 in doc-a; this row follows it at 120..160.
    param(&conn, "充电超时", "doc-a", 120, 160);
    let cases = vec![vin_case()];

    let batch = plan(&conn, "p1", &cases).expect("plan");
    assert_eq!(batch.entries, 2);
    assert_eq!(batch.citable, 1, "only the callable is nameable");
    assert_eq!(batch.uncitable.len(), 0, "{:#?}", batch.uncitable);
    assert_eq!(batch.borrowed.len(), 1);
    assert_eq!(batch.borrowed[0]["name"], json!("充电超时"));
    assert_eq!(batch.borrowed[0]["parent"], json!("ReadDataByIdentifier"));
    assert_eq!(batch.summary()["borrowed_entries"], json!(1));

    let authored = crate::workflow::scripts::author_scripts_with(
        &cases,
        "pytest",
        &BTreeMap::new(),
        &batch.blocks,
        &BTreeMap::new(),
    )
    .expect("scripts");
    let content = authored["scripts"][0]["content"]
        .as_str()
        .unwrap_or("")
        .to_string();
    let indexed = vec![("script_0".to_string(), content.clone())];
    recipe_citations::refresh_scripts(&conn, "p1", &indexed).expect("refresh");

    // The script names the owner and nothing else; the borrowed row is the index's
    // own statement that the param is reachable through it.
    let report = audit(&conn, "p1", &["script_0".to_string()]).expect("audit");
    assert_eq!(report.citable, 1, "the callable; the param is not citable");
    assert_eq!(report.borrowed, 1);
    // The block names the owner on two lines (the `CONTRACT_DIDS` list and the
    // drafted call), so one borrowed row accompanies each direct one — equal
    // counts, in separate columns. Adding them would claim twice the evidence.
    assert_eq!(report.direct_rows, 2, "{content}");
    assert_eq!(report.borrowed_rows, report.direct_rows);
    assert_eq!(
        report.citation_rows,
        report.direct_rows + report.borrowed_rows
    );
    assert_eq!(report.payload()["borrowed_entries"], json!(1));
}
