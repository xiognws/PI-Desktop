//! How a run's bookkeeping is recorded.
//!
//! Every channel (python, command, e2e, agent-browser, stage adapter) produces
//! the same shape of record: an `executions` row that starts in `执行中`, the
//! schema-v1 event stream, an `execution_cases` row linked to the test case, the
//! four counters, and the post-run listeners. This module is that bookkeeping in
//! one place, behind two backends:
//!
//! * **Db** — the in-process engine (the dev-only HTTP server, the `--stdio-call`
//!   route, and every existing test): opens the project database, writes the row
//!   and the events, runs the listeners, and returns the same response JSON the
//!   routes have always returned.
//! * **Stdio** — `--stdio-exec` (ADR 0413 step D5): the executor is a pure
//!   child. It opens **no** database connection for writing, prints one NDJSON
//!   line per event plus a final `done` line on stdout, and the host owns every
//!   write (execution row, events, counters, result columns). The host passes
//!   the `execution_id` it already allocated, so both sides name the same run.
//!
//! The verdict vocabulary stays in the engine: a channel still decides its
//! status label and result text, and the stdio `done` line carries exactly what
//! the Db backend would have written, so the host does not reinterpret a run.

use std::io::Write;

use serde_json::{json, Value};

use super::*;

/// What finishing a run writes. The channel keeps deciding the wording (a
/// cancelled command reports `已取消` as its execution status while the case row
/// says `跳过`), so both labels travel as they are.
pub struct Finish<'a> {
    pub script_id: &'a str,
    pub case_id: &'a str,
    /// The `executions.status` label (`已完成`, `失败`, `已取消`, `无法执行` …).
    pub status_label: &'a str,
    /// What the `execution_cases.result` / `test_cases.status` column says.
    pub case_result: &'a str,
    pub status: &'a str,
    pub counts: Counts,
    pub failure: Option<String>,
    /// Whole run, in milliseconds; rounded once, here, the way the columns store it.
    pub duration_ms: f64,
    /// Some channels (python's `unavailable`) finish the row without a case row.
    pub write_case_row: bool,
    /// That branch also skipped the post-run listeners.
    pub run_listeners: bool,
}

pub struct Recorder<'a> {
    execution_id: u32,
    project_id: String,
    events: Vec<Value>,
    cancel: Arc<CancelFlag>,
    backend: Backend<'a>,
}

enum Backend<'a> {
    Db {
        conn: rusqlite::Connection,
        state: &'a AppState,
        /// The project database path: listeners write next to it.
        db_path: &'a Path,
    },
    Stdio,
}

