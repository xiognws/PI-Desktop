//! The Super-agent surface over the real RPC entry point.
//!
//! One router session receives environment events, decides what to do with them in
//! one batched model call, hands work to isolated workers, and reads their reports
//! back — all through the same JSON-RPC channel main already speaks.

use std::sync::Arc;

use agent_core::rpc::Request;
use agent_core::sidecar::{RecordingLines, Sidecar};
use agent_core::LineSink;
use serde_json::{json, Value};

mod common;

fn sidecar() -> (Arc<Sidecar>, RecordingLines) {
    let lines = RecordingLines::new();
    let sink: Arc<dyn LineSink> = Arc::new(lines.clone());
    let sidecar = Arc::new(Sidecar::with_default_gate(sink));
    common::answer_empty_history(&sidecar, &lines);
    (sidecar, lines)
}

async fn call(sidecar: &Sidecar, id: i64, method: &str, params: Value) -> Value {
    let request = Request {
        jsonrpc: "2.0".into(),
        id: Some(json!(id)),
        method: method.into(),
        params,
    };
    let line = sidecar.handle(request).await.expect("a response line");
    serde_json::from_str(&line).expect("a JSON response")
}

fn trigger(id: &str, thread: &str, text: &str) -> Value {
    json!({
        "id": id,
        "source": {"kind": "chat", "channel": "feishu:dev"},
        "threadKey": thread,
        "summary": text,
        "actor": "xiongws",
        "addressedToAgent": true,
    })
}

/// A provider that answers one router decision.
fn decision_provider(decision: Value) -> Value {
    json!({
        "kind": "scripted",
        "text": serde_json::to_string(&json!({ "decisions": [decision] })).unwrap(),
    })
}

#[tokio::test]
async fn an_event_is_queued_and_a_decision_starts_a_worker_on_its_thread() {
    let (sidecar, _) = sidecar();
    let configured = call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "router-1", "maxWorkers": 2}),
    )
    .await;
    assert_eq!(configured["result"]["superagent"]["liveWorkers"], 0);

    let queued = call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "router-1", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;
    assert_eq!(queued["result"]["outcome"]["route"], "queued");

    let pumped = call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "router-1",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "fix-ci", "mission": "make main green"},
                "reason": "nobody owns it",
            })),
        }),
    )
    .await;
    assert_eq!(pumped["result"]["batch"], 1);
    assert_eq!(pumped["result"]["dispatched"].as_array().unwrap().len(), 1);
    assert_eq!(pumped["result"]["dispatched"][0][1], "fix-ci");

    let status = call(
        &sidecar,
        4,
        "superagent.status",
        json!({"sessionId": "router-1"}),
    )
    .await;
    assert_eq!(status["result"]["superagent"]["liveWorkers"], 1);
    assert_eq!(
        status["result"]["superagent"]["workers"][0]["name"],
        "fix-ci"
    );
    assert_eq!(
        status["result"]["superagent"]["workers"][0]["status"],
        "running"
    );

    let threads = call(
        &sidecar,
        5,
        "superagent.threads",
        json!({"sessionId": "router-1"}),
    )
    .await;
    assert_eq!(threads["result"]["threads"][0]["key"], "pr-12");
    assert_eq!(threads["result"]["threads"][0]["worker"], "worker-1");
    assert_eq!(threads["result"]["threads"][0]["status"], "working");
}

#[tokio::test]
async fn a_snapshot_restores_the_queue_and_a_replay_is_still_a_duplicate() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "router-1", "maxWorkers": 2}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "router-1", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;

    let state = call(
        &sidecar,
        3,
        "superagent.state",
        json!({"sessionId": "router-1"}),
    )
    .await;
    let snapshot = state["result"]["state"].clone();
    assert_eq!(snapshot["format"], 1);
    assert_eq!(snapshot["queue"]["pending"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["routerSession"], "router-1");

    // The next process: same router session, configured with the document. This is
    // the restart path — `configure` builds a fresh supervisor, so whatever the
    // status says afterwards came out of the snapshot.
    let restored = call(
        &sidecar,
        4,
        "superagent.configure",
        json!({"sessionId": "router-1", "maxWorkers": 2, "restore": snapshot}),
    )
    .await;
    assert_eq!(restored["result"]["restored"]["queued"], 1);
    assert_eq!(restored["result"]["superagent"]["pending"], 1);

    // The queued event survived, and replaying it is still a duplicate rather
    // than second work.
    let replay = call(
        &sidecar,
        5,
        "superagent.trigger",
        json!({"sessionId": "router-1", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;
    assert_eq!(replay["result"]["outcome"]["route"], "dropped");
    assert!(replay["result"]["outcome"]["reason"]
        .as_str()
        .unwrap()
        .contains("replay"));
}

#[tokio::test]
async fn a_restore_from_an_unknown_format_is_refused_over_rpc() {
    let (sidecar, _) = sidecar();
    let refused = call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "router-1", "restore": {"format": 99, "routerSession": "router-1"}}),
    )
    .await;
    assert!(
        refused["error"].is_object(),
        "an unknown format must be an error, got {refused}"
    );
    // The reason may travel in the message or in the error's data, so the whole
    // answer is the thing to read.
    let text = refused.to_string();
    assert!(
        text.contains("format"),
        "the refusal must name the format: {text}"
    );
}

