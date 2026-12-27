//! What the knowledge routes do to a stored document, asserted through the
//! handlers rather than through the helpers they call.

use super::*;
use crate::knowledge::recipe::{self, ContractFilter, ContractKind};

fn memory_project() -> ProjectContext {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("project schema");
    store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    ProjectContext {
        dir: PathBuf::from("."),
        conn,
    }
}

const BODY: &str = "\
## 接口说明

| 参数名 | 类型 | 取值范围 | 说明 |
| --- | --- | --- | --- |
| timeout_ms | int | 1~5000 | 应答超时，默认 500 |

DID 0xF190 读取 VIN，返回 17 字节 ASCII。
";

fn store(context: &ProjectContext, sha: &str) -> Value {
    store_text(
        context,
        "p1",
        StoreText {
            title: "需求",
            body: BODY,
            module: "",
            tags: &[],
            chunk_chars: DEFAULT_CHUNK_CHARS,
            filename: "需求.docx",
            stored_path: "",
            file_format: "docx",
            size: BODY.len() as i64,
            doc_id: "doc-import",
            sha256: sha,
        },
    )
    .expect("store text")
}

#[test]
fn importing_a_document_fills_its_contract_entries() {
    let context = memory_project();
    let stored = store(&context, "sha-1");
    assert_eq!(stored["skipped"], json!(false));

    let entries =
        recipe::list_contract(&context.conn, "p1", &ContractFilter::default()).expect("entries");
    assert!(
        !entries.is_empty(),
        "the import path must feed the recipe book, not just the chunks: {stored}"
    );
    assert!(
        entries.iter().any(|entry| entry.kind == ContractKind::Param
            && entry.name == "timeout_ms"
            && entry.params[0]["range"] == json!("1~5000")),
        "the table row survives as a spanned entry: {entries:?}"
    );
    assert!(
        entries.iter().any(|entry| entry.did == "0xf190"),
        "the DID in prose is an entry too: {entries:?}"
    );

    // Every entry points into this document's own chunk text.
    for entry in &entries {
        assert_eq!(entry.source_doc_id, "doc-import");
        assert!(entry.char_end > entry.char_start);
    }

    // A second upload of the same bytes is a skip, and it rebuilds the same
    // entries — the repair path for a document imported before this wiring
    // existed. Rows are rewritten (new ids), so the invariant is the content:
    // one row per (kind, name) at the same span, nothing duplicated.
    let before: Vec<(String, String, i64, i64)> = entries
        .iter()
        .map(|e| {
            (
                e.kind.as_str().to_string(),
                e.name.clone(),
                e.char_start,
                e.char_end,
            )
        })
        .collect();
    let again = store(&context, "sha-1");
    assert_eq!(again["skipped"], json!(true));
    let after: Vec<(String, String, i64, i64)> =
        recipe::list_contract(&context.conn, "p1", &ContractFilter::default())
            .expect("entries")
            .iter()
            .map(|e| {
                (
                    e.kind.as_str().to_string(),
                    e.name.clone(),
                    e.char_start,
                    e.char_end,
                )
            })
            .collect();
    assert_eq!(before, after, "a skipped import must not disturb the book");
}

fn store_as(context: &ProjectContext, doc_id: &str, filename: &str, sha: &str, body: &str) {
    store_text(
        context,
        "p1",
        StoreText {
            title: "需求",
            body,
            module: "",
            tags: &[],
            chunk_chars: DEFAULT_CHUNK_CHARS,
            filename,
            stored_path: "",
            file_format: "docx",
            size: body.len() as i64,
            doc_id,
            sha256: sha,
        },
    )
    .expect("store text");
}

#[test]
fn reimporting_a_revised_file_replaces_the_copy_with_its_name() {
    let context = memory_project();
    store_as(&context, "doc-old", "需求.docx", "sha-old", BODY);
    store_as(&context, "doc-other", "其他.docx", "sha-other", BODY);
    assert_eq!(
        store::list_documents(&context.conn, "p1")
            .expect("list")
            .len(),
        2
    );

    // Same name, different bytes — what a user uploads after editing the file.
    let revised = format!("{BODY}\nDID 0xF187 读取零件号，返回 12 字节。\n");
    store_as(&context, "doc-new", "需求.docx", "sha-new", &revised);

    // One document per name, and it is the new one: the old copy is gone, not
    // sitting beside it. This is the coexistence a rebuild could not fix.
    let documents = store::list_documents(&context.conn, "p1").expect("list");
    let names: Vec<&str> = documents
        .iter()
        .filter_map(|document| document["filename"].as_str())
        .collect();
    assert_eq!(names.len(), 2, "{documents:?}");
    assert!(names.contains(&"需求.docx"));
    assert!(
        documents
            .iter()
            .any(|document| document["doc_id"] == json!("doc-new")),
        "{documents:?}"
    );
    assert!(
        !documents
            .iter()
            .any(|document| document["doc_id"] == json!("doc-old")),
        "the replaced copy must not survive: {documents:?}"
    );

    // The contract holds no row of the old document — not even a stale one
    // that merely lost its place in the list.
    let stale: i64 = context
        .conn
        .query_row(
            "SELECT COUNT(*) FROM kb_contract_entries WHERE source_doc_id = 'doc-old'",
            [],
            |row| row.get(0),
        )
        .expect("count stale");
    assert_eq!(stale, 0);

    let entries =
        recipe::list_contract(&context.conn, "p1", &ContractFilter::default()).expect("entries");
    assert!(
        entries.iter().any(|entry| entry.did == "0xf187"),
        "the revised text is in the book: {entries:?}"
    );
    for entry in &entries {
        assert!(
            entry.source_doc_id == "doc-new" || entry.source_doc_id == "doc-other",
            "entry from a document that is gone: {entry:?}"
        );
        // Every span still quotes the text of the document it names.
        let text = if entry.source_doc_id == "doc-new" {
            &revised
        } else {
            BODY
        };
        let quoted: String = text
            .chars()
            .skip(entry.char_start as usize)
            .take((entry.char_end - entry.char_start) as usize)
            .collect();
        assert!(!quoted.trim().is_empty(), "span quotes nothing: {entry:?}");
    }
}

