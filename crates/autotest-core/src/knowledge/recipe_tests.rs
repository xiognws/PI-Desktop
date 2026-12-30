//! Recipe-book behaviour, end to end against an in-memory project database.
//!
//! The extractor's own unit tests live next to it (`recipe_extract.rs`); these
//! cover the invariants that span storage, ingestion and prompt assembly: a span
//! is mandatory, re-import is idempotent, only a passing run is an exemplar, and
//! the bundle is ordered the way the design doc says it is.

use rusqlite::Connection;

use super::recipe::{
    self, insert_entry, list_contract, list_exemplars, list_rules, upsert_rule, ContractFilter,
    ContractKind,
};
use super::recipe_extract::{DocChunk, ParamDraft};
use super::recipe_ingest::{
    canonical_tag, classify, classify_task_tag, harvest_exemplars, prune_orphan_entries,
    rebuild_document, task_tags, DEFAULT_TASK_TAG, TASK_TAG_LABELS, TASK_TAG_RULES,
};
use super::recipe_pack::assemble_recipe;
use super::store;

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("project schema");
    store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

fn save_chunks(conn: &Connection, project_id: &str, doc_id: &str, chunks: &[(&str, &str)]) {
    for (index, (title, content)) in chunks.iter().enumerate() {
        conn.execute(
            "INSERT INTO knowledge_records (project_id, module, record_type, title, content, tags, \
             source_ref, created_at) VALUES (?1, '', 'doc-chunk', ?2, ?3, '', ?4, \
             '2026-12-01T00:00:00')",
            rusqlite::params![
                project_id,
                title,
                content,
                format!("doc:{doc_id}#{}", index + 1)
            ],
        )
        .expect("insert chunk");
    }
}

const PARAM_TABLE: &str = "\
## 接口说明

| 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- |
| timeout_ms | int | 1~5000 | 应答超时，默认 500 |
";

#[test]
fn a_markdown_table_row_becomes_one_spanned_entry() {
    let conn = memory_db();
    save_chunks(&conn, "p1", "doc-1", &[("接口说明", PARAM_TABLE)]);

    let report = rebuild_document(&conn, "p1", "doc-1").expect("rebuild");
    assert_eq!(report.inserted, 1, "{report:?}");

    let entries =
        list_contract(&conn, "p1", &ContractFilter::of_kind(ContractKind::Param)).expect("list");
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(entry.name, "timeout_ms");
    assert_eq!(entry.params[0]["type"], "int");
    assert_eq!(entry.params[0]["range"], "1~5000");

    // The span quotes the row back verbatim, which is the whole point of it.
    let quoted: String = PARAM_TABLE
        .chars()
        .skip(entry.char_start as usize)
        .take((entry.char_end - entry.char_start) as usize)
        .collect();
    assert_eq!(quoted, "| timeout_ms | int | 1~5000 | 应答超时，默认 500 |");
    assert_eq!(
        entry.span_label(),
        format!("doc-1:{}-{}", entry.char_start, entry.char_end)
    );
}

#[test]
fn a_did_identifier_is_one_entry_with_the_documented_kind() {
    let conn = memory_db();
    // The same DID appears three times, once as `$22`; it must still be one entry.
    let text = "# 诊断\n\nDID 0x22 读取故障码数量；再次读 0x22 仍返回同一计数；也写作 $22。\n";
    save_chunks(&conn, "p1", "doc-1", &[("诊断", text)]);
    rebuild_document(&conn, "p1", "doc-1").expect("rebuild");

    let entries = list_contract(&conn, "p1", &ContractFilter::named("0x22")).expect("list");
    assert_eq!(entries.len(), 1, "{entries:?}");
    assert_eq!(entries[0].kind, ContractKind::Did);
    assert_eq!(entries[0].did, "0x22");
    assert_eq!(
        text.chars()
            .skip(entries[0].char_start as usize)
            .take((entries[0].char_end - entries[0].char_start) as usize)
            .collect::<String>()
            .to_lowercase(),
        "0x22"
    );

    // Nothing else in the project claims the name.
    assert_eq!(
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list all")
            .iter()
            .filter(|entry| entry.name == "0x22")
            .count(),
        1
    );
}

