//! JUnit XML export: the one result format every CI system already reads.
//!
//! ReportPortal and Allure both connect to arbitrary frameworks through a
//! standard result file, not through a private API — the lesson this module
//! takes. The mapping is deliberately literal so a third-party parser gets the
//! same four columns the workbench shows:
//!
//! * `通过` → the testcase passes;
//! * `失败` / `异常` → `<failure message="…">` with the stored error text;
//! * `跳过` / `已取消` / `未执行` → `<skipped message="…"/>`.
//!
//! Nothing is inferred: a case that never ran stays `skipped` in the file just
//! as it stays out of the pass count in the report.
//!
//! It lives beside the schema so both the engine route and the host's result
//! listener (ADR 0413 step D5) write the same document from the same rows.

use rusqlite::Connection;
use serde_json::Value;

use crate::rows::{query_one, query_rows};
use crate::Error;

/// Escape the five predefined entities and drop characters XML 1.0 forbids
/// (control bytes other than tab/newline/carriage return), so a failure message
/// carrying a terminal escape cannot make the whole file unparseable.
pub fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            ch if (ch as u32) < 0x20 => {}
            ch if (ch as u32) == 0xFFFE || (ch as u32) == 0xFFFF => {}
            ch => out.push(ch),
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Pass,
    Failure,
    Skipped,
}

fn outcome_of(result: &str) -> Outcome {
    match result.trim() {
        "通过" | "pass" | "passed" => Outcome::Pass,
        "失败" | "异常" | "fail" | "failed" | "error" => Outcome::Failure,
        _ => Outcome::Skipped,
    }
}

fn seconds(duration_ms: Option<f64>) -> String {
    format!("{:.3}", duration_ms.unwrap_or(0.0) / 1000.0)
}

/// `tests`, `failures`, `skipped` and `time` for one execution, read off the
/// same rows the export writes.
pub fn tally(cases: &[Value]) -> (usize, usize, usize, f64) {
    let mut failures = 0usize;
    let mut skipped = 0usize;
    let mut total_ms = 0.0f64;
    for case in cases {
        let result = case.get("result").and_then(Value::as_str).unwrap_or("");
        match outcome_of(result) {
            Outcome::Pass => {}
            Outcome::Failure => failures += 1,
            Outcome::Skipped => skipped += 1,
        }
        total_ms += case
            .get("duration_ms")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
    }
    (cases.len(), failures, skipped, total_ms)
}

fn timestamp_of(value: &Value) -> String {
    value
        .get("started_at")
        .and_then(Value::as_str)
        .unwrap_or("")
        .replace(' ', "T")
}