#[test]
fn a_revision_that_fails_to_store_keeps_the_version_it_replaces() {
    // The import used to delete the old copy *before* writing the new one, so a
    // failure in between lost both. The delete now runs after the store, and
    // this test makes the store fail with an old copy present: the old copy must
    // still be there afterwards.
    let context = memory_project();
    store_as(&context, "doc-old", "需求.docx", "sha-old", BODY);
    context
        .conn
        .execute_batch(
            "CREATE TRIGGER refuse_new_document BEFORE INSERT ON knowledge_docs \
                 WHEN NEW.id = 'doc-new' BEGIN SELECT RAISE(ABORT, 'refused by test'); END;",
        )
        .expect("trigger");

    let revised = format!("{BODY}\nDID 0xF187 读取零件号。\n");
    let failed = store_text(
        &context,
        "p1",
        StoreText {
            title: "需求",
            body: &revised,
            module: "",
            tags: &[],
            chunk_chars: DEFAULT_CHUNK_CHARS,
            filename: "需求.docx",
            stored_path: "",
            file_format: "docx",
            size: revised.len() as i64,
            doc_id: "doc-new",
            sha256: "sha-new",
        },
    );
    assert!(failed.is_err(), "the failed import must report the failure");

    let documents = store::list_documents(&context.conn, "p1").expect("list");
    assert_eq!(documents.len(), 1, "{documents:?}");
    assert_eq!(
        documents[0]["doc_id"],
        json!("doc-old"),
        "the version the user had must survive a failed revision: {documents:?}"
    );
}

#[test]
fn a_different_name_with_the_same_body_is_a_second_document() {
    // The replacement rule keys on the file name only: two documents that
    // differ in name but not content are two documents, and neither import
    // removes the other.
    let context = memory_project();
    store_as(&context, "doc-a", "甲.docx", "sha-1", BODY);
    store_as(&context, "doc-b", "乙.docx", "sha-2", BODY);
    let documents = store::list_documents(&context.conn, "p1").expect("list");
    assert_eq!(documents.len(), 2, "{documents:?}");
}

/// The upload handlers hand the whole import to `spawn_blocking`. Calling the
/// handler on a live runtime proves the response the workbench renders survives
/// that move: the summary still names the title and its chunk count, and the
/// second upload of the same text is still reported as a skip.
#[tokio::test]
async fn a_text_upload_answers_the_same_after_moving_to_the_blocking_pool() {
    let dir = std::env::temp_dir().join(format!("autotest-routes-upload-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let project_dir = dir.join("proj_upload");
    std::fs::create_dir_all(&project_dir).expect("project dir");
    std::fs::write(project_dir.join("project.json"), "{}").expect("project json");

    let state = AppState::new(crate::config::Paths {
        workspace: dir.clone(),
        platform_db: dir.join("platform.db"),
        settings_file: dir.join("settings.json"),
        service_root: dir.clone(),
        port: 0,
        repo_dir: dir.join("AutoTest"),
        data_dir: dir.clone(),
        target_workspace: dir.join("AutoTest").join("autotest-data").join("projects"),
        target_platform_db: dir
            .join("AutoTest")
            .join("autotest-data")
            .join("platform.db"),
        legacy_workspace: dir.join("autotest").join("workspace").join("projects"),
        legacy_platform_db: dir.join("autotest").join("platform.db"),
        repo_ready: false,
    });
    let body = json!({ "title": "接口约定", "content": BODY });

    let upload = |body: Value| {
        let state = Arc::clone(&state);
        async move {
            upload_text(State(state), UrlPath("proj_upload".to_string()), Json(body))
                .await
                .expect("upload")
                .0
        }
    };

    let first = upload(body.clone()).await;
    assert_eq!(first["ok"], json!(true));
    let summary = first["summary"].as_str().unwrap_or_default();
    assert!(
        summary.contains("接口约定"),
        "summary names the title: {summary}"
    );
    assert_eq!(first["data"]["skipped"], json!(false));

    let again = upload(body).await;
    assert_eq!(again["data"]["skipped"], json!(true), "{again}");
    assert_eq!(
        again["data"]["doc_id"], first["data"]["doc_id"],
        "the same text resolves to the document already stored"
    );

    let _ = std::fs::remove_dir_all(&dir);
}
