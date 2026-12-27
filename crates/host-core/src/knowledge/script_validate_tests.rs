//! Unit tests for the script validator (design unit 4, §4).
//!
//! One test per rule, one for the conservative half of the contract, one for the
//! repair text. The fixtures use `params_json` with `required` and no `default`,
//! because that is the shape the validator has to read — the extractor's own
//! drafts carry neither.

use rusqlite::Connection;
use serde_json::{json, Value};

use super::recipe::{self, ContractEntry, ContractFilter};
use super::script_validate::{render_repair, validate_script, ValidationReport, ViolationKind};

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
        .expect("project schema");
    crate::knowledge::store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

#[allow(clippy::too_many_arguments)]
fn insert(
    conn: &Connection,
    kind: &str,
    name: &str,
    service: &str,
    did: &str,
    params: Value,
    returns: Value,
    char_start: i64,
) {
    conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, service, did, params_json, \
         returns_json, errors_json, source_doc_id, char_start, char_end, status, updated_at) \
         VALUES ('p1', ?1, ?2, ?3, ?4, ?5, ?6, '[]', 'doc-a', ?7, ?8, 'active', '')",
        rusqlite::params![
            kind,
            name,
            service,
            did,
            params.to_string(),
            returns.to_string(),
            char_start,
            char_start + 40
        ],
    )
    .expect("contract entry");
}

/// The contract the design's own example quotes: one callable, one DID and one
/// service, with `timeout_ms` required through `params_json`.
fn seed(conn: &Connection) {
    insert(
        conn,
        "callable",
        "ReadDataByIdentifier",
        "0x22",
        "0xF190",
        json!([{
            "name": "timeout_ms",
            "type": "int",
            "range": "1~5000",
            "description": "应答超时",
            "required": true,
        }]),
        json!(["dict{code, value}"]),
        10,
    );
    insert(
        conn,
        "callable",
        "WriteDataByIdentifier",
        "0x2E",
        "",
        json!([
            {"name": "data", "type": "bytes", "description": "必填，写入数据"},
            {"name": "did", "type": "hex", "description": "数据标识符"},
        ]),
        json!(["dict{code}"]),
        120,
    );
    insert(
        conn,
        "did",
        "0xF190",
        "",
        "0xF190",
        json!([]),
        json!([]),
        200,
    );
    insert(
        conn,
        "service",
        "0x22",
        "0x22",
        "",
        json!([]),
        json!([]),
        260,
    );
    insert(
        conn,
        "service",
        "0x2E",
        "0x2E",
        "",
        json!([]),
        json!([]),
        320,
    );
}

fn entries(conn: &Connection) -> Vec<ContractEntry> {
    recipe::list_contract(conn, "p1", &ContractFilter::default()).expect("contract")
}

fn run(conn: &Connection, script: &str) -> ValidationReport {
    validate_script(conn, "p1", script).expect("validation")
}

fn kinds(report: &ValidationReport) -> Vec<&'static str> {
    report
        .violations
        .iter()
        .map(|violation| violation.kind.as_str())
        .collect()
}

#[test]
fn a_script_that_copies_the_contract_has_no_violations() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190, 1000)\n",
        "    assert resp[\"code\"] == 0\n",
        "    assert resp[\"value\"] == \"LSVAA4180E2000001\"\n",
    );
    let report = run(&conn, script);
    assert!(
        report.is_clean(),
        "expected no violation, got {:?}",
        report.violations
    );
    // Call, arity, two field reads, one identifier — the checks really ran.
    assert!(report.checked >= 4, "checked only {}", report.checked);
    assert!(report.kind_counts().is_empty());
}

#[test]
fn a_callable_the_contract_does_not_have_is_reported() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifers(0xF190, 1000)\n",
    );
    let report = run(&conn, script);
    assert_eq!(kinds(&report), vec!["unknown-callable"]);
    assert_eq!(report.violations[0].entry_name, "ReadDataByIdentifers");
    assert_eq!(report.violations[0].kind, ViolationKind::UnknownCallable);
    // No invented entry to quote, so the repair prompt says exactly that.
    let repair = render_repair(&report, &entries(&conn));
    assert!(
        repair.contains("契约里没有 ReadDataByIdentifers"),
        "{repair}"
    );
}

