//! The entry → script index, tested on an in-memory project.
//!
//! Every test here answers one question a person would ask of the wiki's citation
//! column, because the failure this unit removes is a column that is always empty:
//! can it find what a script cites, does a second save double it, does a delete
//! leave the claim behind, and does an entry nobody cites say so.
//!
//! Counts quoted in this file were measured on a private customer requirement
//! corpus that is not part of this repository. They are order-of-magnitude
//! evidence, not a reproducible benchmark.

use rusqlite::Connection;

use super::recipe::{self, ContractEntry, ContractFilter};
use super::recipe_citations::{
    cite_shape, delete_script_citations, entry_cite_shape, is_citable, is_literal_name,
    is_signal_identifier, mentions, panorama, prune_orphan_citations, refresh_project,
    refresh_script, scripts_for_entry, uncitable_reason, CiteBasis, CiteShape, MentionBasis,
};
use super::recipe_routes::{citations_payload, rebuild_payload};
use super::store;

const INTERFACE_TABLE: &str = "\
## 诊断服务

| 接口名 | 数据标识符 | 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- | --- | --- |
| ReadDataByIdentifier | 0xF190 | vin | str | 17 字节 ASCII | 读取 VIN |
| ReadDataByIdentifier | 0xF187 | part_number | str | 12 字节 ASCII | 读取零件号 |

## 超时参数

| 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- |
| timeout_ms | int | 1~5000 | 应答超时 |
";

/// A script that reads a DID through the documented callable.
const CITING_SCRIPT: &str = "\
import pytest


def test_read_vin(client):
    resp = client.ReadDataByIdentifier(0xF190)
    assert resp['vin'] == 'LSVAA1234567890'
";

/// The same shape, with the contract only mentioned in prose.
const SILENT_SCRIPT: &str = "\
import pytest


def test_timeout(client):
    \"\"\"ReadDataByIdentifier(0xF190) is not called here.\"\"\"
    # client.ReadDataByIdentifier(0xF190) is commented out on purpose.
    assert client.wait(200) == 0
";

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
        .expect("project schema");
    store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

/// A project with one imported interface document and its contract entries.
fn project_with_contract() -> Connection {
    let conn = memory_db();
    store::save_document(
        &conn,
        store::NewDocument {
            project_id: "p1",
            filename: "接口.docx",
            stored_path: "",
            file_format: "docx",
            size: 0,
            module: "",
            tags: &[],
            truncated: false,
            chunks: &[("接口".to_string(), INTERFACE_TABLE.to_string())],
            doc_id: "doc-a",
            sha256: "doc-a",
        },
    )
    .expect("save document");
    rebuild_payload(&conn, "p1").expect("rebuild");
    conn
}

fn entry_id(conn: &Connection, name: &str) -> i64 {
    recipe::list_contract(conn, "p1", &ContractFilter::default())
        .expect("contract")
        .into_iter()
        .find(|entry| entry.name == name)
        .unwrap_or_else(|| panic!("no entry named {name}"))
        .id
}

/// A `scripts` row as the author step writes it: text in `content`, nothing on
/// disk (the per-project schema allows `filepath` to be empty).
fn insert_script(conn: &Connection, script_id: &str, name: &str, content: &str) {
    conn.execute(
        "INSERT INTO scripts (id, case_id, name, language, status, filepath, content) \
         VALUES (?1, ?2, ?3, 'python', '就绪', '', ?4)",
        rusqlite::params![script_id, format!("case_{script_id}"), name, content],
    )
    .expect("insert script");
}

fn citation_rows(conn: &Connection) -> i64 {
    conn.query_row("SELECT COUNT(*) FROM kb_entry_citations", [], |row| {
        row.get::<_, i64>(0)
    })
    .expect("count citations")
}

/// One `callable` entry with an arbitrary name — the shape a Chinese requirement
/// document produces, which the markdown fixture above cannot express.
fn callable_entry(conn: &Connection, name: &str, start: i64) {
    conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, service, did, params_json, \
         returns_json, errors_json, source_doc_id, char_start, char_end, status, updated_at) \
         VALUES ('p1', 'callable', ?1, '', '', '[]', '[]', '[]', 'doc-b', ?2, ?3, 'active', '')",
        rusqlite::params![name, start, start + 40],
    )
    .expect("contract entry");
}

/* ------------------------------------------------------- the param shapes */

/// A `param` entry with its own span, in the document the caller names.
///
/// `params_json` stays `[]`: a `param` row is a documented parameter *of the
/// document*, not a callable with its own argument list — the shape the extractor
/// writes for a requirement table's row.
fn param_entry(conn: &Connection, name: &str, doc: &str, start: i64, end: i64) {
    conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, service, did, params_json, \
         returns_json, errors_json, source_doc_id, char_start, char_end, status, updated_at) \
         VALUES ('p1', 'param', ?1, '', '', '[]', '[]', '[]', ?2, ?3, ?4, 'active', '')",
        rusqlite::params![name, doc, start, end],
    )
    .expect("param entry");
}