#[test]
fn an_entry_without_a_span_is_rejected() {
    let conn = memory_db();
    let draft = super::recipe_extract::ContractDraft {
        kind: ContractKind::Param,
        name: "voltage".to_string(),
        service: String::new(),
        did: String::new(),
        params: vec![ParamDraft {
            name: "voltage".to_string(),
            data_type: "float".to_string(),
            range: "0~30".to_string(),
            description: "母线电压".to_string(),
        }],
        returns: Vec::new(),
        errors: Vec::new(),
        char_start: 10,
        char_end: 40,
    };

    // No document id: nothing to quote, so no row.
    let missing_doc = insert_entry(&conn, "p1", "", &draft);
    assert!(missing_doc.is_err(), "an entry without a doc id must fail");

    // An empty span is the same failure with a different shape.
    assert!(recipe::require_span("doc-1", 40, 40).is_err());
    assert!(recipe::require_span("  ", 0, 4).is_err());
    assert!(recipe::require_span("doc-1", 0, 4).is_ok());

    // …and the database refuses it even when the check is bypassed.
    let direct = conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, source_doc_id, char_start, \
         char_end) VALUES ('p1', 'param', 'voltage', '', 10, 40)",
        [],
    );
    assert!(direct.is_err(), "CHECK (source_doc_id <> '') must bite");
    let empty_span = conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, source_doc_id, char_start, \
         char_end) VALUES ('p1', 'param', 'voltage', 'doc-1', 40, 40)",
        [],
    );
    assert!(
        empty_span.is_err(),
        "CHECK (char_end > char_start) must bite"
    );

    assert_eq!(
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .len(),
        0
    );
}

#[test]
fn reimporting_a_document_does_not_duplicate_entries() {
    let conn = memory_db();
    save_chunks(&conn, "p1", "doc-1", &[("接口说明", PARAM_TABLE)]);
    let first = rebuild_document(&conn, "p1", "doc-1").expect("first");
    let second = rebuild_document(&conn, "p1", "doc-1").expect("second");

    assert_eq!(first.inserted, 1);
    assert_eq!(second.deleted, 1);
    assert_eq!(second.inserted, 1);
    assert_eq!(
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .len(),
        1,
        "a re-import must not double the contract"
    );

    // An insert at the same span is ignored rather than duplicated, so a caller
    // that skips the rebuild path is safe too.
    let entries = list_contract(&conn, "p1", &ContractFilter::default()).expect("list");
    let draft = super::recipe_extract::ContractDraft {
        kind: entries[0].kind,
        name: entries[0].name.clone(),
        service: String::new(),
        did: String::new(),
        params: Vec::new(),
        returns: Vec::new(),
        errors: Vec::new(),
        char_start: entries[0].char_start as usize,
        char_end: entries[0].char_end as usize,
    };
    assert!(insert_entry(&conn, "p1", "doc-1", &draft)
        .expect("duplicate insert")
        .is_none());
}