#[tokio::test]
async fn a_second_event_on_an_owned_thread_skips_the_router() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-12", "first")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "fix-ci", "mission": "make it green"},
            })),
        }),
    )
    .await;

    let delivered = call(
        &sidecar,
        4,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-2", "pr-12", "review comment")}),
    )
    .await;
    assert_eq!(delivered["result"]["outcome"]["route"], "delivered");
    assert_eq!(delivered["result"]["outcome"]["workerId"], "worker-1");

    // Nothing reached the router queue, so the next pump decides nothing and makes
    // no provider request at all.
    let pumped = call(
        &sidecar,
        5,
        "superagent.pump",
        json!({"sessionId": "r", "driveWorkers": false, "provider": decision_provider(json!({"triggerIds": [], "action": "ignore"}))}),
    )
    .await;
    assert_eq!(pumped["result"]["batch"], 0);
}

#[tokio::test]
async fn an_unaddressed_event_is_dropped_and_a_rule_can_record_it() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    let unaddressed = call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({
            "sessionId": "r",
            "trigger": {
                "id": "m-9",
                "source": {"kind": "chat", "channel": "feishu:dev"},
                "threadKey": "pr-3",
                "summary": "anyone around?",
            }
        }),
    )
    .await;
    assert_eq!(unaddressed["result"]["outcome"]["route"], "dropped");
    assert!(unaddressed["result"]["outcome"]["reason"]
        .as_str()
        .unwrap()
        .contains("nobody addressed"));

    call(
        &sidecar,
        3,
        "superagent.configure",
        json!({
            "sessionId": "r2",
            "policy": {"autonomy": "record_only", "rules": ["pr-*"]},
        }),
    )
    .await;
    let recorded = call(
        &sidecar,
        4,
        "superagent.trigger",
        json!({
            "sessionId": "r2",
            "trigger": {
                "id": "m-10",
                "source": {"kind": "chat", "channel": "feishu:dev"},
                "threadKey": "pr-4",
                "summary": "the pipeline is red again",
            }
        }),
    )
    .await;
    assert_eq!(recorded["result"]["outcome"]["route"], "recorded");
}

#[tokio::test]
async fn a_worker_report_lands_in_the_router_inbox_and_the_chain_recalls_it() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "fix-ci", "mission": "make it green"},
            })),
        }),
    )
    .await;

    let reported = call(
        &sidecar,
        4,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": "worker-1",
            "status": "settled",
            "text": "the flake was a stale fixture; fixed in tests/ci.rs:40",
        }),
    )
    .await;
    assert_eq!(reported["result"]["accepted"], true);
    assert_eq!(reported["result"]["reportsPending"], 1);
    assert!(reported["result"]["report"]["text"]
        .as_str()
        .unwrap()
        .contains("tests/ci.rs:40"));

    // The thread keeps its owner, so the next event on it continues in that worker.
    let threads = call(&sidecar, 5, "superagent.threads", json!({"sessionId": "r"})).await;
    assert_eq!(threads["result"]["threads"][0]["status"], "waiting");
    assert_eq!(threads["result"]["threads"][0]["worker"], "worker-1");

    let recalled = call(
        &sidecar,
        6,
        "superagent.recall",
        json!({"sessionId": "r", "id": "trigger:feishu:dev#m-1"}),
    )
    .await;
    assert!(recalled["result"]["recalled"]
        .as_str()
        .unwrap()
        .contains("the build is red"));
    let chained = call(
        &sidecar,
        7,
        "superagent.recall",
        json!({"sessionId": "r", "id": "report:worker-1"}),
    )
    .await;
    assert!(chained["result"]["recalled"]
        .as_str()
        .unwrap()
        .contains("tests/ci.rs:40"));

    let miss = call(
        &sidecar,
        8,
        "superagent.recall",
        json!({"sessionId": "r", "id": "trigger:nope"}),
    )
    .await;
    assert_eq!(miss["error"]["code"], -32000);
    assert_eq!(miss["error"]["data"]["errorCode"], "RECALL_MISS");
    assert!(miss["error"]["message"]
        .as_str()
        .unwrap()
        .contains("Retry with an id"));
}