fn entry_of(conn: &Connection, name: &str) -> ContractEntry {
    recipe::list_contract(conn, "p1", &ContractFilter::default())
        .expect("contract")
        .into_iter()
        .find(|entry| entry.name == name)
        .unwrap_or_else(|| panic!("no entry named {name}"))
}

/// ① A `param` whose name is a signal is citable, and the name handed to the device
/// as one string argument is a citation.
///
/// This is the column that was permanently empty: `is_citable` refused every
/// non-callable, so 70 of a real document's 77 entries could never be reached and the
/// wiki's right-hand column had nothing to show for them.
#[test]
fn a_param_name_handed_to_the_device_is_a_citation() {
    let conn = memory_db();
    param_entry(&conn, "signal_data", "doc-b", 100, 140);
    let entry = entry_of(&conn, "signal_data");
    // The shape decision is the entry's, not the name's: a param is referenced as a
    // string argument, because the document names a signal rather than a method.
    assert_eq!(entry_cite_shape(&entry), Some(CiteShape::Literal));
    assert!(is_citable(&entry));

    let source =
        "def test_afe():\n    value = client.read_signal(\"signal_data\")\n    assert value\n";
    insert_script(&conn, "script_afe", "test_afe.py", source);
    let written = refresh_script(&conn, "p1", "script_afe", source).expect("refresh");
    assert_eq!(written, 1, "the signal name is one citation: {source}");

    let citing = scripts_for_entry(&conn, "p1", entry.id).expect("scripts");
    assert_eq!(citing.len(), 1);
    assert_eq!(citing[0].line, 2);
    assert_eq!(citing[0].basis, CiteBasis::Direct);
}

/// ② The same param named as a *callee* is still a citation — the index reads what
/// the script wrote, whether or not the generator would have drafted that shape.
#[test]
fn a_param_name_spelled_as_a_device_call_is_a_citation_too() {
    let conn = memory_db();
    param_entry(&conn, "Cell1Vol", "doc-b", 100, 140);
    let entry = entry_of(&conn, "Cell1Vol");

    let source = "def test_cell():    \n    return client.Cell1Vol(0)\n";
    insert_script(&conn, "script_cell", "test_cell.py", source);
    let written = refresh_script(&conn, "p1", "script_cell", source).expect("refresh");
    assert_eq!(written, 1, "{:?}", mentions(source));
    let citing = scripts_for_entry(&conn, "p1", entry.id).expect("scripts");
    assert_eq!(citing[0].basis, CiteBasis::Direct);
}

/// ③ A param documented under an addressable entry is *borrowed*: citing the owner
/// reaches it, and the count never mixes with a direct citation.
#[test]
fn a_param_documented_under_a_callable_is_borrowed_not_direct() {
    let conn = memory_db();
    // `callable_entry` writes doc-b at `start..start + 40`; the param follows it
    // closely enough to be the same table's row.
    callable_entry(&conn, "ReadDataByIdentifier", 10);
    param_entry(&conn, "充电超时", "doc-b", 120, 160);
    let owner = entry_id(&conn, "ReadDataByIdentifier");
    let borrowed = entry_of(&conn, "充电超时");
    // The param is not nameable on its own: a requirement row, not an address.
    assert!(!is_citable(&borrowed));

    let source = "def test_read_vin():\n    return client.ReadDataByIdentifier(0xF190)\n";
    insert_script(&conn, "script_1", "test_read_vin.py", source);
    refresh_script(&conn, "p1", "script_1", source).expect("refresh");

    let owner_rows = scripts_for_entry(&conn, "p1", owner).expect("owner");
    assert_eq!(owner_rows.len(), 1);
    assert_eq!(owner_rows[0].basis, CiteBasis::Direct);
    let borrowed_rows = scripts_for_entry(&conn, "p1", borrowed.id).expect("param");
    assert_eq!(borrowed_rows.len(), 1, "reached through its owner");
    assert_eq!(borrowed_rows[0].basis, CiteBasis::Borrowed);
    assert_eq!(borrowed_rows[0].line, owner_rows[0].line);

    // The three numbers a report needs, and the reason they are three: one direct
    // row is one entry the script names, one borrowed row is an entry it does not.
    let report = panorama(&conn, "p1").expect("panorama");
    assert_eq!(report.cited, 2);
    assert_eq!(report.direct_cited, 1);
    assert_eq!(report.borrowed_only, 1);
    assert_eq!(report.uncited, 0);
    assert_eq!(report.direct_rows, 1);
    assert_eq!(report.borrowed_rows, 1);
    assert_eq!(report.citation_rows, 2);
    // The mean over cited entries reads the direct column only; a borrowed row is not
    // evidence that the entry was used.
    assert_eq!(report.average_scripts_per_cited_entry, Some(1.0));
}