impl<'a> Recorder<'a> {
    /// The in-process backend: allocate the `executions` row and park a cancel
    /// flag on the state, exactly as the channels used to do inline.
    pub fn open_db(
        state: &'a AppState,
        db_path: &'a Path,
        project_id: &str,
        script_name: &str,
        executor_name: &str,
        channel: &str,
    ) -> ApiResult<Self> {
        // A `--stdio-exec` child never opens a database connection: its caller
        // already allocated the row, and every channel goes through this same
        // constructor, so the switch belongs here rather than in five callers.
        if is_stdio_exec() {
            let execution_id = stdio_execution_id();
            return Ok(Self::open_stdio(
                execution_id,
                project_id,
                script_name,
                executor_name,
                channel,
            ));
        }
        let conn = db::open(db_path)?;
        conn.execute_batch(crate::schema::PROJECT_SCHEMA)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS execution_events (\
             id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL, \
             seq INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, \
             created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);\
             CREATE INDEX IF NOT EXISTS idx_execution_events_run ON execution_events (execution_id, seq);",
        )?;
        for (name, ddl) in crate::schema::EXECUTION_EXTRA_COLUMNS {
            let columns = db::table_columns(&conn, "executions")?;
            if !columns.iter().any(|column| column == name) {
                conn.execute(ddl, [])?;
            }
        }
        for (name, ddl) in crate::schema::EXECUTION_CASE_EXTRA_COLUMNS {
            let columns = db::table_columns(&conn, "execution_cases")?;
            if !columns.is_empty() && !columns.iter().any(|column| column == name) {
                conn.execute(ddl, [])?;
            }
        }
        conn.execute(
            "INSERT INTO executions (name, status, total, executor, channel) VALUES (?1, ?2, 1, ?3, ?4)",
            rusqlite::params![script_name, "执行中", executor_name, channel],
        )?;
        let execution_id = conn.last_insert_rowid() as u32;
        let cancel = Arc::new(CancelFlag::default());
        state.register_run(project_id, execution_id, Arc::clone(&cancel));
        Ok(Self {
            execution_id,
            project_id: project_id.to_string(),
            events: Vec::new(),
            cancel,
            backend: Backend::Db {
                conn,
                state,
                db_path,
            },
        })
    }

    /// The child backend for `--stdio-exec`: no database at all. The host has
    /// already allocated the row; every line printed here belongs to that row.
    pub fn open_stdio(
        execution_id: u32,
        project_id: &str,
        script_name: &str,
        executor_name: &str,
        channel: &str,
    ) -> Self {
        emit(&json!({
            "type": "exec.header",
            "executionId": execution_id,
            "projectId": project_id,
            "scriptName": script_name,
            "executor": executor_name,
            "channel": channel,
        }));
        Self {
            execution_id,
            project_id: project_id.to_string(),
            events: Vec::new(),
            cancel: Arc::new(CancelFlag::default()),
            backend: Backend::Stdio,
        }
    }

    pub fn execution_id(&self) -> u32 {
        self.execution_id
    }

    /// The flag the channel's child-wait loop polls. In stdio mode nothing can
    /// flip it: cancellation there is the host terminating this process.
    pub fn cancel(&self) -> Arc<CancelFlag> {
        Arc::clone(&self.cancel)
    }

    pub fn next_seq(&self) -> i64 {
        self.events.len() as i64
    }

    pub fn append(&mut self, mut event: Value) -> ApiResult<Value> {
        let seq = self.next_seq();
        if let Value::Object(ref mut map) = event {
            map.insert("seq".to_string(), Value::from(seq));
            map.entry("ts").or_insert_with(|| Value::from(now_iso()));
        }
        if let Backend::Db { conn, .. } = &self.backend {
            let event_type = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            conn.execute(
                "INSERT INTO execution_events (execution_id, seq, type, payload) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![
                    self.execution_id,
                    seq,
                    event_type,
                    serde_json::to_string(&event).unwrap_or_default()
                ],
            )?;
        } else {
            emit(&json!({
                "type": "exec.event",
                "executionId": self.execution_id,
                "event": event,
            }));
        }
        self.events.push(event.clone());
        Ok(event)
    }

    pub fn replay(&self) -> ApiResult<Vec<Value>> {
        Ok(self.events.clone())
    }

    /// The in-process write connection, for a channel side effect that belongs
    /// to the same run (locator learning). `None` under `--stdio-exec`: the child
    /// owns no connection and the host takes those writes instead.
    pub fn db_conn(&self) -> Option<&rusqlite::Connection> {
        match &self.backend {
            Backend::Db { conn, .. } => Some(conn),
            Backend::Stdio => None,
        }
    }

    /// The recorded-locator table a browser run writes into. Only the browser
    /// channel used to create it on its own connection; a stdio child has no
    /// connection and skips it.
    pub fn ensure_locator_table(&self) -> ApiResult<()> {
        if let Some(conn) = self.db_conn() {
            crate::knowledge::recipe_locators::ensure(conn)?;
        }
        Ok(())
    }

    /// Write the finished row (Db backend) or print the `done` line the host
    /// applies (stdio backend). Returns the listener warnings, which are only
    /// produced in process.
    pub fn finish(&mut self, finish: Finish<'_>) -> ApiResult<Vec<Value>> {
        match &self.backend {
            Backend::Db {
                conn,
                state,
                db_path,
            } => {
                let execution_id = self.execution_id;
                let case_id = finish.case_id;
                let script_id = finish.script_id;
                if finish.write_case_row && !case_id.is_empty() && case_id != script_id {
                    conn.execute(
                        "INSERT INTO execution_cases (execution_id, case_id, result, duration_ms, error_message) \
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            execution_id,
                            case_id,
                            finish.case_result,
                            round1(finish.duration_ms),
                            finish.failure
                        ],
                    )?;
                    let exists: i64 = conn
                        .query_row(
                            "SELECT COUNT(*) FROM test_cases WHERE id = ?1",
                            [case_id],
                            |row| row.get(0),
                        )
                        .unwrap_or(0);
                    if exists > 0 {
                        conn.execute(
                            "UPDATE test_cases SET status = ?1, updated_at = CURRENT_TIMESTAMP WHERE id = ?2",
                            rusqlite::params![finish.case_result, case_id],
                        )?;
                    }
                }
                write_execution_columns(
                    conn,
                    execution_id,
                    finish.status_label,
                    ExecutionColumns::of(&finish.counts),
                )?;
                let warnings = if finish.run_listeners {
                    crate::workflow::listeners::after_execution(
                        conn,
                        db_path,
                        execution_id as i64,
                        crate::workflow::plans::now_local(),
                    )
                } else {
                    Vec::new()
                };
                state.clear_run(&self.project_id, execution_id);
                Ok(warnings)
            }
            Backend::Stdio => {
                emit(&json!({
                    "type": "exec.done",
                    "executionId": self.execution_id,
                    "projectId": self.project_id,
                    "scriptId": finish.script_id,
                    "caseId": finish.case_id,
                    "status": finish.status,
                    "statusLabel": finish.status_label,
                    "caseResult": finish.case_result,
                    "counts": {
                        "pass": finish.counts.pass,
                        "fail": finish.counts.fail,
                        "skip": finish.counts.skip,
                    },
                    "failure": finish.failure,
                    "durationMs": round1(finish.duration_ms),
                    "writeCaseRow": finish.write_case_row,
                    "runListeners": finish.run_listeners,
                }));
                Ok(Vec::new())
            }
        }
    }
}

