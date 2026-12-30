//! The ledger's contract: a retry never double-counts, and a decision is written
//! down without the generator ever grading its own homework.

use rusqlite::Connection;

use super::agent_calls::{self, NewCall};

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(crate::schema::PROJECT_SCHEMA).unwrap();
    agent_calls::ensure(&conn).unwrap();
    conn
}

fn call<'a>(request_id: &'a str, tokens_in: i64, tokens_out: i64) -> NewCall<'a> {
    NewCall {
        request_id,
        pipeline_id: "run-1",
        stage: "cases",
        model_key: "chenxi/v4.1-flash",
        prompt_hash: "p-1",
        output_hash: "o-1",
        tokens_in,
        tokens_out,
    }
}

#[test]
fn a_retried_completion_is_one_row_and_one_charge() {
    let conn = memory_db();
    let first = agent_calls::record(&conn, &call("req-1", 120, 80)).unwrap();
    assert_eq!(first["recorded"], true);
    assert_eq!(first["duplicate"], false);

    let again = agent_calls::record(&conn, &call("req-1", 120, 80)).unwrap();
    assert_eq!(again["recorded"], false);
    assert_eq!(again["duplicate"], true);
    assert_eq!(
        again["call"]["id"], first["call"]["id"],
        "same row, not a second one"
    );

    let totals = agent_calls::list(&conn, "run-1").unwrap()["totals"].clone();
    assert_eq!(totals["calls"], 1);
    assert_eq!(totals["tokens_in"], 120);
    assert_eq!(totals["tokens_out"], 80);
}

#[test]
fn the_same_key_describing_a_different_call_is_refused() {
    let conn = memory_db();
    agent_calls::record(&conn, &call("req-2", 10, 10)).unwrap();
    let mut changed = call("req-2", 10, 10);
    changed.output_hash = "o-2";
    let error = agent_calls::record(&conn, &changed).expect_err("a reused key must be refused");
    assert_eq!(error.status, axum::http::StatusCode::CONFLICT);
    assert_eq!(
        agent_calls::list(&conn, "run-1").unwrap()["totals"]["calls"],
        1
    );
}

#[test]
fn a_call_without_an_idempotency_key_is_refused() {
    let conn = memory_db();
    let error = agent_calls::record(&conn, &call("  ", 1, 1)).expect_err("request_id is required");
    assert_eq!(error.status, axum::http::StatusCode::BAD_REQUEST);
}

#[test]
fn acceptance_is_written_later_and_only_for_its_own_run() {
    let conn = memory_db();
    let recorded = agent_calls::record(&conn, &call("req-3", 5, 5)).unwrap();
    let id = recorded["call"]["id"].as_i64().unwrap();

    let other = agent_calls::set_accepted(&conn, "run-2", id, true, "")
        .expect_err("another run cannot decide this row");
    assert_eq!(other.status, axum::http::StatusCode::NOT_FOUND);

    let updated = agent_calls::set_accepted(&conn, "run-1", id, true, "用例被采纳").unwrap();
    assert_eq!(updated["call"]["accepted"], 1);
    assert_eq!(updated["call"]["reason"], "用例被采纳");
    assert_eq!(
        agent_calls::list(&conn, "run-1").unwrap()["totals"]["accepted"],
        1
    );
}

#[test]
fn two_calls_of_one_stage_are_two_rows() {
    let conn = memory_db();
    agent_calls::record(&conn, &call("req-4", 10, 20)).unwrap();
    let mut second = call("req-5", 30, 40);
    second.prompt_hash = "p-2";
    agent_calls::record(&conn, &second).unwrap();
    let listed = agent_calls::list(&conn, "run-1").unwrap();
    assert_eq!(
        listed["calls"].as_array().unwrap().len(),
        2,
        "one row per completion"
    );
    assert_eq!(listed["totals"]["tokens_in"], 40);
}