/// ④ Regression: the new shapes must not make prose a citation. A param name in a
/// docstring, a comment, an assignment or a `pytest.skip` sentence is still nothing.
#[test]
fn a_param_name_in_prose_is_not_a_citation() {
    let conn = memory_db();
    param_entry(&conn, "signal_data", "doc-b", 100, 140);
    let entry = entry_of(&conn, "signal_data");
    let source = concat!(
        "CASE_TITLE = 'signal_data'\n",
        "STEPS = ['signal_data']\n",
        "\n",
        "def test_afe():\n",
        "    \"\"\"对应 signal_data，尚未实现\"\"\"\n",
        "    # client.read_signal(\"signal_data\") 只在注释里\n",
        "    import pytest\n",
        "    pytest.skip('signal_data 未实现')\n",
    );
    insert_script(&conn, "script_prose", "test_prose.py", source);
    let written = refresh_script(&conn, "p1", "script_prose", source).expect("refresh");
    assert_eq!(
        written,
        0,
        "prose is not a reference: {:?}",
        mentions(source)
    );
    assert!(scripts_for_entry(&conn, "p1", entry.id)
        .expect("scripts")
        .is_empty());
}

/// ⑤ A Chinese `param` row stays uncitable and says why; the trap this documents is
/// that `cite_shape` alone would have said `Call` and drafted `client.充电电流()`.
#[test]
fn a_requirement_row_typed_as_param_is_uncitable_and_says_why() {
    let conn = memory_db();
    param_entry(&conn, "充电电流", "doc-c", 10, 40);
    param_entry(&conn, "示例 解锁驱动", "doc-c", 60, 100);
    let prose = entry_of(&conn, "充电电流");
    let spaced = entry_of(&conn, "示例 解锁驱动");

    // The name *is* a legal Python identifier, so the old name-only rule accepted it.
    assert_eq!(cite_shape("充电电流"), Some(CiteShape::Call));
    // The entry-level rule is what refuses it, and the refusal is attributable.
    assert_eq!(entry_cite_shape(&prose), None);
    assert!(!is_citable(&prose));
    assert!(
        uncitable_reason(&prose).contains("需求描述行"),
        "{}",
        uncitable_reason(&prose)
    );
    // The two disqualifiers keep their own wording, so a wrapped table cell is not
    // reported as a requirement clause.
    assert!(!is_citable(&spaced));
    assert!(
        uncitable_reason(&spaced).contains("空格"),
        "{}",
        uncitable_reason(&spaced)
    );
    assert!(!is_signal_identifier("充电电流"));
    assert!(is_signal_identifier("signal_data"));
}

/// ⑥ The measured corpus, in shape: seven callables, twenty-four signal params and
/// forty-six requirement rows — 77 entries, of which **31** are citable.
///
/// The names and the counts are the ones a real 需求 folder produced; the number is
/// asserted exactly, because "7 of 77" and "31 of 77" are different claims about the
/// same book and only one of them can be true.
#[test]
fn the_corpus_shaped_contract_is_citable_where_its_signals_are() {
    const CALLABLES: [&str; 7] = [
        "SIG-A",
        "SIG-B",
        "示例公共端",
        "示例解锁驱动",
        "其他通道/备用解锁驱动",
        "对外供电",
        "碰撞硬线信号接收",
    ];
    const SIGNALS: [&str; 12] = [
        "IA_HSD_IS",
        "signal_clock",
        "signal_data",
        "signal_int1",
        "signal_buck_en",
        "signal_buck_fb",
        "signal_boost_shutdown",
        "signal_hsd_den",
        "signal_hsd",
        "signal_vboost",
        "signal_vbuck",
        "signal_pwm_ctrl",
    ];
    const PROSE: [&str; 46] = [
        "CAN通信",
        "电容健康度监测",
        "DTC主动上传",
        "SOC计算",
        "SOH精度",
        "储存温度",
        "充放电MOS控制",
        "充电时间",
        "充电电流",
        "充电管理策略",
        "功能安全",
        "单体电压采集",
        "唤醒/休眠事件监控",
        "唤醒触发",
        "均衡方式",
        "工作温度",
        "工作电流",
        "总压采集",
        "总线通讯与诊断",
        "控制&驱动要求",
        "故障码上报",
        "故障诊断",
        "整车使用寿命",
        "智驾模块冗余供电",
        "湿度",
        "电压范围",
        "电容器寿命",
        "电容均衡",
        "电容检测",
        "电容温度采样",
        "电检",
        "电流采样",
        "电源管理",
        "电路保护",
        "碰撞后解锁驱动",
        "碰撞检测",
        "终端电阻",
        "网络管理",
        "电容模组车规级认证",
        "远程升级（OTA）",
        "通信方式",
        "防水等级",
        "限流功能",
        "静态电流",
        "额定电压",
        "额定能量",
    ];

    let conn = memory_db();
    // The seven callables live in their own document, exactly as they do in the real
    // folder; the prose rows live in another. That is also why nothing is borrowed
    // here: no document mixes an owner with a param row, so `param_parent` answers
    // `None` for every one of the 46.
    for (index, name) in CALLABLES.iter().enumerate() {
        conn.execute(
            "INSERT INTO kb_contract_entries (project_id, kind, name, service, did, params_json, \
             returns_json, errors_json, source_doc_id, char_start, char_end, status, updated_at) \
             VALUES ('p1', 'callable', ?1, '', '', '[]', '[]', '[]', 'doc-call', ?2, ?3, 'active', '')",
            rusqlite::params![name, 10 + index as i64 * 60, 10 + index as i64 * 60 + 40],
        )
        .expect("callable");
    }
    // Twelve signal names, documented in two of the three requirement versions —
    // 24 rows for 12 signals, which is why the citable count is 31 and not 19.
    for (doc_index, doc) in ["doc-v1", "doc-v2"].iter().enumerate() {
        for (index, name) in SIGNALS.iter().enumerate() {
            let start = 1000 + doc_index as i64 * 5000 + index as i64 * 60;
            param_entry(&conn, name, doc, start, start + 40);
        }
    }
    for (index, name) in PROSE.iter().enumerate() {
        let start = 100 + index as i64 * 60;
        param_entry(&conn, name, "doc-requirements", start, start + 40);
    }

    let entries = recipe::list_contract(&conn, "p1", &ContractFilter::default()).expect("contract");
    assert_eq!(
        entries.len(),
        77,
        "7 callables + 24 signals + 46 requirement rows"
    );
    let citable: Vec<&ContractEntry> = entries.iter().filter(|entry| is_citable(entry)).collect();
    assert_eq!(
        citable.len(),
        31,
        "7 callables + 24 signal rows: {:#?}",
        entries
            .iter()
            .filter(|entry| !is_citable(entry))
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>()
    );
    let uncitable = entries.len() - citable.len();
    assert_eq!(uncitable, 46);
    assert_eq!(
        super::recipe_citations::param_parent(&entries, &entry_of(&conn, "储存温度")),
        None,
        "a prose row in a document with no owner is not borrowed either"
    );
}