#[tokio::test]
async fn stopping_a_worker_releases_the_thread_and_the_watchdog_sees_a_failed_one() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-12", "red")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "fix-ci", "mission": "make it green"},
            })),
        }),
    )
    .await;

    let stopped = call(
        &sidecar,
        4,
        "superagent.workerStop",
        json!({"sessionId": "r", "workerId": "worker-1"}),
    )
    .await;
    assert_eq!(stopped["result"]["stopped"], true);

    let threads = call(&sidecar, 5, "superagent.threads", json!({"sessionId": "r"})).await;
    assert_eq!(threads["result"]["threads"][0]["worker"], Value::Null);
    assert_eq!(threads["result"]["threads"][0]["status"], "open");

    // A failed worker, on a new thread, is what the watchdog exists to find.
    call(
        &sidecar,
        6,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-2", "pr-13", "also red")}),
    )
    .await;
    call(
        &sidecar,
        7,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-2"],
                "action": "dispatch",
                "worker": {"name": "fix-again", "mission": "make it green"},
            })),
        }),
    )
    .await;
    call(
        &sidecar,
        8,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": "worker-2",
            "status": "failed",
            "text": "the toolchain is missing",
        }),
    )
    .await;
    let watchdog = call(
        &sidecar,
        9,
        "superagent.watchdog",
        json!({"sessionId": "r"}),
    )
    .await;
    let interventions = watchdog["result"]["interventions"].as_array().unwrap();
    assert_eq!(interventions.len(), 1);
    assert_eq!(interventions[0]["kind"], "recover");
    assert_eq!(interventions[0]["workerId"], "worker-2");
    assert_eq!(interventions[0]["applied"], "reported_to_router");
}

/// A provider that answers several router decisions in one batch.
fn decision_list_provider(decisions: Vec<Value>) -> Value {
    json!({
        "kind": "scripted",
        "text": serde_json::to_string(&json!({ "decisions": decisions })).unwrap(),
    })
}

fn item_for<'a>(items: &'a Value, thread: &str) -> &'a Value {
    items
        .as_array()
        .expect("items is a list")
        .iter()
        .find(|item| item["threadKey"] == json!(thread))
        .unwrap_or_else(|| panic!("no item for {thread}: {items}"))
}

#[tokio::test]
async fn two_items_run_side_by_side_and_each_carries_a_stage_and_a_report() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r", "maxWorkers": 2}),
    )
    .await;
    for (index, thread) in ["pr-1", "pr-2"].iter().enumerate() {
        let id = format!("m-{index}");
        call(
            &sidecar,
            10 + index as i64,
            "superagent.trigger",
            json!({"sessionId": "r", "trigger": trigger(&id, thread, &format!("work on {thread}"))}),
        )
        .await;
    }

    let pumped = call(
        &sidecar,
        20,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_list_provider(vec![
                json!({
                    "triggerIds": ["feishu:dev#m-0"],
                    "action": "dispatch",
                    "worker": {"name": "fix-one", "mission": "fix pr-1"},
                }),
                json!({
                    "triggerIds": ["feishu:dev#m-1"],
                    "action": "dispatch",
                    "worker": {"name": "fix-two", "mission": "fix pr-2"},
                }),
            ]),
        }),
    )
    .await;
    assert_eq!(pumped["result"]["dispatched"].as_array().unwrap().len(), 2);

    // Two items, two workers, both working: one item per thread is the whole point
    // of the acceptance criterion — neither waited for the other.
    let listed = call(&sidecar, 21, "superagent.items", json!({"sessionId": "r"})).await;
    let items = &listed["result"]["items"];
    assert_eq!(items.as_array().unwrap().len(), 2);
    // Dispatched with the driver off: each worker holds its event but no turn has
    // been claimed, which the table calls queued rather than working.
    assert_eq!(item_for(items, "pr-1")["stage"], "queued");
    assert_eq!(item_for(items, "pr-2")["stage"], "queued");
    assert_eq!(item_for(items, "pr-1")["title"], "work on pr-1");
    assert_ne!(
        item_for(items, "pr-1")["workerId"],
        item_for(items, "pr-2")["workerId"]
    );

    // One report makes its own item wait on a person; the other keeps working.
    call(
        &sidecar,
        22,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": item_for(items, "pr-1")["workerId"],
            "status": "settled",
            "text": "pr-1 is green",
        }),
    )
    .await;
    let listed = call(&sidecar, 23, "superagent.items", json!({"sessionId": "r"})).await;
    let items = &listed["result"]["items"];
    assert_eq!(item_for(items, "pr-1")["stage"], "awaiting_review");
    assert_eq!(item_for(items, "pr-1")["report"]["text"], "pr-1 is green");
    // The other item was untouched by that report: one item's review does not
    // change another item's stage.
    assert_eq!(item_for(items, "pr-2")["stage"], "queued");

    // A failure is the other person-facing row, and it names the report that
    // produced it.
    call(
        &sidecar,
        24,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": item_for(items, "pr-2")["workerId"],
            "status": "failed",
            "text": "the dependency would not resolve",
        }),
    )
    .await;
    let listed = call(&sidecar, 25, "superagent.items", json!({"sessionId": "r"})).await;
    assert_eq!(
        item_for(&listed["result"]["items"], "pr-2")["stage"],
        "failed"
    );
}