/// The document for one execution, or `None` when the execution does not exist.
pub fn document(conn: &Connection, execution_id: i64) -> Result<Option<String>, Error> {
    let Some(execution) = query_one(
        conn,
        "SELECT * FROM executions WHERE id = ?1",
        [execution_id],
    )?
    else {
        return Ok(None);
    };
    let cases = query_rows(
        conn,
        "SELECT * FROM execution_cases WHERE execution_id = ?1 ORDER BY id ASC",
        [execution_id],
    )?;
    let (tests, failures, skipped, total_ms) = tally(&cases);
    let suite_name = execution
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("autotest");
    let timestamp = timestamp_of(&execution);

    let mut out = String::new();
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<testsuites name=\"autotest\" tests=\"{tests}\" failures=\"{failures}\" skipped=\"{skipped}\" time=\"{}\">\n",
        seconds(Some(total_ms))
    ));
    out.push_str(&format!(
        "  <testsuite name=\"{}\" tests=\"{tests}\" failures=\"{failures}\" skipped=\"{skipped}\" time=\"{}\" timestamp=\"{}\">\n",
        xml_escape(suite_name),
        seconds(Some(total_ms)),
        xml_escape(&timestamp)
    ));
    for case in &cases {
        let case_id = case.get("case_id").and_then(Value::as_str).unwrap_or("");
        let result = case.get("result").and_then(Value::as_str).unwrap_or("");
        let duration = case.get("duration_ms").and_then(Value::as_f64);
        let message = case
            .get("error_message")
            .and_then(Value::as_str)
            .unwrap_or("");
        let attempt = case.get("attempt").and_then(Value::as_i64).unwrap_or(1);
        let escaped_id = xml_escape(case_id);
        let open = format!(
            "    <testcase classname=\"{escaped_id}\" name=\"{escaped_id}\" time=\"{}\"",
            seconds(duration)
        );
        let attempt_attr = if attempt > 1 {
            format!(" attempt=\"{attempt}\"")
        } else {
            String::new()
        };
        match outcome_of(result) {
            Outcome::Pass => out.push_str(&format!("{open}{attempt_attr}/>\n")),
            Outcome::Failure => {
                let short = message.lines().next().unwrap_or("").to_string();
                out.push_str(&format!(
                    "{open}{attempt_attr}>\n      <failure message=\"{}\">{}</failure>\n    </testcase>\n",
                    xml_escape(&short),
                    xml_escape(message)
                ));
            }
            Outcome::Skipped => {
                let reason = if message.is_empty() { result } else { message };
                out.push_str(&format!(
                    "{open}{attempt_attr}>\n      <skipped message=\"{}\"/>\n    </testcase>\n",
                    xml_escape(reason)
                ));
            }
        }
    }
    out.push_str("  </testsuite>\n</testsuites>\n");
    Ok(Some(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory_db() -> Connection {
        let conn = Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE executions (
                id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT, name TEXT NOT NULL,
                total INTEGER DEFAULT 0, passed INTEGER DEFAULT 0, failed INTEGER DEFAULT 0,
                running INTEGER DEFAULT 0, status TEXT, started_at TEXT,
                finished_at TEXT, skipped INTEGER DEFAULT 0);
             CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL,
                case_id TEXT NOT NULL, result TEXT, duration_ms INTEGER,
                error_message TEXT, attempt INTEGER DEFAULT 1);",
        )
        .expect("schema");
        conn.execute(
            "INSERT INTO executions (id, name, started_at) VALUES (1, '夜间回归 <nightly>', '2026-12-15 03:00:00')",
            [],
        )
        .expect("execution");
        for (case_id, result, error, attempt) in [
            ("case_ok", "通过", None, 1),
            ("case_red", "失败", Some("期望 3.65V，实际 4.2V <越界>"), 1),
            ("case_skip", "跳过", None, 1),
            ("case_retry", "通过", None, 3),
        ] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result, duration_ms, error_message, attempt) \
                 VALUES (1, ?1, ?2, 1200, ?3, ?4)",
                rusqlite::params![case_id, result, error, attempt],
            )
            .expect("case");
        }
        conn
    }

    #[test]
    fn counts_match_the_rows_the_workbench_shows() {
        let conn = memory_db();
        let xml = document(&conn, 1).expect("xml").expect("document");
        assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"));
        assert!(
            xml.contains("tests=\"4\" failures=\"1\" skipped=\"1\""),
            "{xml}"
        );
        // 4 cases x 1.2 s
        assert!(xml.contains("time=\"4.800\""), "{xml}");
        let cases = query_rows(
            &conn,
            "SELECT * FROM execution_cases WHERE execution_id = 1",
            [],
        )
        .expect("rows");
        let (tests, failures, skipped, _) = tally(&cases);
        assert_eq!((tests, failures, skipped), (4, 1, 1));
    }

    #[test]
    fn message_text_is_escaped_and_readable() {
        let conn = memory_db();
        let xml = document(&conn, 1).expect("xml").expect("document");
        assert!(
            xml.contains("<failure message=\"期望 3.65V，实际 4.2V &lt;越界&gt;\">"),
            "{xml}"
        );
        assert!(
            xml.contains("期望 3.65V，实际 4.2V &lt;越界&gt;</failure>"),
            "{xml}"
        );
        // the suite name carries angle brackets too
        assert!(xml.contains("name=\"夜间回归 &lt;nightly&gt;\""), "{xml}");
        // a retried case says which attempt passed
        assert!(xml.contains("attempt=\"3\""), "{xml}");
        // control characters never survive
        assert_eq!(xml_escape("a\u{1}b\u{7}"), "ab");
        assert_eq!(
            xml_escape("a&b<c>\"d\"'e'"),
            "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;"
        );
    }

    #[test]
    fn unknown_execution_is_none_not_a_document() {
        let conn = memory_db();
        assert!(document(&conn, 99).expect("query").is_none());
    }
}
