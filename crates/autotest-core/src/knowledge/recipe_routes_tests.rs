//! The recipe book's read and rebuild routes, tested on an in-memory project.
//!
//! These assert the *shape* a caller sees — the numbers, the sections, the
//! prompt — because that shape is what the workbench and the plugin will render,
//! and a silently empty layer is the failure this unit exists to remove.

use rusqlite::Connection;
use serde_json::{json, Value};

use super::recipe::{self, ContractFilter};
use super::recipe_locators;
use super::recipe_routes::{
    context_payload, contract_payload, exemplar_payload, locators_payload, rebuild_payload,
    rules_payload,
};
use super::store;

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("project schema");
    store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

fn save_document(conn: &Connection, doc_id: &str, filename: &str, chunks: &[(String, String)]) {
    store::save_document(
        conn,
        store::NewDocument {
            project_id: "p1",
            filename,
            stored_path: "",
            file_format: "docx",
            size: 0,
            module: "",
            tags: &[],
            truncated: false,
            chunks,
            doc_id,
            sha256: doc_id,
        },
    )
    .expect("save document");
}

fn chunks(title: &str, body: &str) -> Vec<(String, String)> {
    vec![(title.to_string(), body.to_string())]
}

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

const PROSE: &str = "# 定时\n\n周期发送 0x18FEF100，超时 200 ms 判定失败。\n";

#[test]
fn rebuild_route_reports_every_document_and_is_idempotent() {
    let conn = memory_db();
    save_document(
        &conn,
        "doc-a",
        "接口.docx",
        &chunks("接口", INTERFACE_TABLE),
    );
    save_document(&conn, "doc-b", "定时.docx", &chunks("定时", PROSE));

    let first = rebuild_payload(&conn, "p1").expect("first rebuild");
    assert_eq!(first["document_count"], json!(2));
    assert_eq!(
        first["documents"].as_array().map(Vec::len),
        Some(2),
        "{first}"
    );
    let inserted_first = first["inserted"].as_i64().expect("inserted");
    let total = first["total_entries"].as_i64().expect("total");
    assert_eq!(inserted_first, total, "one rebuild fills the whole book");
    assert!(total >= 3, "two DID rows and one 0x18… identifier: {first}");

    // Every document carries its own count, so a caller can see which document
    // contributed nothing (the shape a "why is this empty" question needs).
    for document in first["documents"].as_array().expect("documents") {
        assert!(document["doc_id"].is_string());
        assert!(document["inserted"].as_i64().unwrap_or(0) > 0, "{document}");
        assert_eq!(document["deleted"], json!(0), "first pass deletes nothing");
    }

    // Idempotent: the same rows, the same total, and nothing accumulates.
    let second = rebuild_payload(&conn, "p1").expect("second rebuild");
    assert_eq!(second["total_entries"], json!(total));
    assert_eq!(second["inserted"], json!(inserted_first));
    assert_eq!(
        second["deleted"], second["inserted"],
        "a second pass rewrites exactly what the first wrote"
    );
    assert_eq!(second["by_kind"], first["by_kind"]);
}