#[tokio::test]
async fn stopping_an_item_revokes_it_and_the_next_event_opens_a_new_item() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r", "maxWorkers": 2}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-9", "start work")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "fix", "mission": "fix it"},
            })),
        }),
    )
    .await;

    let stopped = call(
        &sidecar,
        4,
        "superagent.itemStop",
        json!({"sessionId": "r", "itemId": "item-1", "reason": "not what I wanted"}),
    )
    .await;
    assert_eq!(stopped["result"]["stopped"], true);
    assert_eq!(stopped["result"]["workerId"], "worker-1");

    let listed = call(&sidecar, 5, "superagent.items", json!({"sessionId": "r"})).await;
    let item = item_for(&listed["result"]["items"], "pr-9");
    assert_eq!(item["stage"], "stopped");
    assert_eq!(item["stopReason"], "not what I wanted");

    // The stopped item's worker is gone, so a later event is not delivered to it:
    // it goes back through the router.
    let again = call(
        &sidecar,
        6,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-2", "pr-9", "do it my way instead")}),
    )
    .await;
    assert_eq!(again["result"]["outcome"]["route"], "queued");

    // Dispatching it opens a new item: the stopped record stays as history, and the
    // new work gets its own stop button.
    call(
        &sidecar,
        7,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-2"],
                "action": "dispatch",
                "worker": {"name": "fix-again", "mission": "do it their way"},
            })),
        }),
    )
    .await;
    let listed = call(&sidecar, 8, "superagent.items", json!({"sessionId": "r"})).await;
    let items = listed["result"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    let open: Vec<&Value> = items
        .iter()
        .filter(|item| item["stage"] != "stopped")
        .collect();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0]["stage"], "queued");
    assert_ne!(open[0]["id"], "item-1");
}

#[tokio::test]
async fn an_item_survives_a_restart_with_its_report() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r", "maxWorkers": 2}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-4", "review the patch")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "reviewer", "mission": "review it"},
            })),
        }),
    )
    .await;
    call(
        &sidecar,
        4,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": "worker-1",
            "status": "settled",
            "text": "ready for your review",
        }),
    )
    .await;

    let state = call(&sidecar, 5, "superagent.state", json!({"sessionId": "r"})).await;
    let snapshot = state["result"]["state"].clone();
    assert_eq!(snapshot["items"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["items"][0]["id"], "item-1");

    // The next process restores the document: the card still says what it said,
    // with the stage derived again rather than stored.
    let restored = call(
        &sidecar,
        6,
        "superagent.configure",
        json!({"sessionId": "r", "maxWorkers": 2, "restore": snapshot}),
    )
    .await;
    assert_eq!(restored["result"]["restored"]["queued"], 0);
    let listed = call(&sidecar, 7, "superagent.items", json!({"sessionId": "r"})).await;
    let item = item_for(&listed["result"]["items"], "pr-4");
    assert_eq!(item["id"], "item-1");
    assert_eq!(item["stage"], "awaiting_review");
    assert_eq!(item["report"]["text"], "ready for your review");
    assert_eq!(item["events"], 1);
}

/// An event nobody typed: the app produced it, like a scheduled check does.
///
/// The id carries a `:` on purpose — the kernel keeps an explicit id that has one and
/// derives `channel#id` for the ids that do not, so a test that has to name the
/// trigger in a decision writes the form that survives.
fn self_produced(id: &str, thread: &str, summary: &str) -> Value {
    json!({
        "id": id,
        "source": {"kind": "calendar", "channel": "internal:scheduler"},
        "threadKey": thread,
        "summary": summary,
        "addressedToAgent": false,
    })
}

#[tokio::test]
async fn a_self_produced_event_on_a_rule_starts_work_and_the_worker_names_the_rule() {
    let (sidecar, _) = sidecar();
    // `active`: a written rule may act on its own. Nothing here is addressed to the
    // agent, and no person is present — this is the P3 acceptance path.
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({
            "sessionId": "r",
            "maxWorkers": 2,
            "policy": {"autonomy": "rule_allowlist", "rules": ["internal:ci-*"]},
        }),
    )
    .await;
    let queued = call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({
            "sessionId": "r",
            "trigger": self_produced("automation:nightly-1", "internal:ci-nightly", "the nightly check failed"),
        }),
    )
    .await;
    assert_eq!(queued["result"]["outcome"]["route"], "queued");

    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["automation:nightly-1"],
                "action": "dispatch",
                "worker": {"name": "nightly-fix", "mission": "make the nightly check pass"},
                "reason": "the rule covers this thread",
            })),
        }),
    )
    .await;

    let status = call(&sidecar, 4, "superagent.status", json!({"sessionId": "r"})).await;
    let worker = &status["result"]["superagent"]["workers"][0];
    assert_eq!(worker["name"], "nightly-fix");
    assert_eq!(
        worker["provisional"], true,
        "a rule started this, not a person"
    );
    assert_eq!(
        worker["rule"], "internal:ci-*",
        "the decision has to name what allowed it"
    );

    // The work shows up as an item, which is what a person reads.
    let items = call(&sidecar, 5, "superagent.items", json!({"sessionId": "r"})).await;
    let item = item_for(&items["result"]["items"], "internal:ci-nightly");
    assert_eq!(item["title"], "the nightly check failed");
    assert_eq!(item["stage"], "queued");
    assert_eq!(
        item["rule"], "internal:ci-*",
        "the card can say which rule started this"
    );
}