#[test]
fn only_scripts_that_passed_become_exemplars() {
    let conn = memory_db();
    conn.execute(
        "INSERT INTO executions (name, status, started_at, finished_at) \
         VALUES ('run', '已完成', '2026-12-01T10:00:00', '2026-12-01T10:00:05')",
        [],
    )
    .expect("execution");
    let execution_id = conn.last_insert_rowid();

    for (script_id, case_id, name, verdict) in [
        ("script-pass", "case-pass", "test_read_did.py", Some("通过")),
        (
            "script-fail",
            "case-fail",
            "test_write_did.py",
            Some("失败"),
        ),
        ("script-never-ran", "case-never", "test_flash.py", None),
    ] {
        conn.execute(
            "INSERT INTO scripts (id, case_id, name, content, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, '2026-12-01T10:00:00', '2026-12-01T10:00:00')",
            rusqlite::params![
                script_id,
                case_id,
                name,
                "def test_read():\n    assert client.read_did(0x22).code == 0\n",
            ],
        )
        .expect("script");
        if let Some(verdict) = verdict {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result, duration_ms) \
                 VALUES (?1, ?2, ?3, 12)",
                rusqlite::params![execution_id, case_id, verdict],
            )
            .expect("execution case");
        }
    }

    let report = harvest_exemplars(&conn, "p1").expect("harvest");
    assert_eq!(report.harvested, 1, "{report:?}");
    let exemplars = list_exemplars(&conn, "p1", "").expect("list");
    assert_eq!(exemplars.len(), 1);
    assert_eq!(exemplars[0].title, "test_read_did.py");
    assert_eq!(exemplars[0].source, "harvested");
    assert_eq!(exemplars[0].verified_at, "2026-12-01T10:00:05");
    assert_eq!(exemplars[0].task_tag, "diag-read");

    // A second harvest is idempotent, and a run that stops passing removes the
    // exemplar it produced — the table never claims a script works when it does not.
    let again = harvest_exemplars(&conn, "p1").expect("harvest again");
    assert_eq!((again.harvested, again.pruned), (1, 0));
    conn.execute(
        "UPDATE execution_cases SET result = '失败' WHERE case_id = 'case-pass'",
        [],
    )
    .expect("flip verdict");
    let third = harvest_exemplars(&conn, "p1").expect("harvest after regression");
    assert_eq!(third.harvested, 0);
    assert_eq!(third.pruned, 1);
    assert!(list_exemplars(&conn, "p1", "").expect("list").is_empty());

    // A hand-curated exemplar owns its title: the next harvest must not put the
    // raw script back over the edited copy.
    recipe::insert_exemplar(
        &conn,
        "p1",
        "diag-read",
        "test_read_did.py",
        "# edited by hand\n",
        "curated",
        Some("2026-12-01T08:00:00"),
    )
    .expect("curate");
    conn.execute(
        "UPDATE execution_cases SET result = '通过' WHERE case_id = 'case-pass'",
        [],
    )
    .expect("restore verdict");
    harvest_exemplars(&conn, "p1").expect("harvest over curated");
    let after = list_exemplars(&conn, "p1", "").expect("list");
    assert_eq!(after.len(), 1);
    assert_eq!(after[0].source, "curated");
    assert_eq!(after[0].script, "# edited by hand\n");
}