/// ⑦ A project database written before `basis` existed gains the column instead of
/// failing every write — and its old rows read back as `direct`, which is what they
/// were: the borrow rule did not exist when they were written.
#[test]
fn an_older_citation_table_gains_the_basis_column() {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::knowledge::test_schema::PROJECT_KNOWLEDGE_SCHEMA)
        .expect("project schema");
    // The table as the previous build created it: no `basis`.
    conn.execute_batch(
        "CREATE TABLE kb_entry_citations (\
         id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, entry_id INTEGER NOT NULL, \
         script_id TEXT NOT NULL, line_no INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT '')",
    )
    .expect("old citations table");
    conn.execute(
        "INSERT INTO kb_entry_citations (project_id, entry_id, script_id, line_no, created_at) \
         VALUES ('p1', 1, 'script_old', 3, '')",
        [],
    )
    .expect("old row");

    recipe::ensure(&conn).expect("ensure widens the table");
    // Idempotent: a second call is a read, not another ALTER.
    recipe::ensure(&conn).expect("ensure again");

    let basis: String = conn
        .query_row(
            "SELECT basis FROM kb_entry_citations WHERE script_id = 'script_old'",
            [],
            |row| row.get(0),
        )
        .expect("the old row survived");
    assert_eq!(basis, "direct");

    // And the widened table accepts what the index writes now.
    callable_entry(&conn, "ReadDataByIdentifier", 10);
    param_entry(&conn, "充电超时", "doc-b", 120, 160);
    let source = "def test_read_vin():\n    return client.ReadDataByIdentifier(0xF190)\n";
    insert_script(&conn, "script_1", "test_read_vin.py", source);
    refresh_script(&conn, "p1", "script_1", source).expect("refresh");
    let borrowed = entry_of(&conn, "充电超时");
    assert_eq!(
        scripts_for_entry(&conn, "p1", borrowed.id)
            .expect("scripts")
            .first()
            .map(|row| row.basis),
        Some(CiteBasis::Borrowed)
    );
}

/* ------------------------------------------------------------- the index works */