#[test]
fn too_many_arguments_is_an_arity_mismatch() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190, 1000, True)\n",
    );
    let report = run(&conn, script);
    assert_eq!(kinds(&report), vec!["arity-mismatch"]);
    assert!(
        report.violations[0].detail.contains("2 个位置参数"),
        "detail: {}",
        report.violations[0].detail
    );
    assert!(report.violations[0].span_hint.starts_with("L2:"));
}

#[test]
fn a_required_parameter_that_is_missing_is_reported() {
    let conn = memory_db();
    seed(&conn);
    // The DID is the target, `timeout_ms` is the documented parameter — the
    // design's own example of a wrong call.
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190)\n",
    );
    let report = run(&conn, script);
    assert_eq!(kinds(&report), vec!["missing-required-param"]);
    assert_eq!(report.violations[0].detail, "缺 timeout_ms");
    assert_eq!(report.violations[0].entry_name, "ReadDataByIdentifier");
}

#[test]
fn an_assertion_on_a_field_the_contract_does_not_return_is_reported() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190, 1000)\n",
        "    assert resp[\"vin_number\"] == \"LSVAA4180E2000001\"\n",
        "    assert resp[\"value\"] == \"LSVAA4180E2000001\"\n",
    );
    let report = run(&conn, script);
    assert_eq!(kinds(&report), vec!["unknown-field"]);
    assert_eq!(report.violations[0].entry_name, "ReadDataByIdentifier");
    assert!(
        report.violations[0].detail.contains("vin_number"),
        "detail: {}",
        report.violations[0].detail
    );
    assert!(report.violations[0].span_hint.starts_with("L3:"));
}

#[test]
fn a_did_that_the_contract_does_not_know_is_reported() {
    let conn = memory_db();
    seed(&conn);
    // `0xF19A` is one digit away from the documented `0xF190`.
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.read_did(0xF19A)\n",
    );
    let report = run(&conn, script);
    assert_eq!(kinds(&report), vec!["identifier-mismatch"]);
    assert!(report.violations[0].detail.contains("0xF19A"));
    assert!(
        report.violations[0].detail.contains("0xF190"),
        "the detail must show what is documented: {}",
        report.violations[0].detail
    );
}

#[test]
fn code_the_validator_cannot_parse_produces_no_violation() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def RetryWrapper(fn, times=3):\n",
        "    for _ in range(times):\n",
        "        fn()\n",
        "\n",
        "class Bench:\n",
        "    pass\n",
        "\n",
        "def test_bytes():\n",
        "    payload = bytes([0x7F, 0x0A])\n",
        "    text = \"ReadDataByIdentifier(0xDEAD)\"\n",
        "    # ReadDataByIdentifier(0xF19A) — a comment, not a call\n",
        "    handle = RetryWrapper(len)\n",
        "    client.ReadDataByIdentifier(*payload)\n",
        "    client.read_did(did_name)\n",
        "    assert payload[0] == 0x7F\n",
        "    assert handle is not None\n",
    );
    let report = run(&conn, script);
    assert!(
        report.is_clean(),
        "conservativeness broken, got {:?}",
        report.violations
    );
    // Only the one real contract call was looked at: unpacking, the model's own
    // helper, the hex bytes and the string all stayed out of the way.
    assert_eq!(report.checked, 1);
}

#[test]
fn render_repair_quotes_the_entry_and_the_offending_line() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190)\n",
    );
    let report = run(&conn, script);
    let repair = render_repair(&report, &entries(&conn));

    assert!(
        repair.contains("条目 [callable] ReadDataByIdentifier（doc-a:10-50）："),
        "{repair}"
    );
    assert!(
        repair.contains("params: param timeout_ms (int; 1~5000; required) — 应答超时"),
        "{repair}"
    );
    assert!(repair.contains("returns: dict{code, value}"), "{repair}");
    assert!(
        repair.contains("你的脚本：L2: resp = client.ReadDataByIdentifier(0xF190)"),
        "{repair}"
    );
    assert!(repair.contains("← 缺 timeout_ms"), "{repair}");

    // A clean report has nothing to repair.
    assert!(render_repair(&ValidationReport::default(), &entries(&conn)).is_empty());
}