#[tokio::test]
async fn the_same_event_in_record_only_names_its_rule_and_starts_nothing() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({
            "sessionId": "r",
            "maxWorkers": 2,
            "policy": {"autonomy": "record_only", "rules": ["internal:ci-*"]},
        }),
    )
    .await;
    let outcome = call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({
            "sessionId": "r",
            "trigger": self_produced("automation:nightly-1", "internal:ci-nightly", "the nightly check failed"),
        }),
    )
    .await;
    assert_eq!(outcome["result"]["outcome"]["route"], "recorded");

    // Nothing was dispatched, and no toggle turned it into a token spend.
    let status = call(&sidecar, 3, "superagent.status", json!({"sessionId": "r"})).await;
    assert_eq!(status["result"]["superagent"]["liveWorkers"], 0);
    assert_eq!(status["result"]["superagent"]["pending"], 0);

    // The would-have-done record names the rule, so calibrating the rules is a
    // matter of reading them. `status` carries the count; the actions themselves are
    // in the supervisor state document.
    assert_eq!(status["result"]["superagent"]["recorded"], 1);
    let state = call(&sidecar, 4, "superagent.state", json!({"sessionId": "r"})).await;
    let actions = state["result"]["state"]["recorded"]
        .as_array()
        .expect("the record is part of the supervisor state");
    assert_eq!(actions.len(), 1);
    assert_eq!(actions[0]["rule"], "internal:ci-*");
    assert_eq!(actions[0]["threadKey"], "internal:ci-nightly");
    assert!(actions[0]["reason"]
        .as_str()
        .unwrap()
        .contains("only records"));
}

#[tokio::test]
async fn a_tightened_policy_leaves_the_running_item_alone_and_refuses_the_next_event() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({
            "sessionId": "r",
            "maxWorkers": 2,
            "policy": {"autonomy": "rule_allowlist", "rules": ["t-*"]},
        }),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "t-1", "start work")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "worker", "mission": "work"},
            })),
        }),
    )
    .await;

    // The person takes the rule away while the item is running.
    let changed = call(
        &sidecar,
        4,
        "superagent.policy",
        json!({
            "sessionId": "r",
            "policy": {"autonomy": "rule_allowlist", "rules": []},
        }),
    )
    .await;
    assert_eq!(changed["result"]["policy"]["rules"], json!([]));
    assert_eq!(changed["result"]["previous"]["rules"], json!(["t-*"]));
    assert_eq!(
        changed["result"]["liveWorkers"], 1,
        "changing the policy does not kill work already in flight"
    );

    // The item finishes normally under the policy it started with.
    call(
        &sidecar,
        5,
        "superagent.report",
        json!({"sessionId": "r", "workerId": "worker-1", "status": "settled", "text": "done"}),
    )
    .await;
    let items = call(&sidecar, 6, "superagent.items", json!({"sessionId": "r"})).await;
    assert_eq!(
        item_for(&items["result"]["items"], "t-1")["stage"],
        "awaiting_review"
    );

    // A later event nobody addressed would resume that item; with the rule gone it is
    // refused instead of quietly waking the worker back up. The `trigger` helper's
    // chat event is addressed, which is the case that must still work below.
    let again = call(
        &sidecar,
        7,
        "superagent.trigger",
        json!({
            "sessionId": "r",
            "trigger": json!({
                "id": "automation:revoke-1",
                "source": {"kind": "calendar", "channel": "internal:scheduled"},
                "threadKey": "t-1",
                "summary": "carry on",
                "addressedToAgent": false,
            }),
        }),
    )
    .await;
    assert_eq!(again["result"]["outcome"]["route"], "dropped");
    assert!(again["result"]["outcome"]["reason"]
        .as_str()
        .unwrap()
        .contains("no written rule covers this thread any more"));

    // An addressed event still works: the person asking is never blocked by policy.
    let addressed = call(
        &sidecar,
        8,
        "superagent.trigger",
        json!({
            "sessionId": "r",
            "trigger": json!({
                "id": "m-3",
                "source": {"kind": "chat", "channel": "feishu:dev"},
                "threadKey": "t-1",
                "summary": "please carry on",
                "addressedToAgent": true,
            }),
        }),
    )
    .await;
    assert_eq!(addressed["result"]["outcome"]["route"], "delivered");
}