#[test]
fn saving_a_script_records_the_entries_it_cites() {
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    let written = refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("refresh");
    assert!(written >= 1, "the call was indexed: {written}");

    let scripts = scripts_for_entry(&conn, "p1", read_did).expect("scripts");
    assert_eq!(scripts.len(), 1, "one line cites it: {scripts:?}");
    assert_eq!(scripts[0].script_id, "script_1");
    assert_eq!(scripts[0].title, "test_read_vin.py");
    assert_eq!(scripts[0].line, 5, "the call is on line 5 of the fixture");
    // Nothing has passed, so nothing claims verification.
    assert_eq!(scripts[0].verified_at, "");

    // The route answer carries the same fields, under the names the page reads.
    let answer = citations_payload(&conn, "p1", Some(read_did)).expect("payload");
    assert_eq!(
        answer["entry"]["name"],
        serde_json::json!("ReadDataByIdentifier")
    );
    assert_eq!(answer["total"], serde_json::json!(1));
    let row = &answer["scripts"][0];
    for key in ["id", "title", "line", "verified_at"] {
        assert!(!row[key].is_null(), "citation row lacks {key}: {row}");
    }
    assert_eq!(row["id"], serde_json::json!("script_1"));
    assert_eq!(row["line"], serde_json::json!(5));

    // A passing run is the only thing that fills `verified_at`, and it comes from
    // `executions.finished_at`, not from the save time.
    conn.execute(
        "INSERT INTO executions (id, name, status, finished_at) \
         VALUES (1, 'run', '完成', '2026-12-02T10:00:00')",
        [],
    )
    .expect("execution");
    conn.execute(
        "INSERT INTO execution_cases (execution_id, case_id, result) \
         VALUES (1, 'case_script_1', '通过')",
        [],
    )
    .expect("execution case");
    let verified = scripts_for_entry(&conn, "p1", read_did).expect("scripts");
    assert_eq!(verified[0].verified_at, "2026-12-02T10:00:00");
}

#[test]
fn re_saving_the_same_script_does_not_duplicate_its_citations() {
    let conn = project_with_contract();
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    let first = refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("first refresh");
    let rows_after_first = citation_rows(&conn);

    // The same save again, then the project-wide rebuild, which re-indexes the same
    // text through a different entry point.
    let second = refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("second refresh");
    assert_eq!(second, first, "a repeated save writes the same rows");
    assert_eq!(citation_rows(&conn), rows_after_first, "and not one more");

    let report = refresh_project(&conn, "p1").expect("project refresh");
    assert_eq!(report.scripts, 1);
    assert_eq!(
        citation_rows(&conn),
        rows_after_first,
        "a rebuild is idempotent"
    );
}

#[test]
fn editing_the_call_away_removes_the_citation_it_no_longer_makes() {
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("refresh");
    assert!(!scripts_for_entry(&conn, "p1", read_did)
        .expect("scripts")
        .is_empty());

    // Delete-then-insert, so a script edited down to nothing loses its rows: a
    // citation that survives an edit is worse than none, because it looks current.
    let written = refresh_script(&conn, "p1", "script_1", SILENT_SCRIPT).expect("re-refresh");
    assert_eq!(written, 0, "a docstring and a comment cite nothing");
    assert!(
        scripts_for_entry(&conn, "p1", read_did)
            .expect("scripts")
            .is_empty(),
        "the stale row is gone"
    );
}

#[test]
fn a_name_in_a_docstring_or_a_comment_is_not_a_citation() {
    // The lexer is the validator's, so this is the same rule that keeps a name in
    // prose from becoming a violation — and the reason a second scanner would have
    // drifted from it.
    let silent = mentions(SILENT_SCRIPT);
    assert!(
        silent
            .iter()
            .all(|mention| mention.text != "ReadDataByIdentifier"),
        "{silent:?}"
    );
    // A real call is found, on the line it sits on, and `def` is not a call. The
    // same line also carries the identifier, which the second rule picks up — the
    // two bases are exactly why one line can cite two entries.
    let found = mentions(CITING_SCRIPT);
    assert_eq!(found.len(), 2, "{found:?}");
    let call = found
        .iter()
        .find(|mention| mention.basis == MentionBasis::Call)
        .expect("the call");
    assert_eq!(call.text, "ReadDataByIdentifier");
    assert_eq!(call.line, 5);
    assert_eq!(call.basis.as_str(), "call");
    let identifier = found
        .iter()
        .find(|mention| mention.basis == MentionBasis::Identifier)
        .expect("the identifier");
    assert_eq!(identifier.text, "0xF190");
    assert_eq!(identifier.line, 5);
}

/* ------------------------------------------------ names that are not ASCII */

/// ① A Chinese name is a Python identifier, so a call to it is a citation.
///
/// The lexer used to read `[A-Za-z_][A-Za-z0-9_]*`, so `示例解锁驱动()` produced no
/// call site and a Chinese contract could cite nothing at all.
#[test]
fn a_chinese_identifier_call_is_a_citation() {
    let conn = memory_db();
    callable_entry(&conn, "示例解锁驱动", 10);
    let driver = entry_id(&conn, "示例解锁驱动");
    let source = "def test_unlock():\n    dut.示例解锁驱动()\n";

    let found = mentions(source);
    let named: Vec<&str> = found.iter().map(|mention| mention.text.as_str()).collect();
    assert!(named.contains(&"示例解锁驱动"), "{named:?}");
    assert_eq!(found[0].text, "示例解锁驱动");
    assert_eq!(found[0].line, 2);

    insert_script(&conn, "script_cjk", "test_unlock.py", source);
    let written = refresh_script(&conn, "p1", "script_cjk", source).expect("refresh");
    assert_eq!(written, 1, "the call is indexed");
    let scripts = scripts_for_entry(&conn, "p1", driver).expect("scripts");
    assert_eq!(scripts.len(), 1);
    assert_eq!(scripts[0].line, 2);
}