#[test]
fn a_project_without_a_contract_checks_nothing() {
    let conn = memory_db();
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifiers(0xF19A, 1)\n",
        "    assert resp[\"nope\"] == 1\n",
    );
    let report = run(&conn, script);
    assert!(report.is_clean());
    // Without entries there is no basis for any check, and the count says so.
    assert_eq!(report.checked, 0);
}

#[test]
fn a_called_entry_without_an_assertion_is_advised_not_rejected() {
    let conn = memory_db();
    seed(&conn);
    // The generated draft shape: the documented call, no assertion yet.
    let script = concat!(
        "def test_read_vin():\n",
        "    resp = client.ReadDataByIdentifier(0xF190, 1000)\n",
    );
    let report = run(&conn, script);
    // "Calls the contract but asserts nothing" must pass: it is the normal state
    // of a skeleton that has been wired up, and a blocking finding here would make
    // the author step red on every project.
    assert!(report.is_clean(), "{:?}", report.violations);
    assert!(kinds(&report).is_empty());
    assert_eq!(report.calls, 1);
    // Two documented entries carry `0xF190` in this fixture (the callable and the
    // DID row), and the citation index records one row per entry per line — so the
    // count is 2 here and would be 2 in `kb_entry_citations` as well. The number is
    // aligned with the table on purpose; a "1" would mean this counting invented a
    // unit of its own.
    assert_eq!(report.citations, 2);
    let advisories: Vec<&str> = report
        .advisories
        .iter()
        .map(|advisory| advisory.kind.as_str())
        .collect();
    assert_eq!(advisories, vec!["missing-assertion"]);
    let hints = report.coverage_hints().join("\n");
    assert!(
        hints.contains("ReadDataByIdentifier") && hints.contains("没有断言"),
        "{hints}"
    );
}

#[test]
fn a_pure_skip_skeleton_beside_a_contract_is_flagged_as_citing_nothing() {
    let conn = memory_db();
    seed(&conn);
    let script = concat!(
        "import os\n",
        "\n",
        "def test_case_1():\n",
        "    \"\"\"骨架\"\"\"\n",
        "    if \"PYTEST_CURRENT_TEST\" in os.environ:\n",
        "        import pytest\n",
        "\n",
        "        pytest.skip(\"自动生成的骨架\")\n",
    );
    let report = run(&conn, script);
    assert!(report.is_clean(), "{:?}", report.violations);
    assert_eq!(report.citations, 0);
    assert_eq!(
        report.advisories[0].kind,
        ViolationKind::SkeletonWithoutCitation
    );
    let hints = report.coverage_hints().join("\n");
    assert!(hints.contains("没有引用任何契约条目"), "{hints}");
    // The count of entries that *could* have been cited is in the hint, so "0 of
    // what" is answerable. `seed` documents five entries, all of them citable.
    assert!(hints.contains("5 条可引用条目"), "{hints}");
    assert_eq!(
        report.payload()["advisory_kinds"]["skeleton-no-citation"],
        json!(1)
    );
}

#[test]
fn a_skeleton_is_not_blamed_when_the_project_documents_no_contract() {
    let conn = memory_db();
    // No entries at all: there was nothing to cite, so the skeleton is correct.
    let report = run(
        &conn,
        "def test_x():\n    import pytest\n    pytest.skip(\"骨架\")\n",
    );
    assert!(report.is_clean());
    assert!(report.advisories.is_empty(), "{:?}", report.advisories);
    assert_eq!(report.citable, 0);
}

#[test]
fn a_batch_report_names_each_script_and_counts_what_it_checked() {
    let conn = memory_db();
    seed(&conn);
    let mut batch = ValidationReport::default();
    batch.absorb(
        "test_a.py",
        run(
            &conn,
            "def test_a():\n    resp = client.ReadDataByIdentifiers(0xF190)\n",
        ),
    );
    batch.absorb(
        "test_b.py",
        run(
            &conn,
            "def test_b():\n    resp = client.ReadDataByIdentifier(0xF190)\n",
        ),
    );

    // This is the shape the author step stores under `validation`.
    let payload = batch.payload();
    assert_eq!(payload["violated"], json!(true));
    assert_eq!(payload["total"], json!(2));
    assert_eq!(payload["kinds"]["unknown-callable"], json!(1));
    assert_eq!(payload["kinds"]["missing-required-param"], json!(1));
    let hints: Vec<&str> = payload["violations"]
        .as_array()
        .expect("violations array")
        .iter()
        .map(|violation| violation["span_hint"].as_str().unwrap_or(""))
        .collect();
    assert!(hints[0].starts_with("test_a.py L2:"), "{hints:?}");
    assert!(hints[1].starts_with("test_b.py L2:"), "{hints:?}");
    assert!(batch.checked >= 3, "checked {}", batch.checked);
}