#[test]
fn assemble_recipe_returns_contract_then_exemplars_then_rules() {
    let conn = memory_db();
    save_chunks(
        &conn,
        "p1",
        "doc-vin",
        &[("VIN", "DID 0xF190 读取 VIN，返回 17 字节 ASCII。\n")],
    );
    save_chunks(
        &conn,
        "p1",
        "doc-dtc",
        &[("DTC", "DID 0x22 读取故障码数量。\n")],
    );
    rebuild_document(&conn, "p1", "doc-vin").expect("rebuild vin");
    rebuild_document(&conn, "p1", "doc-dtc").expect("rebuild dtc");

    // Two exemplars mention 0xF190, one is a different task shape.
    recipe::insert_exemplar(
        &conn,
        "p1",
        "diag-read",
        "test_vin.py",
        "assert client.read_did(0xF190).value == 'LSVAA4180E2000001'\n",
        "curated",
        Some("2026-12-01T09:00:00"),
    )
    .expect("exemplar vin");
    recipe::insert_exemplar(
        &conn,
        "p1",
        "diag-read",
        "test_vin_retry.py",
        "for _ in range(3):\n    assert client.read_did(0xF190).code == 0\n",
        "curated",
        Some("2026-12-01T09:30:00"),
    )
    .expect("exemplar retry");
    recipe::insert_exemplar(
        &conn,
        "p1",
        "can-periodic",
        "test_periodic.py",
        "client.send_periodic(0x18FEF100)\n",
        "curated",
        Some("2026-12-01T09:45:00"),
    )
    .expect("exemplar periodic");
    upsert_rule(
        &conn,
        "p1",
        "assertions",
        "断言必须比较 `code == 0`，不要写 `if result:`。",
    )
    .expect("rule");

    let bundle = assemble_recipe(&conn, "p1", "diag-read").expect("bundle");
    assert_eq!(bundle.sections(), ["contract", "exemplars", "rules"]);
    assert_eq!(bundle.task_tag, "diag-read");
    assert!(!bundle.contract.is_empty());
    assert!(bundle.contract.len() <= super::recipe_pack::MAX_RECIPE_CONTRACT);
    // The entry the exemplars actually cite comes first.
    assert_eq!(bundle.contract[0].name, "0xf190");
    // Only the tag's exemplars; the periodic one stays out.
    assert_eq!(bundle.exemplars.len(), 2);
    assert!(bundle
        .exemplars
        .iter()
        .all(|exemplar| exemplar.task_tag == "diag-read"));
    // All rules travel together: they are short and every script must obey them.
    assert_eq!(bundle.rules.len(), 1);

    let rendered = bundle.render();
    let contract_at = rendered.find("## Contract").expect("contract section");
    let exemplars_at = rendered.find("## Exemplars").expect("exemplars section");
    let rules_at = rendered.find("## Rules").expect("rules section");
    assert!(
        contract_at < exemplars_at && exemplars_at < rules_at,
        "design §2 order is contract → exemplars → rules:\n{rendered}"
    );
    assert!(rendered.contains("0xf190"));
    assert!(rendered.contains("```python"));
    assert!(rendered.contains("code == 0"));
    assert_eq!(list_rules(&conn, "p1").expect("rules").len(), 1);
}

#[test]
fn rebuild_only_touches_the_document_it_was_given() {
    let conn = memory_db();
    save_chunks(&conn, "p1", "doc-a", &[("A", "DID 0x22 读取故障码。\n")]);
    save_chunks(&conn, "p1", "doc-b", &[("B", "DID 0xF190 读取 VIN。\n")]);
    rebuild_document(&conn, "p1", "doc-a").expect("rebuild a");
    rebuild_document(&conn, "p1", "doc-b").expect("rebuild b");

    let snapshot = |doc: &str| {
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .into_iter()
            .filter(|entry| entry.source_doc_id == doc)
            .map(|entry| (entry.id, entry.name, entry.char_start, entry.char_end))
            .collect::<Vec<_>>()
    };
    let before_b = snapshot("doc-b");
    assert_eq!(before_b.len(), 1);

    rebuild_document(&conn, "p1", "doc-a").expect("rebuild a again");
    assert_eq!(snapshot("doc-b"), before_b, "doc-b must be untouched");
    assert_eq!(snapshot("doc-a").len(), 1);
}

#[test]
fn mixed_language_and_aligned_columns_are_recognised() {
    let conn = memory_db();
    // A PDF/Word extraction leaves tabs or double spaces, not pipes.
    let text = "\
Name\t类型\t取值范围\tDescription
voltage\tfloat\t0~30\t母线电压
current\tfloat\t0~100\t母线电流
";
    save_chunks(&conn, "p1", "doc-1", &[("参数", text)]);
    rebuild_document(&conn, "p1", "doc-1").expect("rebuild");

    let entries =
        list_contract(&conn, "p1", &ContractFilter::of_kind(ContractKind::Param)).expect("list");
    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(names, vec!["current", "voltage"], "{entries:?}");
    let voltage = entries
        .iter()
        .find(|entry| entry.name == "voltage")
        .expect("voltage");
    assert_eq!(voltage.params[0]["type"], "float");
    assert_eq!(voltage.params[0]["range"], "0~30");
    assert_eq!(voltage.params[0]["description"], "母线电压");

    // The same document read as chunks with offsets keeps absolute spans.
    let offset = text.chars().count() + 2;
    let drafts = super::recipe_extract::extract_document(&[
        DocChunk::new(text, 0),
        DocChunk::new("服务 0x2E 写入。\n", offset),
    ]);
    let did = drafts
        .iter()
        .find(|draft| draft.kind == ContractKind::Service)
        .expect("service entry");
    assert!(did.char_start >= offset);
}

