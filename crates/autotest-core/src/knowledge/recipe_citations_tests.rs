//! The entry → script index, tested on an in-memory project.
//!
//! Every test here answers one question a person would ask of the wiki's citation
//! column, because the failure this unit removes is a column that is always empty:
//! can it find what a script cites, does a second save double it, does a delete
//! leave the claim behind, and does an entry nobody cites say so.

use rusqlite::Connection;

use super::recipe::{self, ContractFilter};
use super::recipe_citations::{
    delete_script_citations, mentions, panorama, prune_orphan_citations, refresh_project,
    refresh_script, scripts_for_entry, MentionBasis,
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
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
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