/// ② A Chinese name handed to a device helper as a string argument is a citation
/// too — the shape a script uses when the entry names a signal rather than an API.
#[test]
fn a_chinese_name_passed_to_the_device_is_a_citation() {
    let conn = memory_db();
    callable_entry(&conn, "单体电压", 10);
    let cell = entry_id(&conn, "单体电压");
    let source = "def test_cell():\n    value = dut.read_signal(\"单体电压\")\n    assert value\n";

    let found = mentions(source);
    let named: Vec<&str> = found.iter().map(|mention| mention.text.as_str()).collect();
    assert!(named.contains(&"单体电压"), "{named:?}");
    let mention = found
        .iter()
        .find(|mention| mention.text == "单体电压")
        .expect("the argument");
    assert_eq!(mention.basis, MentionBasis::Call);
    assert_eq!(mention.line, 2);

    insert_script(&conn, "script_arg", "test_cell.py", source);
    let written = refresh_script(&conn, "p1", "script_arg", source).expect("refresh");
    assert_eq!(written, 1);
    assert_eq!(
        scripts_for_entry(&conn, "p1", cell).expect("scripts")[0].line,
        2
    );
}

/// ③ Regression: the same name in a docstring, a comment, or the metadata constant
/// every generated skeleton carries is **not** a citation. This is the rule that
/// keeps a Chinese-aware lexer from turning prose into references.
#[test]
fn a_chinese_name_in_a_docstring_comment_or_constant_is_not_a_citation() {
    let conn = memory_db();
    callable_entry(&conn, "示例解锁驱动", 10);
    let driver = entry_id(&conn, "示例解锁驱动");
    let source = concat!(
        "CASE_TITLE = '示例解锁驱动'\n",
        "STEPS = ['示例解锁驱动']\n",
        "\n",
        "def test_unlock():\n",
        "    \"\"\"对应示例解锁驱动，尚未实现\"\"\"\n",
        "    # 示例解锁驱动 只在注释里\n",
        "    import pytest\n",
        "    pytest.skip('示例解锁驱动 未实现')\n",
    );
    let named: Vec<String> = mentions(source)
        .into_iter()
        .map(|mention| mention.text)
        .collect();
    assert!(
        !named.iter().any(|text| text.contains("示例解锁驱动")),
        "prose is not a mention: {named:?}"
    );

    insert_script(&conn, "script_prose", "test_prose.py", source);
    let written = refresh_script(&conn, "p1", "script_prose", source).expect("refresh");
    assert_eq!(written, 0, "prose is not a reference");
    assert!(scripts_for_entry(&conn, "p1", driver)
        .expect("scripts")
        .is_empty());
}

/// ④ A hyphenated bus name is cited as one literal argument, and never as the two
/// words `SIG` and `A` — the failure that would make the ruler report a nonsense
/// name as a reference.
#[test]
fn a_hyphenated_frame_name_is_cited_as_one_literal_argument() {
    let conn = memory_db();
    callable_entry(&conn, "SIG-A", 10);
    callable_entry(&conn, "CAN", 80);
    let high = entry_id(&conn, "SIG-A");
    let plain = entry_id(&conn, "CAN");
    let source = "def test_bus():\n    dut.can_send(\"SIG-A\", payload)\n";

    let found = mentions(source);
    let named: Vec<&str> = found.iter().map(|mention| mention.text.as_str()).collect();
    assert!(
        named.contains(&"SIG-A"),
        "the literal argument is the name: {found:?}"
    );
    assert!(
        found.iter().all(|mention| mention.text != "CAN"),
        "the prefix must not be read as its own name"
    );

    insert_script(&conn, "script_can", "test_bus.py", source);
    refresh_script(&conn, "p1", "script_can", source).expect("refresh");
    assert_eq!(
        scripts_for_entry(&conn, "p1", high).expect("scripts").len(),
        1
    );
    assert!(scripts_for_entry(&conn, "p1", plain)
        .expect("scripts")
        .is_empty());
}

/// ⑤ A name with an interior space is not citable, and says why: the document
/// wrote it that way in a wrapped table cell, and neither an identifier nor one
/// string literal can carry it without inventing a name.
#[test]
fn a_name_with_a_space_is_not_citable_and_reports_its_reason() {
    let conn = memory_db();
    callable_entry(&conn, "示例 解锁驱动", 10);
    let entries = recipe::list_contract(&conn, "p1", &ContractFilter::default()).expect("contract");
    let entry = entries
        .iter()
        .find(|entry| entry.name == "示例 解锁驱动")
        .expect("the entry");
    assert!(!is_citable(entry));
    let reason = uncitable_reason(entry);
    assert!(reason.contains("空格"), "{reason}");
    // And the two shapes it fails, each for its own reason.
    assert_eq!(cite_shape("示例 解锁驱动"), None);
    assert!(!is_literal_name("示例 解锁驱动"));
}