#[tokio::test]
async fn the_policy_in_force_is_readable_and_a_bad_autonomy_falls_back() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({
            "sessionId": "r",
            "policy": {"autonomy": "rule_allowlist", "rules": ["desktop:*"], "actors": ["xiongws"]},
        }),
    )
    .await;
    let changed = call(
        &sidecar,
        2,
        "superagent.policy",
        json!({
            "sessionId": "r",
            "policy": {"autonomy": "nonsense", "rules": ["a", "b"]},
            "maxWorkers": 6,
        }),
    )
    .await;
    assert_eq!(changed["result"]["policy"]["autonomy"], "addressed_only");
    assert_eq!(
        changed["result"]["maxWorkers"], 6,
        "the ceiling changes in the same call, without replacing the supervisor"
    );
    assert_eq!(changed["result"]["policy"]["rules"], json!(["a", "b"]));
    assert_eq!(
        changed["result"]["previous"]["actors"],
        json!(["xiongws"]),
        "the previous policy is reported so a caller can say what changed"
    );
}

#[tokio::test]
async fn a_watchdog_verdict_reaches_the_inbox_instead_of_dying_in_a_log() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r", "maxWorkers": 2}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "t-9", "start work")}),
    )
    .await;
    call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "driveWorkers": false,
            "provider": decision_provider(json!({
                "triggerIds": ["feishu:dev#m-1"],
                "action": "dispatch",
                "worker": {"name": "slow-one", "mission": "work"},
            })),
        }),
    )
    .await;
    // A worker that ends in an error is what the program side can decide without a
    // model: it asks the router for a replacement.
    call(
        &sidecar,
        4,
        "superagent.report",
        json!({
            "sessionId": "r",
            "workerId": "worker-1",
            "status": "failed",
            "text": "the dependency would not resolve",
        }),
    )
    .await;

    let pass = call(
        &sidecar,
        5,
        "superagent.watchdog",
        json!({"sessionId": "r"}),
    )
    .await;
    let interventions = pass["result"]["interventions"].as_array().unwrap();
    assert_eq!(interventions.len(), 1);
    assert_eq!(interventions[0]["kind"], "recover");
    assert_eq!(interventions[0]["workerId"], "worker-1");
    assert_eq!(
        pass["result"]["notices"], 1,
        "an applied verdict is a notice, not a silent entry in a log"
    );

    // The notice is in the router's inbox, which is the only path this module has to
    // a person: the next answer is built from it.
    let state = call(&sidecar, 6, "superagent.state", json!({"sessionId": "r"})).await;
    let reports = state["result"]["state"]["reports"].as_array().unwrap();
    let notice = reports
        .iter()
        .find(|report| {
            report["workerId"]
                .as_str()
                .map(|id| id.starts_with("watchdog:"))
                .unwrap_or(false)
        })
        .expect("the watchdog left a notice in the inbox");
    let text = notice["text"].as_str().unwrap();
    assert!(text.contains("slow-one"), "{text}");
    assert!(text.contains("the dependency would not resolve"), "{text}");
}

#[tokio::test]
async fn a_background_run_starts_at_once_and_its_result_becomes_an_event() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    let started = call(
        &sidecar,
        2,
        "superagent.asyncStart",
        json!({
            "sessionId": "r",
            "threadKey": "pr-12",
            "label": "cargo test",
            "prompt": "run the suite and say what failed",
            "provider": {"kind": "scripted", "text": "the suite passed"},
        }),
    )
    .await;
    assert_eq!(started["result"]["task"]["label"], "cargo test");
    assert_eq!(started["result"]["task"]["threadKey"], "pr-12");

    // The result arrives as a trigger on the thread, so it lands in the router's
    // queue exactly like an environment event.
    let mut pending = 0;
    for _ in 0..200 {
        let listed = call(
            &sidecar,
            3,
            "superagent.asyncList",
            json!({"sessionId": "r"}),
        )
        .await;
        let tasks = listed["result"]["tasks"].as_array().unwrap();
        assert_eq!(
            tasks.len(),
            1,
            "the task is remembered while it runs and after"
        );
        if listed["result"]["running"] == 0 {
            let status = call(&sidecar, 4, "superagent.status", json!({"sessionId": "r"})).await;
            pending = status["result"]["superagent"]["pending"]
                .as_u64()
                .unwrap_or(0);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(pending, 1, "the background result is queued for a decision");
}

#[tokio::test]
async fn a_background_run_can_be_stopped_before_it_answers() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    // A provider with no scripted answer never completes, so the stop is the only
    // thing that ends the task.
    let started = call(
        &sidecar,
        2,
        "superagent.asyncStart",
        json!({
            "sessionId": "r",
            "threadKey": "pr-12",
            "label": "long job",
            "prompt": "wait forever",
            "provider": {"kind": "scripted", "script": []},
        }),
    )
    .await;
    let task_id = started["result"]["task"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let stopped = call(
        &sidecar,
        3,
        "superagent.asyncStop",
        json!({"sessionId": "r", "taskId": task_id}),
    )
    .await;
    assert_eq!(stopped["result"]["stopped"], true);
    let listed = call(
        &sidecar,
        4,
        "superagent.asyncList",
        json!({"sessionId": "r"}),
    )
    .await;
    assert_eq!(listed["result"]["tasks"][0]["status"], "stopped");
}

#[test]
fn the_repeat_policy_follows_the_host_tool_names() {
    use agent_core::tool::{AllowAll, Tool, ToolContext, ToolRegistry, ToolSpec};

    struct Named(&'static str);

    impl Tool for Named {
        fn spec(&self) -> ToolSpec {
            ToolSpec::new(self.0, "A tool.", json!({"type": "object"}))
        }

        fn call<'a>(
            &'a self,
            _call: &agent_core::ToolCall,
            _ctx: &'a ToolContext,
        ) -> agent_core::provider::BoxFuture<'a, agent_core::Result<String>> {
            Box::pin(async move { Ok(String::new()) })
        }
    }

    let bare = ToolRegistry::new(Arc::new(AllowAll));
    let default_policy = agent_core::sidecar::repeat_policy_for(&bare);
    assert!(default_policy.covers("Read"));

    let mut host = ToolRegistry::new(Arc::new(AllowAll));
    host.register(Arc::new(Named("read_file")));
    host.register(Arc::new(Named("grep")));
    host.register(Arc::new(Named("Bash")));
    let host_policy = agent_core::sidecar::repeat_policy_for(&host);
    // The host's own names, and only those: `Bash` is never reusable.
    assert_eq!(host_policy.tools, vec!["read_file", "grep"]);
    assert!(!host_policy.covers("Bash"));
    assert!(
        !host_policy.covers("Read"),
        "a name the host does not declare"
    );
}