#[test]
fn read_routes_return_the_documented_shape() {
    let conn = memory_db();
    save_document(
        &conn,
        "doc-a",
        "接口.docx",
        &chunks("接口", INTERFACE_TABLE),
    );
    rebuild_payload(&conn, "p1").expect("rebuild");

    // Whole book, with per-kind counts that include the zero buckets.
    let all = contract_payload(&conn, "p1", None, "").expect("contract");
    let total = all["total"].as_i64().expect("total");
    assert!(total >= 2, "{all}");
    let entry = &all["entries"][0];
    for key in [
        "id",
        "kind",
        "name",
        "span",
        "text",
        "source_doc_id",
        "char_start",
        "char_end",
    ] {
        assert!(!entry[key].is_null(), "entry lacks {key}: {entry}");
    }
    assert!(
        all["by_kind"].get("message").is_some() && all["by_kind"].get("callable").is_some(),
        "every kind is present, even at zero: {all}"
    );

    // Filtered by kind: only that kind comes back. The interface table yields one
    // callable (two rows, same name → one entry, deduped by name), the parameter
    // table yields a param.
    let callables =
        contract_payload(&conn, "p1", Some(recipe::ContractKind::Callable), "").expect("callable");
    assert!(
        callables["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .any(|entry| entry["name"] == json!("ReadDataByIdentifier")),
        "{callables}"
    );
    assert!(callables["entries"]
        .as_array()
        .expect("entries")
        .iter()
        .all(|entry| entry["kind"] == json!("callable")));
    let params =
        contract_payload(&conn, "p1", Some(recipe::ContractKind::Param), "").expect("param");
    assert!(
        params["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .any(|entry| entry["name"] == json!("timeout_ms")),
        "the parameter table keeps its own kind: {params}"
    );

    // Filtered by query: the identifier a person would type. Two rows carry it —
    // the callable's `did` field and a bare identifier row the prose pass
    // harvested from the same cell — which is a known duplication, reported in
    // the unit-5 measurement rather than hidden here.
    let vin = contract_payload(&conn, "p1", None, "0xF190").expect("vin");
    let hits = vin["entries"].as_array().expect("entries");
    assert!(
        hits.iter().any(|entry| entry["did"] == json!("0xF190")),
        "{vin}"
    );
    assert!(
        hits.iter().all(|entry| {
            let haystack = format!(
                "{} {}",
                entry["name"].as_str().unwrap_or(""),
                entry["did"].as_str().unwrap_or("")
            )
            .to_lowercase();
            haystack.contains("0xf190")
        }),
        "every hit is about the identifier: {vin}"
    );

    // Nothing matches: zero, not an error.
    let empty = contract_payload(&conn, "p1", None, "no-such-thing").expect("empty");
    assert_eq!(empty["total"], json!(0));

    // Exemplars: a project with no passing run reports zero, honestly.
    let exemplars = exemplar_payload(&conn, "p1", "diag-read").expect("exemplars");
    assert_eq!(exemplars["total"], json!(0));
    assert_eq!(exemplars["task_tag"], json!("diag-read"));
    assert_eq!(exemplars["exemplars"], json!([]));

    // Rules: empty, and the shape still holds its keys.
    let rules = rules_payload(&conn, "p1").expect("rules");
    assert_eq!(rules["total"], json!(0));
    assert_eq!(rules["chars"], json!(0));
}

#[test]
fn context_route_reports_sections_budget_and_prompt() {
    let conn = memory_db();
    save_document(
        &conn,
        "doc-a",
        "接口.docx",
        &chunks("接口", INTERFACE_TABLE),
    );
    save_document(&conn, "doc-b", "定时.docx", &chunks("定时", PROSE));
    rebuild_payload(&conn, "p1").expect("rebuild");
    recipe::upsert_rule(&conn, "p1", "assertions", "断言必须比较 code == 0。").expect("rule");

    let context = context_payload(&conn, "p1", "diag-read", 12_000).expect("context");
    assert_eq!(context["task_tag"], json!("diag-read"));
    assert_eq!(context["budget_chars"], json!(12_000));
    assert!(!context["truncated"].as_bool().unwrap_or(true));
    assert!(
        context["chars"].as_i64().unwrap_or(0) > 0,
        "a rendered prompt has length: {context}"
    );
    assert!(context["prompt"]
        .as_str()
        .unwrap_or("")
        .starts_with("## Task\n\n"));

    // Sections are named, and each carries chars/items plus what the budget cost
    // it — the numbers the design's "12000 is still an estimate" line needed.
    let sections = context["sections"].as_array().expect("sections");
    let names: Vec<&str> = sections
        .iter()
        .filter_map(|section| section["name"].as_str())
        .collect();
    assert_eq!(names.first(), Some(&"task"));
    for section in sections {
        assert!(section["chars"].is_number(), "{section}");
        assert!(section["items"].is_number(), "{section}");
        assert!(section["truncated"].is_boolean(), "{section}");
        assert!(section["dropped"].is_number(), "{section}");
    }
    assert_eq!(context["rules"], json!(1), "the rules page fit");
    assert!(
        context["contract_entries"].as_i64().unwrap_or(0) >= 1,
        "{context}"
    );

    // An unknown tag is folded into the fallback instead of answering with an
    // empty-looking recipe under a name nothing is filed under.
    let fallback = context_payload(&conn, "p1", "not-a-tag", 12_000).expect("fallback");
    assert_eq!(fallback["task_tag"], json!("other"));

    // A budget smaller than the instruction still answers, and says so.
    let tight = context_payload(&conn, "p1", "diag-read", 1).expect("tight");
    assert!(tight["truncated"].as_bool().unwrap_or(false));
    assert_eq!(tight["contract_entries"], json!(0));
    assert!(
        !tight["prompt"].as_str().unwrap_or("").is_empty(),
        "the instruction is never cut"
    );

    // And a project with no documents is a legitimate state, not a failure.
    let empty = context_payload(&conn, "no-such-project", "diag-read", 12_000).expect("empty");
    assert_eq!(empty["contract_entries"], json!(0));
    let task_chars: Vec<Value> = empty["sections"]
        .as_array()
        .expect("sections")
        .iter()
        .filter(|section| section["chars"].as_i64().unwrap_or(0) > 0)
        .cloned()
        .collect();
    assert_eq!(task_chars.len(), 1, "only the instruction: {empty}");
}

#[test]
fn an_unknown_kind_is_a_client_error_not_an_empty_answer() {
    let conn = memory_db();
    // `kind` is parsed by the handler; an unknown one must not silently fall back
    // to "all", which would make a typo look like a filter that worked.
    assert!(recipe::ContractKind::parse("nonsense").is_none());
    assert_eq!(
        contract_payload(&conn, "p1", None, "").expect("contract")["total"],
        json!(0)
    );
    assert_eq!(
        recipe::list_contract(&conn, "p1", &ContractFilter::default())
            .expect("list")
            .len(),
        0
    );
}

#[test]
fn rebuild_sweeps_orphan_entries_first_and_reports_how_many() {
    let conn = memory_db();
    save_document(
        &conn,
        "doc-a",
        "接口.docx",
        &chunks("接口", INTERFACE_TABLE),
    );
    save_document(&conn, "doc-b", "定时.docx", &chunks("定时", PROSE));
    let first = rebuild_payload(&conn, "p1").expect("first rebuild");
    assert_eq!(
        first["pruned"],
        json!(0),
        "nothing is orphaned yet: {first}"
    );

    let doc_a = first["documents"]
        .as_array()
        .expect("documents")
        .iter()
        .find(|document| document["doc_id"] == json!("doc-a"))
        .expect("doc-a row");
    let doc_a_entries = doc_a["inserted"].as_i64().expect("inserted");
    assert!(doc_a_entries > 0);
    let total = first["total_entries"].as_i64().expect("total");

    // A document whose chunks vanished without going through the delete path:
    // the state a rebuild has to be able to repair.
    conn.execute(
        "DELETE FROM knowledge_records WHERE source_ref LIKE 'doc:doc-a#%'",
        [],
    )
    .expect("drop chunks");

    let repaired = rebuild_payload(&conn, "p1").expect("rebuild");
    assert_eq!(
        repaired["pruned"],
        json!(doc_a_entries),
        "the sweep count is what it removed, not what it looked at: {repaired}"
    );
    assert_eq!(repaired["total_entries"], json!(total - doc_a_entries));
    // The document row itself is still there — only its chunks were dropped — so
    // the rebuild lists it and re-extracts nothing from it.
    assert_eq!(repaired["document_count"], json!(2));
    let doc_a_again = repaired["documents"]
        .as_array()
        .expect("documents")
        .iter()
        .find(|document| document["doc_id"] == json!("doc-a"))
        .expect("doc-a row");
    assert_eq!(doc_a_again["inserted"], json!(0));
    for entry in recipe::list_contract(&conn, "p1", &ContractFilter::default()).expect("entries") {
        assert_eq!(
            entry.source_doc_id, "doc-b",
            "an entry of a document with no chunks survived the rebuild"
        );
    }

    // Nothing left to sweep, so a second rebuild says zero rather than repeating
    // the previous count.
    assert_eq!(
        rebuild_payload(&conn, "p1").expect("third rebuild")["pruned"],
        json!(0)
    );
}

#[test]
fn a_rebuild_that_fails_halfway_leaves_the_previous_book_intact() {
    let conn = memory_db();
    save_document(
        &conn,
        "doc-a",
        "接口.docx",
        &chunks("接口", INTERFACE_TABLE),
    );
    save_document(&conn, "doc-b", "定时.docx", &chunks("定时", PROSE));
    rebuild_payload(&conn, "p1").expect("first rebuild");
    let before = recipe::list_contract(&conn, "p1", &ContractFilter::default()).expect("entries");
    assert!(before.len() >= 2);

    // The whole rebuild is one transaction: refusing an insert must undo the
    // deletes that came before it, for every document, not just the failing one.
    conn.execute_batch(
        "CREATE TRIGGER refuse_entry_insert BEFORE INSERT ON kb_contract_entries \
         BEGIN SELECT RAISE(ABORT, 'refused by test'); END;",
    )
    .expect("trigger");
    assert!(rebuild_payload(&conn, "p1").is_err());

    let after = recipe::list_contract(&conn, "p1", &ContractFilter::default()).expect("entries");
    let names_before: Vec<(String, String, i64)> = before
        .iter()
        .map(|entry| {
            (
                entry.kind.as_str().to_string(),
                entry.name.clone(),
                entry.id,
            )
        })
        .collect();
    let names_after: Vec<(String, String, i64)> = after
        .iter()
        .map(|entry| {
            (
                entry.kind.as_str().to_string(),
                entry.name.clone(),
                entry.id,
            )
        })
        .collect();
    assert_eq!(
        names_before, names_after,
        "a failed rebuild must not leave the book empty or half-written"
    );
}

/// The locator library's read shape: a browse list for the workbench and a
/// single verified ref for a script author to reuse. The reuse lookup ignores
/// volatile query/fragment parts of the target URL, exactly as recording does.
#[test]
fn locator_payload_lists_and_reuses_verified_refs() {
    let conn = memory_db();
    recipe_locators::ensure(&conn).expect("locator table");
    recipe_locators::record_verified(
        &conn,
        "p1",
        "http://hmi.local/login",
        "login submit",
        "click",
        "@e7",
    )
    .expect("record");

    let browse = locators_payload(&conn, "p1", "", "", "").expect("browse");
    assert_eq!(browse["total"], json!(1));
    assert_eq!(browse["locators"][0]["ref"], json!("@e7"));

    // A repair script asks "what ref is the login submit on this page?" — with
    // a fresh session token in the URL. The verified ref comes back.
    let reuse = locators_payload(
        &conn,
        "p1",
        "http://hmi.local/login?token=fresh",
        "login submit",
        "click",
    )
    .expect("reuse");
    assert_eq!(reuse["verified"]["ref"], json!("@e7"));
    assert_eq!(reuse["page_key"], json!("http://hmi.local/login"));

    let missing = locators_payload(
        &conn,
        "p1",
        "http://hmi.local/login",
        "unknown control",
        "click",
    )
    .expect("missing");
    assert!(
        missing["verified"].is_null(),
        "no invented ref for an unseen control"
    );
}