/// ⑥ ASCII behaviour is unchanged: the two shapes, and what stays out of both.
#[test]
fn ascii_names_keep_the_shapes_they_had() {
    assert_eq!(cite_shape("ReadDataByIdentifier"), Some(CiteShape::Call));
    assert_eq!(cite_shape("can_send"), Some(CiteShape::Call));
    assert_eq!(cite_shape("SIG-A"), Some(CiteShape::Literal));
    assert_eq!(
        cite_shape("其他通道/备用解锁驱动"),
        Some(CiteShape::Literal)
    );
    // Not identifiers, and not one name either.
    assert_eq!(cite_shape("0x22"), Some(CiteShape::Literal));
    assert_eq!(cite_shape("a b"), None);
    assert_eq!(cite_shape(""), None);
    assert_eq!(cite_shape("  "), None);
    // A single letter is a legal Python identifier, so it keeps that shape; only
    // the *literal* form needs two characters to be evidence of anything.
    assert_eq!(cite_shape("x"), Some(CiteShape::Call));
    assert!(!is_literal_name("x"));
    // A sentence given to a function that takes prose is not a name: `print` and
    // `pytest.skip` are not device operations, so their string argument cites
    // nothing even when it quotes a documented name verbatim.
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    let source = concat!(
        "def test_note():\n",
        "    print(\"ReadDataByIdentifier did not run\")\n",
        "    payload = {\"tag\": \"ReadDataByIdentifier\"}\n",
        "    assert payload\n",
    );
    insert_script(&conn, "script_note", "test_note.py", source);
    let written = refresh_script(&conn, "p1", "script_note", source).expect("refresh");
    assert_eq!(written, 0, "{:?}", mentions(source));
    assert!(scripts_for_entry(&conn, "p1", read_did)
        .expect("scripts")
        .is_empty());
}

/* ------------------------------------------------------------------ the cascades */

#[test]
fn deleting_a_script_takes_its_citations_with_it() {
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("refresh");
    assert!(citation_rows(&conn) > 0);

    let removed = delete_script_citations(&conn, "script_1").expect("cascade");
    assert!(removed > 0, "the cascade removed rows: {removed}");
    assert_eq!(citation_rows(&conn), 0);
    assert!(scripts_for_entry(&conn, "p1", read_did)
        .expect("scripts")
        .is_empty());

    // Deleting on a project that never built the index is a no-op, not an error:
    // the delete path runs during `ensure_project_db`, before any recipe table
    // exists.
    let bare = memory_db();
    assert_eq!(
        delete_script_citations(&bare, "script_none").expect("bare cascade"),
        0
    );
}

#[test]
fn a_renamed_entry_is_dropped_on_the_next_refresh_and_a_deleted_one_is_pruned() {
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("refresh");
    assert!(citation_rows(&conn) > 0);

    // Rename: the script names `ReadDataByIdentifier`, the contract now documents
    // `ReadDID` with no identifier of its own, so nothing ties the two together any
    // more and the next index pass drops the row. Nothing is kept "because it was
    // true once".
    //
    // `did` is cleared too: the identifier rule would otherwise still match `0xF190`
    // on the same line, and the rename test has to remove *both* links to isolate
    // the name rule. It also documents that the two rules are independent.
    conn.execute(
        "UPDATE kb_contract_entries SET name = 'ReadDID', did = '' WHERE id = ?1",
        rusqlite::params![read_did],
    )
    .expect("rename");
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("re-refresh");
    assert!(
        scripts_for_entry(&conn, "p1", read_did)
            .expect("scripts")
            .is_empty(),
        "the renamed entry keeps no citation"
    );
    // The rename emptied this entry's citations and nothing else was left pointing
    // at it, which is the point: a citation follows the name, and a name the
    // contract no longer carries leaves no row behind.
    assert_eq!(citation_rows(&conn), 0);

    // Delete the entry behind the index's back — the state a document delete or a
    // re-deriving rebuild leaves — and the sweep is what removes the dangling rows.
    conn.execute(
        "UPDATE kb_contract_entries SET name = 'ReadDataByIdentifier', did = '0xF190' WHERE id = ?1",
        rusqlite::params![read_did],
    )
    .expect("rename back");
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("re-refresh");
    assert!(citation_rows(&conn) > 0);
    conn.execute(
        "DELETE FROM kb_contract_entries WHERE id = ?1",
        rusqlite::params![read_did],
    )
    .expect("drop entry");
    let pruned = prune_orphan_citations(&conn, "p1").expect("prune");
    assert!(pruned > 0, "the sweep removed the orphan: {pruned}");
    assert_eq!(citation_rows(&conn), 0);
    // And a second sweep says zero rather than repeating the last count.
    assert_eq!(prune_orphan_citations(&conn, "p1").expect("prune again"), 0);
}