#[test]
fn task_tags_follow_the_catalogue() {
    assert_eq!(classify_task_tag("读取 DID 0x22 故障码"), "diag-read");
    assert_eq!(classify_task_tag("周期发送 0x18FEF100"), "can-periodic");
    assert_eq!(classify_task_tag("标定写入流程"), "calibration-write");
    assert_eq!(classify_task_tag("故障注入测试"), "fault-injection");
    assert_eq!(classify_task_tag("connects to the harness"), "other");
}

#[test]
fn classify_hits_every_tag_and_falls_back_to_other() {
    // Every rule is reachable from its own first keyword, so no bucket is a
    // write-only table entry.
    for (tag, keywords) in TASK_TAG_RULES {
        let first = keywords.first().copied().unwrap_or("");
        assert_eq!(
            classify(&format!("用例：{first}")),
            *tag,
            "keyword {first:?} must reach {tag}"
        );
    }

    // First hit wins, in precedence order: a prompt naming two shapes is filed
    // under the narrower one, which is what the rule order exists for.
    assert_eq!(classify("故障注入 + 周期发送"), "fault-injection");
    assert_eq!(classify("标定写入后再周期发送"), "calibration-write");
    assert_eq!(classify("诊断读取里偶尔注入故障"), "fault-injection");

    // Matching is case-insensitive, and the fallback catches everything else —
    // including nothing at all.
    assert_eq!(classify("READ_DID 0x22"), "diag-read");
    assert_eq!(classify(""), DEFAULT_TASK_TAG);
    assert_eq!(classify("connects to the harness"), DEFAULT_TASK_TAG);
    // The pre-catalogue name is the same function, not a second implementation.
    assert_eq!(classify("读取"), classify_task_tag("读取"));
}

#[test]
fn task_tags_lists_every_tag_with_a_chinese_label_and_a_condition() {
    let tags = task_tags();
    let expected: Vec<&str> = TASK_TAG_RULES
        .iter()
        .map(|(tag, _)| *tag)
        .chain(std::iter::once(DEFAULT_TASK_TAG))
        .collect();
    assert_eq!(
        tags.iter().map(|tag| tag.tag).collect::<Vec<_>>(),
        expected,
        "the catalogue is the rules plus the fallback, in precedence order"
    );
    assert_eq!(tags.last().map(|tag| tag.tag), Some(DEFAULT_TASK_TAG));

    for tag in &tags {
        assert!(
            !tag.label.trim().is_empty() && tag.label != tag.tag,
            "{} needs a display name a person reads",
            tag.tag
        );
        assert!(
            tag.applies_when.chars().count() >= 10,
            "{} needs a one-line applicability, not a placeholder",
            tag.tag
        );
    }
    // The prose table has no orphans: a row for a tag that no longer exists is
    // dead documentation that will never be shown.
    for (name, label, applies_when) in TASK_TAG_LABELS {
        assert!(expected.contains(name), "stale catalogue row {name}");
        assert!(!label.is_empty() && !applies_when.is_empty());
    }

    // A caller's unknown string is folded into the fallback instead of inventing
    // a bucket no exemplar can ever be filed under.
    assert_eq!(canonical_tag("diag-read"), "diag-read");
    assert_eq!(canonical_tag("  diag-read "), "diag-read");
    assert_eq!(canonical_tag(""), DEFAULT_TASK_TAG);
    assert_eq!(canonical_tag("whatever"), DEFAULT_TASK_TAG);
}

