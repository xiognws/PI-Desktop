//! Event stream: the `execution_events` writer and the schema-v1 event
//! builders every channel emits through.

use super::*;

/// `execution_events` writer: stamps `seq`/`ts`, persists the payload.
pub struct EventLog<'a> {
    conn: &'a rusqlite::Connection,
    execution_id: u32,
    next_seq: i64,
}

impl<'a> EventLog<'a> {
    pub fn new(conn: &'a rusqlite::Connection, execution_id: u32) -> Self {
        Self {
            conn,
            execution_id,
            next_seq: 0,
        }
    }

    pub fn next_seq(&self) -> i64 {
        self.next_seq
    }

    pub fn append(&mut self, mut event: Value) -> ApiResult<Value> {
        if let Value::Object(ref mut map) = event {
            map.insert("seq".to_string(), Value::from(self.next_seq));
            map.entry("ts").or_insert_with(|| Value::from(now_iso()));
        }
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        self.conn.execute(
            "INSERT INTO execution_events (execution_id, seq, type, payload) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                self.execution_id,
                self.next_seq,
                event_type,
                serde_json::to_string(&event).unwrap_or_default()
            ],
        )?;
        self.next_seq += 1;
        Ok(event)
    }

    pub fn replay(&self) -> ApiResult<Vec<Value>> {
        let payloads: Vec<String> = self
            .conn
            .prepare("SELECT payload FROM execution_events WHERE execution_id = ?1 ORDER BY seq")?
            .query_map([self.execution_id], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(payloads
            .into_iter()
            .filter_map(|payload| serde_json::from_str::<Value>(&payload).ok())
            .collect())
    }
}

pub fn read_events(db_path: &Path, execution_id: u32) -> ApiResult<Vec<Value>> {
    let conn = db::open(db_path)?;
    let log = EventLog::new(&conn, execution_id);
    log.replay()
}

pub(super) fn event_base(event_type: &str, run_id: &str) -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("schemaVersion".to_string(), Value::from(SCHEMA_VERSION));
    map.insert("type".to_string(), Value::from(event_type));
    map.insert("runId".to_string(), Value::from(run_id));
    map
}

pub(super) fn run_start(run_id: &str, project_id: &str, case_id: &str, channel: &str) -> Value {
    let mut map = event_base("run.start", run_id);
    map.insert("projectId".to_string(), Value::from(project_id));
    map.insert("caseIds".to_string(), json!([case_id]));
    map.insert("channel".to_string(), Value::from(channel));
    map.insert("startedAt".to_string(), Value::from(now_iso()));
    Value::Object(map)
}

pub(super) fn case_start(run_id: &str, case_id: &str) -> Value {
    let mut map = event_base("case.start", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("attempt".to_string(), Value::from(1));
    map.insert("startedAt".to_string(), Value::from(now_iso()));
    Value::Object(map)
}

pub(super) fn step_start(run_id: &str, case_id: &str, label: &str, kind: &str) -> Value {
    let mut map = event_base("step.start", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("stepId".to_string(), Value::from(STEP_ID));
    map.insert("index".to_string(), Value::from(0));
    map.insert("kind".to_string(), Value::from(kind));
    map.insert("label".to_string(), Value::from(label));
    Value::Object(map)
}

pub(super) fn step_end(
    run_id: &str,
    case_id: &str,
    status: &str,
    duration_ms: f64,
    detail: Value,
) -> Value {
    let mut map = event_base("step.end", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("stepId".to_string(), Value::from(STEP_ID));
    map.insert("status".to_string(), Value::from(status));
    map.insert("durationMs".to_string(), json!(round1(duration_ms)));
    map.insert("replayHit".to_string(), Value::from(false));
    map.insert("detail".to_string(), detail);
    Value::Object(map)
}

pub(super) fn case_end(
    run_id: &str,
    case_id: &str,
    status: &str,
    duration_ms: f64,
    failure: Option<&str>,
) -> Value {
    let mut map = event_base("case.end", run_id);
    map.insert("caseId".to_string(), Value::from(case_id));
    map.insert("status".to_string(), Value::from(status));
    map.insert("durationMs".to_string(), json!(round1(duration_ms)));
    map.insert(
        "failure".to_string(),
        failure.map_or(Value::Null, Value::from),
    );
    Value::Object(map)
}

pub(super) fn run_end(run_id: &str, status: &str, counts: &Counts, duration_ms: f64) -> Value {
    let mut map = event_base("run.end", run_id);
    map.insert("status".to_string(), Value::from(status));
    map.insert(
        "counts".to_string(),
        json!({ "pass": counts.pass, "fail": counts.fail, "skip": counts.skip }),
    );
    map.insert("durationMs".to_string(), json!(round1(duration_ms)));
    map.insert("replayHits".to_string(), Value::from(0));
    map.insert("modelCalls".to_string(), Value::from(0));
    Value::Object(map)
}

pub(super) fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}
