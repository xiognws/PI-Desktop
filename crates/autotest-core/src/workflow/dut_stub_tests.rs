//! What the generated fake device is allowed to say, and what a batch of runs
//! actually counts.
//!
//! Every fixture here is **synthetic**: a made-up counter service with two
//! callables, three readings and one undocumented field. Nothing in this file
//! describes a real project, a real device or a real document — the point of the
//! module is that it works for an arbitrary contract, so its tests must not be
//! shaped by any particular one.
//!
//! Where a test needs an interpreter, it asks for one and says so when it is
//! missing; a machine without Python still runs the derivation tests, and the
//! interpreter-dependent ones print the reason they did nothing.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use rusqlite::Connection;
use serde_json::json;

use crate::exec;
use crate::knowledge::recipe::{self, ContractKind};
use crate::knowledge::recipe_extract::{ContractDraft, ParamDraft};
use crate::state::AppState;
use crate::workflow::dut_stub::{self, Origin, PyType};
use crate::workflow::{execution, recipe_calls, scripts};

fn memory_db() -> Connection {
    let conn = Connection::open_in_memory().expect("memory db");
    conn.execute_batch(crate::schema::PROJECT_SCHEMA)
        .expect("project schema");
    crate::workflow::store::ensure_workflow_tables(&conn).expect("workflow tables");
    crate::knowledge::store::ensure_knowledge_tables(&conn).expect("knowledge tables");
    conn
}

/// One documented callable: `increment(step)` returning an int.
fn callable(
    conn: &Connection,
    name: &str,
    params: &[(&str, &str, &str)],
    returns: &[&str],
    start: usize,
) {
    let draft = ContractDraft {
        kind: ContractKind::Callable,
        name: name.to_string(),
        service: String::new(),
        did: String::new(),
        params: params
            .iter()
            .map(|(name, data_type, range)| ParamDraft {
                name: name.to_string(),
                data_type: data_type.to_string(),
                range: range.to_string(),
                description: String::new(),
            })
            .collect(),
        returns: returns.iter().map(|text| text.to_string()).collect(),
        errors: Vec::new(),
        char_start: start,
        char_end: start + 40,
    };
    recipe::insert_entry(conn, "p1", "doc-counter", &draft).expect("entry");
}

/// One documented reading: a signal with a type, a range and maybe a unit.
fn reading(conn: &Connection, name: &str, data_type: &str, range: &str, unit: &str, start: usize) {
    let param = ParamDraft {
        name: name.to_string(),
        data_type: data_type.to_string(),
        range: range.to_string(),
        description: if unit.is_empty() {
            String::new()
        } else {
            format!("unit \"{unit}\"")
        },
    };
    let draft = ContractDraft {
        kind: ContractKind::Param,
        name: name.to_string(),
        service: String::new(),
        did: String::new(),
        params: vec![param],
        returns: Vec::new(),
        errors: Vec::new(),
        char_start: start,
        char_end: start + 30,
    };
    recipe::insert_entry(conn, "p1", "doc-counter", &draft).expect("entry");
}

/// A documented default on one entry, written the way a hand-entered row would
/// carry it.
fn set_default(conn: &Connection, name: &str, default: serde_json::Value) {
    let raw: String = conn
        .query_row(
            "SELECT params_json FROM kb_contract_entries WHERE name = ?1",
            [name],
            |row| row.get(0),
        )
        .expect("params");
    let mut list: Vec<serde_json::Value> = serde_json::from_str(&raw).expect("params json");
    if let Some(serde_json::Value::Object(map)) = list.first_mut() {
        map.insert("default".to_string(), default);
    }
    conn.execute(
        "UPDATE kb_contract_entries SET params_json = ?1 WHERE name = ?2",
        rusqlite::params![serde_json::to_string(&list).expect("json"), name],
    )
    .expect("update");
}

/// The synthetic project every test measures on. No real device, no real document:
/// six entries and `len` cases, all invented here.
fn counter_project(conn: &Connection) {
    callable(conn, "increment", &[("step", "int", "1|10")], &["int"], 10);
    callable(conn, "describe_state", &[], &["dict{code, message}"], 60);
    reading(conn, "counter_reading", "u16", "0|250", "count", 120);
    reading(conn, "lamp_state", "u8", "0|1; 0 \"OFF\" 1 \"ON\"", "", 180);
    // A row whose documented default sits outside its own range: the one thing this
    // harness can genuinely fail on.
    reading(conn, "alarm_threshold", "u16", "0|250", "count", 240);
    set_default(conn, "alarm_threshold", json!(300));
    // Documented, citable, and carrying nothing a test can judge.
    reading(conn, "raw_payload", "", "", "", 300);
}