#[tokio::test]
async fn the_kernel_runs_the_worker_turn_and_only_the_report_comes_back() {
    let (sidecar, lines) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;

    // Two responses from one provider: the router's decision, then the worker's turn.
    let decision = json!({
        "decisions": [{
            "triggerIds": ["feishu:dev#m-1"],
            "action": "dispatch",
            "worker": {"name": "fix-ci", "mission": "make main green and report what you verified"},
        }]
    })
    .to_string();
    let pumped = call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "awaitWorkers": true,
            "provider": {
                "kind": "scripted",
                "script": [
                    {"text": decision},
                    {"text": "verified: the flake is a stale fixture, nothing else touched"},
                ],
            },
        }),
    )
    .await;
    assert_eq!(
        pumped["result"]["driving"], 1,
        "the kernel drives the worker itself"
    );
    assert_eq!(pumped["result"]["dispatched"][0][1], "fix-ci");
    assert_eq!(
        pumped["result"]["reports"], 1,
        "the report is waiting for the router"
    );

    let status = call(&sidecar, 4, "superagent.status", json!({"sessionId": "r"})).await;
    let worker = &status["result"]["superagent"]["workers"][0];
    assert_eq!(worker["name"], "fix-ci");
    assert_eq!(
        worker["status"], "waiting",
        "the turn finished and the worker is between tasks"
    );
    assert_eq!(worker["reportReady"], true);
    assert_eq!(status["result"]["superagent"]["reportsPending"], 1);

    // The worker's turn is a real kernel turn: its events carry the worker's own
    // isolated session id, which is what keeps it off the router's transcript.
    let worker_events: Vec<Value> = lines
        .notifications("agent.event")
        .into_iter()
        .filter(|params| params["sessionId"] == "r#worker-1")
        .collect();
    assert!(
        !worker_events.is_empty(),
        "the worker turn ran through the turn loop"
    );

    let recalled = call(
        &sidecar,
        5,
        "superagent.recall",
        json!({"sessionId": "r", "id": "report:worker-1"}),
    )
    .await;
    assert!(recalled["result"]["recalled"]
        .as_str()
        .unwrap()
        .contains("stale fixture"));
}

#[tokio::test]
async fn a_worker_turn_that_breaks_reports_a_failure_and_frees_the_thread() {
    let (sidecar, _) = sidecar();
    call(
        &sidecar,
        1,
        "superagent.configure",
        json!({"sessionId": "r"}),
    )
    .await;
    call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({"sessionId": "r", "trigger": trigger("m-1", "pr-12", "the build is red")}),
    )
    .await;
    // Only the decision is scripted: the worker's turn runs out of responses and has
    // to report a failure rather than invent an answer.
    let decision = json!({
        "decisions": [{
            "triggerIds": ["feishu:dev#m-1"],
            "action": "dispatch",
            "worker": {"name": "fix-ci", "mission": "make main green"},
        }]
    })
    .to_string();
    let pumped = call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "r",
            "awaitWorkers": true,
            "provider": {"kind": "scripted", "script": [{"text": decision}]},
        }),
    )
    .await;
    assert_eq!(pumped["result"]["reports"], 1);

    let status = call(&sidecar, 4, "superagent.status", json!({"sessionId": "r"})).await;
    let worker = &status["result"]["superagent"]["workers"][0];
    assert_eq!(worker["status"], "failed");
    assert_eq!(
        status["result"]["superagent"]["liveWorkers"], 0,
        "a failed worker no longer counts as live"
    );
    let threads = call(&sidecar, 5, "superagent.threads", json!({"sessionId": "r"})).await;
    assert_eq!(
        threads["result"]["threads"][0]["worker"],
        Value::Null,
        "the thread is free for a fresh dispatch"
    );
    let recalled = call(
        &sidecar,
        6,
        "superagent.recall",
        json!({"sessionId": "r", "id": "report:worker-1"}),
    )
    .await;
    assert!(recalled["result"]["recalled"]
        .as_str()
        .unwrap()
        .contains("PROVIDER_ERROR"));
}