/* ------------------------------------------------------------------- the audit */

#[test]
fn the_whole_book_answer_counts_cited_and_uncited_entries() {
    let conn = project_with_contract();
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    insert_script(&conn, "script_2", "test_read_vin_copy.py", CITING_SCRIPT);
    let report = refresh_project(&conn, "p1").expect("refresh project");
    assert_eq!(report.scripts, 2);
    assert!(report.citations >= 2, "{report:?}");

    let answer = citations_payload(&conn, "p1", None).expect("panorama");
    let totals = &answer["totals"];
    for key in [
        "entries",
        "cited",
        "uncited",
        "citation_rows",
        "citing_scripts",
        "average_scripts_per_cited_entry",
        "average_scripts_per_entry",
    ] {
        assert!(!totals[key].is_null(), "totals lack {key}: {totals}");
    }
    assert_eq!(totals["citing_scripts"], serde_json::json!(2));
    assert_eq!(
        totals["entries"].as_i64().unwrap_or(0),
        totals["cited"].as_i64().unwrap_or(0) + totals["uncited"].as_i64().unwrap_or(0)
    );
    // The documented entry is cited by both scripts, so the mean over cited entries
    // is at least one and the "how many entries are dead weight" count is non-zero —
    // the two numbers the audit table is built from.
    assert!(
        totals["average_scripts_per_cited_entry"]
            .as_f64()
            .unwrap_or(0.0)
            >= 1.0,
        "{totals}"
    );
    assert!(totals["uncited"].as_i64().unwrap_or(0) >= 1, "{totals}");

    // Every entry is listed, cited or not: an entry no script uses is the finding,
    // and a list of only the cited ones could not show it.
    let entries = answer["entries"].as_array().expect("entries");
    assert_eq!(
        entries.len() as i64,
        totals["entries"].as_i64().unwrap_or(-1),
        "the list and the total agree"
    );
    let cited = entries
        .iter()
        .find(|entry| entry["entry_id"] == serde_json::json!(read_did))
        .expect("the callable is listed");
    assert_eq!(cited["scripts"], serde_json::json!(2));
    assert_eq!(cited["name"], serde_json::json!("ReadDataByIdentifier"));
    assert!(
        entries
            .iter()
            .any(|entry| entry["scripts"] == serde_json::json!(0)),
        "an uncited entry is listed with zero, not omitted"
    );

    // The struct the route renders from agrees with the JSON.
    let direct = panorama(&conn, "p1").expect("panorama");
    assert_eq!(direct.cited + direct.uncited, direct.entries.len());
    assert!(direct.average_scripts_per_cited_entry.unwrap_or(0.0) >= 1.0);
}

#[test]
fn an_unknown_entry_id_is_a_client_error_not_an_empty_list() {
    let conn = project_with_contract();
    // `[]` would read as "no script cites it", which is a different fact from "the
    // entry does not exist any more".
    assert!(citations_payload(&conn, "p1", Some(9_999)).is_err());
    // A project with no contract at all answers the audit shape honestly.
    let empty = memory_db();
    let answer = citations_payload(&empty, "p1", None).expect("empty panorama");
    assert_eq!(answer["totals"]["entries"], serde_json::json!(0));
    assert_eq!(answer["totals"]["cited"], serde_json::json!(0));
    assert_eq!(answer["totals"]["uncited"], serde_json::json!(0));
    assert_eq!(
        answer["totals"]["average_scripts_per_cited_entry"],
        serde_json::Value::Null
    );
    assert_eq!(answer["entries"], serde_json::json!([]));
}

#[test]
fn a_rebuild_re_indexes_the_script_from_the_new_entry_ids() {
    let conn = project_with_contract();
    insert_script(&conn, "script_1", "test_read_vin.py", CITING_SCRIPT);
    refresh_script(&conn, "p1", "script_1", CITING_SCRIPT).expect("refresh");
    let before = citation_rows(&conn);
    assert!(before > 0);

    // A rebuild deletes and re-inserts every entry, so ids are re-derived. The
    // index is refreshed from the text as part of the repair, and the wiki's column
    // does not empty itself.
    let rebuilt = rebuild_payload(&conn, "p1").expect("rebuild");
    assert!(
        rebuilt["citations"]["scripts"].as_i64().unwrap_or(0) >= 1,
        "{rebuilt}"
    );
    assert_eq!(
        citation_rows(&conn),
        before,
        "the same text cites the same rows"
    );
    let read_did = entry_id(&conn, "ReadDataByIdentifier");
    assert!(!scripts_for_entry(&conn, "p1", read_did)
        .expect("scripts")
        .is_empty());
}