/// Print one protocol line. A closed stdout is the host going away; the run's
/// own outcome no longer matters then, so the write error is not fatal.
fn emit(line: &Value) {
    #[cfg(test)]
    CAPTURED.with(|cell| {
        if let Some(lines) = cell.borrow_mut().as_mut() {
            lines.push(line.to_string());
        }
    });
    let stdout = std::io::stdout();
    let mut handle = stdout.lock();
    let _ = writeln!(handle, "{line}");
    let _ = handle.flush();
}

#[cfg(test)]
thread_local! {
    static CAPTURED: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

/// Run `run` with the protocol lines kept aside, so a test can assert on the
/// exact NDJSON a `--stdio-exec` child would have written to stdout.
#[cfg(test)]
pub fn capture_protocol_lines<T>(run: impl FnOnce() -> T) -> (T, Vec<String>) {
    CAPTURED.with(|cell| *cell.borrow_mut() = Some(Vec::new()));
    let value = run();
    let lines = CAPTURED.with(|cell| cell.borrow_mut().take().unwrap_or_default());
    (value, lines)
}

// Whether the current thread is running a `--stdio-exec` child. Thread-local
// so tests can exercise the stdio backend in process without switching every
// other test in the same binary; a real child sets it once on main.
thread_local! {
    static STDIO_EXEC: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
}

pub fn set_stdio_exec(execution_id: u32) {
    STDIO_EXEC.with(|cell| cell.set(Some(execution_id)));
}

/// Back to the in-process backend (tests only).
pub fn clear_stdio_exec() {
    STDIO_EXEC.with(|cell| cell.set(None));
}

pub fn is_stdio_exec() -> bool {
    STDIO_EXEC.with(|cell| cell.get().is_some())
}

/// The `executions.id` the host allocated for this child's run.
pub fn stdio_execution_id() -> u32 {
    STDIO_EXEC.with(|cell| cell.get().unwrap_or(0))
}

/// A connection for reading configuration (adapter spec, manual verdict).
/// In `--stdio-exec` this is a read-only handle: the executor never writes the
/// project database, so it cannot open one that would come up writable.
pub fn config_conn(db_path: &Path) -> ApiResult<rusqlite::Connection> {
    if is_stdio_exec() {
        crate::db::open_read_only(db_path)
    } else {
        db::open(db_path)
    }
}