fn case(title: &str, function_point: &str) -> serde_json::Value {
    json!({
        "title": title,
        "function_point": function_point,
        "case_type": "功能",
        "priority": "中",
        "precondition": "台架就绪",
        "steps": [format!("读取 {function_point}")],
        "expected": [format!("{function_point} 符合文档")],
    })
}

fn cases() -> Vec<serde_json::Value> {
    vec![
        case("increment 返回值类型检查", "increment"),
        case("describe_state 返回结构检查", "describe_state"),
        case("counter_reading 读数范围检查", "counter_reading"),
        case("lamp_state 状态枚举检查", "lamp_state"),
        case("alarm_threshold 阈值范围检查", "alarm_threshold"),
        case("raw_payload 无元数据用例", "raw_payload"),
    ]
}

fn stub_for(conn: &Connection) -> dut_stub::Stub {
    dut_stub::load(conn, "p1").expect("stub")
}

/// The three columns and the bodies, for one project — the same steps the author
/// route takes, without the route.
struct Authored {
    stub: dut_stub::Stub,
    scripts: Vec<serde_json::Value>,
    bodies: BTreeMap<String, Vec<String>>,
}

fn author(conn: &Connection) -> Authored {
    let cases = cases();
    let stub = stub_for(conn);
    let plan = recipe_calls::plan(conn, "p1", &cases).expect("plan");
    let mut bodies: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for case in &cases {
        let title = case["title"].as_str().unwrap_or("");
        let Some(matched) = plan.matched.get(title) else {
            continue;
        };
        let body = stub.body(matched);
        if body.is_runnable() {
            bodies.insert(title.to_string(), body.lines);
        }
    }
    let authored =
        scripts::author_scripts_with(&cases, "pytest", &BTreeMap::new(), &plan.blocks, &bodies)
            .expect("scripts");
    Authored {
        stub,
        scripts: authored["scripts"].as_array().cloned().unwrap_or_default(),
        bodies,
    }
}

/// ① A documented range becomes a bound assertion, and the value it answers with is
/// the documented bound — not a number this code made up.
#[test]
fn a_documented_range_becomes_a_bound_assertion() {
    let conn = memory_db();
    counter_project(&conn);
    let stub = stub_for(&conn);

    let answer = stub.answers.get("counter_reading").expect("answer");
    assert_eq!(answer.origin, Origin::RangeMax);
    assert_eq!(answer.literal, "250", "the value is the documented bound");
    assert_eq!(answer.unit, "count");
    assert_eq!(answer.range, Some((0.0, 250.0)));
    let assertion = answer.assertion("value_0").expect("assertion");
    assert!(
        assertion.starts_with("assert 0 <= value_0 <= 250,"),
        "{assertion}"
    );
    // The failing value travels with the assertion.
    assert!(assertion.contains("{value_0}"), "{assertion}");
}

/// ② An enumeration is stronger than a range: membership is asserted, and the
/// answered value is the first documented member.
#[test]
fn a_documented_enumeration_becomes_a_membership_assertion() {
    let conn = memory_db();
    counter_project(&conn);
    let stub = stub_for(&conn);

    let answer = stub.answers.get("lamp_state").expect("answer");
    assert_eq!(answer.enum_values, vec![0, 1]);
    assert_eq!(answer.origin, Origin::Enum);
    assert_eq!(answer.literal, "0");
    let assertion = answer.assertion("value_1").expect("assertion");
    assert!(
        assertion.starts_with("assert value_1 in (0, 1),"),
        "{assertion}"
    );
}

/// ③ A return type is judgeable on its own; a callable that documents one gets an
/// `isinstance` assertion instead of a range it never documented.
#[test]
fn a_documented_return_type_becomes_a_type_assertion() {
    let conn = memory_db();
    counter_project(&conn);
    let stub = stub_for(&conn);

    let describe = stub.answers.get("describe_state").expect("answer");
    assert_eq!(describe.py_type, Some(PyType::Dict));
    assert_eq!(describe.literal, "{}");
    assert_eq!(
        describe
            .assertion("value_0")
            .as_deref()
            .map(|text| text.starts_with("assert isinstance(value_0, dict),")),
        Some(true)
    );

    let increment = stub.answers.get("increment").expect("answer");
    assert_eq!(
        increment.py_type,
        Some(PyType::Int),
        "the return type, not the argument range"
    );
    assert!(
        increment
            .assertion("value_1")
            .unwrap_or_default()
            .contains("isinstance(value_1, int)"),
        "a callable's argument range is not its return range"
    );
}