/// Two documents that each produce entries. The first has one chunk, the second
/// two — so "the document lost one of its chunks" is expressible.
fn two_rebuilt_documents(conn: &Connection) -> (usize, usize) {
    save_chunks(conn, "p1", "doc-a", &[("接口说明", PARAM_TABLE)]);
    save_chunks(
        conn,
        "p1",
        "doc-b",
        &[
            (
                "超时参数",
                "| 参数名 | 类型 | 取值范围 | 说明 |\n| --- | --- | --- | --- |\n| retry_ms | int | 1~3 | 重试间隔 |\n",
            ),
            (
                "其他参数",
                "| 参数名 | 类型 | 取值范围 | 说明 |\n| --- | --- | --- | --- |\n| delay_ms | int | 0~9 | 上电延时 |\n",
            ),
        ],
    );
    let a = rebuild_document(conn, "p1", "doc-a")
        .expect("rebuild a")
        .inserted;
    let b = rebuild_document(conn, "p1", "doc-b")
        .expect("rebuild b")
        .inserted;
    (a, b)
}

fn doc_ids_with_entries(conn: &Connection) -> Vec<String> {
    let mut statement = conn
        .prepare(
            "SELECT DISTINCT source_doc_id FROM kb_contract_entries \
             WHERE project_id = 'p1' ORDER BY 1",
        )
        .expect("prepare");
    let ids = statement
        .query_map([], |row| row.get::<_, String>(0))
        .expect("query")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect");
    ids
}

#[test]
fn prune_removes_exactly_the_entries_whose_document_is_gone() {
    let conn = memory_db();
    let (inserted_a, inserted_b) = two_rebuilt_documents(&conn);
    assert!(inserted_a > 0 && inserted_b > 0);
    assert_eq!(doc_ids_with_entries(&conn).len(), 2);

    // A delete that bypasses the cascade — the shape an older build, or a
    // restored partial copy, leaves behind. Only the chunks go.
    conn.execute(
        "DELETE FROM knowledge_records WHERE source_ref LIKE 'doc:doc-a#%'",
        [],
    )
    .expect("drop chunks");

    let pruned = prune_orphan_entries(&conn, "p1").expect("prune");
    assert_eq!(
        pruned, inserted_a,
        "the count is the number of rows removed"
    );
    assert_eq!(doc_ids_with_entries(&conn), vec!["doc-b".to_string()]);
    assert_eq!(
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .len(),
        inserted_b,
        "the surviving document keeps every entry"
    );

    // Idempotent: nothing left to remove, and the second sweep says so.
    assert_eq!(prune_orphan_entries(&conn, "p1").expect("prune again"), 0);
}

#[test]
fn prune_keeps_entries_whose_document_still_has_a_chunk() {
    let conn = memory_db();
    let (inserted_a, inserted_b) = two_rebuilt_documents(&conn);

    // `doc-b` loses one of its two chunks; the remaining one still makes its
    // entries quotable, so none of them may be pruned.
    conn.execute(
        "DELETE FROM knowledge_records WHERE source_ref = 'doc:doc-b#2'",
        [],
    )
    .expect("drop one chunk");

    assert_eq!(prune_orphan_entries(&conn, "p1").expect("prune"), 0);
    assert_eq!(
        list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .len(),
        inserted_a + inserted_b
    );

    // Scoped by project: another project's rows are never in the sweep.
    conn.execute(
        "INSERT INTO kb_contract_entries (project_id, kind, name, source_doc_id, \
         char_start, char_end) VALUES ('p2', 'param', 'other_project', 'doc-zzz', 0, 4)",
        [],
    )
    .expect("insert foreign entry");
    assert_eq!(prune_orphan_entries(&conn, "p1").expect("prune"), 0);
    let foreign: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM kb_contract_entries WHERE project_id = 'p2'",
            [],
            |row| row.get(0),
        )
        .expect("count");
    assert_eq!(foreign, 1);
}