#[tokio::test]
async fn the_plan_and_the_rewind_points_are_reachable_over_rpc() {
    let (sidecar, lines) = sidecar();
    let empty = call(&sidecar, 1, "agent.plan", json!({"sessionId": "s1"})).await;
    assert_eq!(empty["result"]["plan"]["summary"], "no plan");

    let checkpoints = call(&sidecar, 2, "agent.checkpoints", json!({"sessionId": "s1"})).await;
    assert_eq!(
        checkpoints["result"]["checkpoints"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // A turn captures a checkpoint before its own user row.
    call(
        &sidecar,
        3,
        "sidecar.configure",
        json!({"provider": {"kind": "scripted", "text": "hi"}, "model": "m"}),
    )
    .await;
    call(
        &sidecar,
        4,
        "agent.prompt",
        json!({"sessionId": "s2", "turnId": "t1", "content": "hello", "mode": "agent"}),
    )
    .await;
    // Between turns is the only safe moment: the running loop still holds the
    // transcript it appends to.
    lines
        .wait_for_event("agent_end", std::time::Duration::from_secs(5))
        .await
        .expect("the turn ends");

    let listed = call(&sidecar, 5, "agent.checkpoints", json!({"sessionId": "s2"})).await;
    let list = listed["result"]["checkpoints"].as_array().unwrap();
    assert_eq!(list.len(), 1, "a turn is a rewind point");
    assert_eq!(list[0]["label"], "turn start");
    let id = list[0]["id"].as_str().unwrap().to_string();

    let rewound = call(
        &sidecar,
        6,
        "agent.rewind",
        json!({"sessionId": "s2", "checkpointId": id}),
    )
    .await;
    assert_eq!(rewound["result"]["rewound"], true);
    assert_eq!(
        rewound["result"]["messages"], 0,
        "the conversation before the turn"
    );

    let missing = call(
        &sidecar,
        7,
        "agent.rewind",
        json!({"sessionId": "s2", "checkpointId": "ckpt-99"}),
    )
    .await;
    assert_eq!(
        missing["error"]["data"]["errorCode"],
        "CHECKPOINT_NOT_FOUND"
    );
}

/// Warmup is a hint, not a gate: with no usable local model it answers
/// `ok: false` instead of an RPC error, and the rule fallback still decides.
#[tokio::test]
async fn warmup_reports_a_missing_local_model_without_breaking_the_router() {
    let (sidecar, _lines) = sidecar();

    let warmed = call(
        &sidecar,
        1,
        "superagent.warmup",
        json!({
            "localModel": {
                "kind": "local",
                "model": "definitely-absent",
                "modelPath": "Z:/no/such/model.gguf",
            }
        }),
    )
    .await;

    assert!(
        warmed.get("error").is_none(),
        "warmup must never fail the RPC channel: {warmed}"
    );
    assert_eq!(
        warmed["result"]["ok"], false,
        "a model that cannot load is reported, not hidden: {warmed}"
    );

    // The router still answers afterwards: rules pick up where the model cannot.
    let queued = call(
        &sidecar,
        2,
        "superagent.trigger",
        json!({
            "sessionId": "router-1",
            "trigger": trigger("w-1", "feishu:dev", "the build is red"),
        }),
    )
    .await;
    assert_eq!(
        queued["result"]["outcome"]["route"], "queued",
        "a failed warmup must not stop a trigger from queuing: {queued}"
    );

    let pumped = call(
        &sidecar,
        3,
        "superagent.pump",
        json!({
            "sessionId": "router-1",
            "driveWorkers": false,
            "localModel": {
                "kind": "local",
                "model": "definitely-absent",
                "modelPath": "Z:/no/such/model.gguf",
            },
        }),
    )
    .await;
    assert!(
        pumped.get("result").is_some(),
        "pump still answers after a failed warmup: {pumped}"
    );
    assert_eq!(
        pumped["result"]["fallback"], "rules",
        "an unusable local model must fall back to rules, visibly: {pumped}"
    );
}