#[test]
fn required_comes_from_the_flag_a_default_removes_and_the_description_can_add_it() {
    let conn = memory_db();
    insert(
        &conn,
        "callable",
        "SweepVoltage",
        "",
        "",
        json!([{"name": "voltage", "type": "int", "description": "电压", "required": true}]),
        json!(["dict{code}"]),
        10,
    );
    insert(
        &conn,
        "callable",
        "SweepCurrent",
        "",
        "",
        json!([{"name": "current", "type": "int", "description": "电流", "default": 1000}]),
        json!(["dict{code}"]),
        120,
    );
    insert(
        &conn,
        "callable",
        "SweepPower",
        "",
        "",
        json!([{"name": "power", "type": "int", "description": "必填：功率"}]),
        json!(["dict{code}"]),
        200,
    );

    let missing = run(
        &conn,
        "def test_x():\n    dut.SweepVoltage()\n    dut.SweepPower()\n",
    );
    assert_eq!(
        kinds(&missing),
        vec!["missing-required-param", "missing-required-param"]
    );

    // The documented default may be relied on; a value supplied satisfies the flag.
    let supplied = run(
        &conn,
        concat!(
            "def test_x():\n",
            "    dut.SweepVoltage(3000)\n",
            "    dut.SweepCurrent()\n",
            "    dut.SweepPower(500)\n",
        ),
    );
    assert!(supplied.is_clean(), "{:?}", supplied.violations);
}

/// The validator's citation count read the same two name shapes as the index, so a
/// Chinese call and a hyphenated argument both count — and neither becomes a
/// violation, because neither is shaped like an API name the contract could refute.
#[test]
fn a_chinese_call_and_a_hyphenated_argument_are_citations_here_too() {
    let conn = memory_db();
    insert(
        &conn,
        "callable",
        "示例解锁驱动",
        "",
        "",
        json!([]),
        json!(["dict{code}"]),
        10,
    );
    insert(
        &conn,
        "callable",
        "SIG-A",
        "",
        "",
        json!([]),
        json!(["dict{code}"]),
        120,
    );
    let script = concat!(
        "def test_unlock():\n",
        "    dut.示例解锁驱动()\n",
        "    dut.can_send(\"SIG-A\", 1)\n",
    );
    let report = run(&conn, script);
    assert!(report.is_clean(), "{:?}", report.violations);
    assert_eq!(report.citations, 2, "one reference per (entry, line)");
    // Nothing was held against the contract: `示例解锁驱动` is not an ASCII API
    // shape and `can_send` is a device helper, so the arity rule stays out of both.
    assert_eq!(report.checked, 0);
    assert_eq!(report.calls, 0);
}

/// And the prose half stays out for the validator as well: a Chinese name only in a
/// docstring or a comment cites nothing, which is what makes the "pure skeleton"
/// advisory fire on a batch of generated scripts.
#[test]
fn a_chinese_name_only_in_prose_cites_nothing_for_the_validator() {
    let conn = memory_db();
    insert(
        &conn,
        "callable",
        "示例解锁驱动",
        "",
        "",
        json!([]),
        json!(["dict{code}"]),
        10,
    );
    let script = concat!(
        "def test_unlock():\n",
        "    \"\"\"示例解锁驱动 尚未接上\"\"\"\n",
        "    # 示例解锁驱动 只在注释里\n",
        "    import pytest\n",
        "    pytest.skip(\"骨架\")\n",
    );
    let report = run(&conn, script);
    assert_eq!(report.citations, 0);
    assert_eq!(
        report.citable, 1,
        "the entry is citable, the script just omits it"
    );
    let advisories: Vec<&str> = report
        .advisories
        .iter()
        .map(|advisory| advisory.kind.as_str())
        .collect();
    assert_eq!(advisories, vec!["skeleton-no-citation"]);
}