/// ④ An entry that documents nothing judgeable keeps its skip, and the skip never
/// turns into a pass.
#[test]
fn an_entry_without_metadata_keeps_the_skip() {
    let conn = memory_db();
    counter_project(&conn);
    let authored = author(&conn);

    assert!(
        authored
            .stub
            .answers
            .get("raw_payload")
            .expect("answer")
            .assertion("value")
            .is_none(),
        "no range, no enum, no type: nothing to assert"
    );
    assert!(
        !authored.bodies.contains_key("raw_payload 无元数据用例"),
        "no body without an assertion"
    );
    let skipped = authored
        .scripts
        .iter()
        .find(|script| {
            script["content"]
                .as_str()
                .unwrap_or("")
                .contains("raw_payload")
        })
        .expect("the case has a script");
    let content = skipped["content"].as_str().expect("content");
    assert!(content.contains("pytest.skip("), "{content}");
    assert_eq!(skipped["stats"]["asserted"], json!(false));
    assert!(
        !content.contains("assert isinstance(value_0, None)"),
        "a placeholder assertion is not an assertion"
    );
}

/// ⑤ The generated module is real Python: it imports, answers the documented names
/// from the documented values, and refuses a name the contract does not document.
#[test]
fn the_generated_module_imports_and_refuses_unknown_names() {
    let Some(python) = python_with_pytest() else {
        eprintln!("skipped: no Python with pytest on this host");
        return;
    };
    let conn = memory_db();
    counter_project(&conn);
    let dir = scratch_dir("stub-import");
    let stub = stub_for(&conn);
    std::fs::write(dir.join("dut_stub.py"), stub.source()).expect("stub");

    let probe = r#"
import dut_stub
client = dut_stub.client()
assert client.read_signal('counter_reading') == 250, client.read_signal('counter_reading')
assert client.read_signal('lamp_state') == 0
assert client.increment(step=1) == 0
assert client.describe_state() == {}
assert client.specs['counter_reading']['from'] == 'range_max'
try:
    client.read_signal('not_documented')
except KeyError:
    pass
else:
    raise SystemExit('a name the contract does not document must raise')
print('ok')
"#;
    let output = std::process::Command::new(&python)
        .arg("-c")
        .arg(probe)
        .current_dir(&dir)
        .output()
        .expect("python -c");
    assert!(
        output.status.success(),
        "stub probe failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("ok"));
}

/// ⑨ A second, unrelated project derives everything from *its* contract: same code,
/// different domain, no shared names. This is the genericity claim, tested.
#[test]
fn a_second_domain_derives_from_its_own_contract_only() {
    let conn = memory_db();
    // A printer-queue service: one callable returning text, one depth counter with a
    // range, and nothing else.
    let draft = ContractDraft {
        kind: ContractKind::Callable,
        name: "job_status".to_string(),
        service: String::new(),
        did: String::new(),
        params: Vec::new(),
        returns: vec!["str".to_string()],
        errors: Vec::new(),
        char_start: 10,
        char_end: 50,
    };
    recipe::insert_entry(&conn, "p1", "doc-queue", &draft).expect("entry");
    reading(&conn, "queue_depth", "u8", "0~200", "", 80);

    let stub = stub_for(&conn);
    let status = stub.answers.get("job_status").expect("answer");
    assert_eq!(status.py_type, Some(PyType::Str));
    assert_eq!(status.literal, "''");
    assert!(status
        .assertion("value_0")
        .unwrap_or_default()
        .contains("isinstance(value_0, str)"));

    let depth = stub.answers.get("queue_depth").expect("answer");
    assert_eq!(depth.range, Some((0.0, 200.0)));
    assert_eq!(depth.literal, "200");
    assert!(depth
        .assertion("value_1")
        .unwrap_or_default()
        .starts_with("assert 0 <= value_1 <= 200,"));

    // Nothing from the other fixture is present: the stub is per project, built
    // from that project's rows alone.
    assert!(!stub.answers.contains_key("increment"));
    assert!(!stub.answers.contains_key("counter_reading"));
}

/// ⑥ A host without an interpreter reports "cannot execute" — a zero-count,
/// non-success outcome that is neither a pass nor a failing test.
#[test]
fn an_unrunnable_host_is_reported_as_unavailable() {
    let _guard = env_lock();
    let missing = PathBuf::from("this-interpreter-does-not-exist-9f3a");
    let doctor = exec::doctor(&missing);
    assert!(!doctor.runnable);
    assert!(
        doctor.detail.contains("无法执行"),
        "the diagnostic must say the host cannot execute: {}",
        doctor.detail
    );

    // Through the executor: the same script that would pass on a working host must
    // come back `unavailable`, with every column zero.
    let previous = std::env::var("AUTOTEST_PYTHON").ok();
    std::env::set_var("AUTOTEST_PYTHON", &missing);
    let dir = scratch_dir("unrunnable");
    let script_path = dir.join("case_probe.py");
    std::fs::write(&script_path, "def test_probe():\n    assert 1 == 1\n").expect("script");
    let state = app_state(&dir);
    let db_path = dir.join("data.db");
    let row = json!({
        "id": "script_probe",
        "name": "case_probe.py",
        "filepath": script_path.to_string_lossy(),
        "case_id": "case_probe",
    });
    let response = exec::execute_script(&state, &db_path, "p1", &row, Duration::from_secs(30))
        .expect("execute");
    match previous {
        Some(value) => std::env::set_var("AUTOTEST_PYTHON", value),
        None => std::env::remove_var("AUTOTEST_PYTHON"),
    }

    assert_eq!(response["status"], json!("unavailable"));
    assert_eq!(response["success"], json!(false));
    assert_eq!(response["runnable"], json!(false));
    assert_eq!(response["counts"]["pass"], json!(0));
    assert_eq!(response["counts"]["fail"], json!(0));
    assert_eq!(response["counts"]["skip"], json!(0));
    assert!(
        response["unavailable_reason"]
            .as_str()
            .unwrap_or("")
            .contains("无法执行"),
        "{response}"
    );

    // …and the fold counts it as its own script-level bucket.
    let mut tally = execution::Tally::default();
    tally.record("unavailable", &response["counts"]);
    assert_eq!(tally.unavailable, 1);
    assert_eq!(tally.pass, 0);
    assert_eq!(tally.total(), 0);
}

/// ⑦ skip stays skip, and an unrunnable script is never a passing case.
#[test]
fn skip_and_unavailable_never_land_in_the_pass_column() {
    let mut tally = execution::Tally::default();
    tally.record("pass", &json!({ "pass": 1, "fail": 0, "skip": 0 }));
    tally.record("skip", &json!({ "pass": 0, "fail": 0, "skip": 1 }));
    tally.record("unavailable", &json!({ "pass": 0, "fail": 0, "skip": 0 }));
    tally.record("fail", &json!({ "pass": 0, "fail": 2, "skip": 0 }));

    let stats = tally.stats(12.0);
    assert_eq!(stats["pass"], json!(1), "{stats}");
    assert_eq!(stats["skip"], json!(1), "{stats}");
    assert_eq!(stats["fail"], json!(2), "{stats}");
    assert_eq!(stats["total"], json!(4), "{stats}");
    assert_eq!(stats["unavailable"], json!(1), "{stats}");
    assert_eq!(stats["skipped_scripts"], json!(1), "{stats}");
    assert_eq!(stats["scripts"], json!(4), "{stats}");
}

/// ⑧ The whole pipeline on the synthetic project: author → stub → execute, three
/// columns, and a failure that is a real contradiction in the contract.
///
/// Ignored by default because it starts one pytest process per script (~8 s each on
/// Windows), which would multiply this suite's runtime by twenty. It is the
/// measurement, not a unit test:
///
/// ```text
/// AUTOTEST_PYTHON=<python with pytest> \
///   cargo test -p autotest-core --locked three_columns -- --ignored --nocapture
/// ```
#[test]
#[ignore = "starts six pytest processes; run explicitly for the census"]
fn the_pipeline_produces_three_columns_on_a_synthetic_project() {
    let Some(python) = python_with_pytest() else {
        eprintln!("skipped: no Python with pytest on this host");
        return;
    };
    let _guard = env_lock();
    std::env::set_var("AUTOTEST_PYTHON", &python);
    let report = run_pipeline();
    std::env::remove_var("AUTOTEST_PYTHON");

    eprintln!(
        "\n[synthetic census] scripts={} pass={} fail={} skip={} total={} unavailable={}",
        report.stats["scripts"],
        report.stats["pass"],
        report.stats["fail"],
        report.stats["skip"],
        report.stats["total"],
        report.stats["unavailable"]
    );
    eprintln!("[synthetic census] asserted scripts={}", report.asserted);
    if let Some(sample) = report.failure_sample.as_ref() {
        eprintln!("[synthetic census] failure sample:\n{sample}");
    }

    assert_eq!(
        report.asserted, 5,
        "four derived + one contradicting contract row"
    );
    assert_eq!(report.stats["pass"], json!(4), "{}", report.stats);
    assert_eq!(report.stats["fail"], json!(1), "{}", report.stats);
    assert_eq!(report.stats["skip"], json!(1), "{}", report.stats);
    assert_eq!(report.stats["total"], json!(6), "{}", report.stats);
    assert_eq!(report.stats["unavailable"], json!(0), "{}", report.stats);
    assert!(report.runnable);
    let sample = report.failure_sample.unwrap_or_default();
    assert!(
        sample.contains("assert 0 <= value_0 <= 250") || sample.contains("超出文档范围"),
        "the failure must be the contract's own contradiction: {sample}"
    );
}

struct Census {
    stats: serde_json::Value,
    asserted: usize,
    runnable: bool,
    failure_sample: Option<String>,
}

fn run_pipeline() -> Census {
    let conn = memory_db();
    counter_project(&conn);
    let authored = author(&conn);
    let dir = scratch_dir("census");
    std::fs::write(dir.join("dut_stub.py"), authored.stub.source()).expect("stub");
    let state = app_state(&dir);
    let db_path = dir.join("data.db");

    let mut tally = execution::Tally::default();
    let mut failure_sample: Option<String> = None;
    for (index, script) in authored.scripts.iter().enumerate() {
        let name = script["name"].as_str().unwrap_or("");
        let content = script["content"].as_str().unwrap_or("");
        let path = dir.join(name);
        std::fs::write(&path, content).expect("script");
        let row = json!({
            "id": format!("script_{index}"),
            "name": name,
            "filepath": path.to_string_lossy(),
            "case_id": format!("case_{index}"),
        });
        let response = exec::execute_script(&state, &db_path, "p1", &row, Duration::from_secs(120))
            .expect("execute");
        let status = response["status"].as_str().unwrap_or("error");
        tally.record(status, &response["counts"]);
        if status == "fail" && failure_sample.is_none() {
            failure_sample = Some(format!(
                "{name}: {}",
                response["failure"].as_str().unwrap_or("").trim()
            ));
        }
    }
    Census {
        stats: tally.stats(0.0),
        asserted: authored.bodies.len(),
        runnable: tally.unavailable == 0 && tally.scripts > 0,
        failure_sample,
    }
}

fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    crate::exec::test_env_lock()
}

fn python_with_pytest() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTHON") {
        if !explicit.trim().is_empty() {
            candidates.push(PathBuf::from(explicit));
        }
    }
    candidates.push(PathBuf::from("python3"));
    candidates.push(PathBuf::from("python"));
    candidates
        .into_iter()
        .find(|path| exec::doctor(path).runnable)
}

fn app_state(dir: &Path) -> Arc<AppState> {
    AppState::new(crate::config::Paths {
        workspace: dir.to_path_buf(),
        platform_db: dir.join("platform.db"),
        settings_file: dir.join("settings.json"),
        service_root: dir.to_path_buf(),
        port: 0,
        repo_dir: dir.join("AutoTest"),
        data_dir: dir.to_path_buf(),
        target_workspace: dir.join("AutoTest").join("autotest-data").join("projects"),
        target_platform_db: dir
            .join("AutoTest")
            .join("autotest-data")
            .join("platform.db"),
        legacy_workspace: dir.join("autotest").join("workspace").join("projects"),
        legacy_platform_db: dir.join("autotest").join("platform.db"),
        repo_ready: false,
    })
}

/// A unique directory under the system temp root, so a run never reuses another
/// run's scripts.
fn scratch_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("autotest-{tag}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir
}
