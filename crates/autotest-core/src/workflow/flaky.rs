//! Flaky verdicts, computed from the history the database already keeps.
//!
//! A case that fails every time is broken; a case that passes and fails in turn
//! is flaky, and a report that cannot tell the two apart is useless for deciding
//! what to fix. The rule is deterministic on purpose — no model, no heuristics:
//! look at the last `window` informative runs of one case and say "flaky" when
//! the same verdict is not what you got every time and at least `min_failures`
//! of them were red. The window and the floor are constants so a test can pin
//! them, which is the mutation the plan asks for: lowering the floor to one
//! failure must turn a stable case red in the test suite.
//!
//! Triage reads back into the rule: a red run filed as 环境问题 (the bench) or
//! 非缺陷 (the expectation was wrong) explains itself, so it stays in the report
//! — the reader still sees the red and what it was filed as — but it is not
//! evidence against the case and does not enter the flaky window. 产品缺陷 and
//! 自动化缺陷 still count: a bug that only shows up sometimes, or a script that
//! only sometimes misbehaves, is exactly what the list is for.

use std::collections::HashMap;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::error::ApiResult;

/// How far back to look and how many red runs make a case flaky rather than
/// unlucky. The rule the plan settled on: inside the last five informative runs
/// the case must have gone both ways (a pass and a fail), otherwise it is broken
/// (always red) or healthy (always green). The failure floor stays a field so a
/// stricter policy is expressible and the test suite can pin what a floor of two
/// would have cost: `pass, fail, pass` is flaky.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rules {
    pub window: usize,
    pub min_failures: usize,
}

pub const DEFAULT_RULES: Rules = Rules {
    window: 5,
    min_failures: 1,
};

/// Triage answers that excuse a red run. `environment` blames the bench,
/// `not_a_defect` says the expectation was wrong — neither says anything about
/// whether the case itself is stable. `product_bug` and `automation_bug` are
/// deliberately absent: those are the failures this list exists to show.
pub const DISMISSIVE_KINDS: [&str; 2] = ["environment", "not_a_defect"];

/// Whether triage explained a failure away. An unattributed red counts: the
/// reader has not said it was the bench's fault.
pub fn dismissed(kind: Option<&str>) -> bool {
    matches!(kind, Some(kind) if DISMISSIVE_KINDS.contains(&kind))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Pass,
    Fail,
    Skip,
    Ignored,
}

/// The `execution_cases.result` column holds the Chinese label the case table
/// shows (`通过` / `失败` / `跳过` …); the English spellings are accepted too so a
/// row written by a test or an importer reads the same.
pub fn verdict_of(result: &str) -> Verdict {
    match result.trim() {
        "通过" | "pass" | "passed" => Verdict::Pass,
        "失败" | "异常" | "fail" | "failed" | "error" => Verdict::Fail,
        "跳过" | "已取消" | "skip" | "skipped" | "cancelled" => Verdict::Skip,
        _ => Verdict::Ignored,
    }
}

/// `history` is chronological (oldest first). Only the last `window` informative
/// results count, and skips are not evidence either way — a case that was
/// skipped four times and failed once has not flaked.
pub fn is_flaky(history: &[Verdict], rules: &Rules) -> bool {
    let informative: Vec<Verdict> = history
        .iter()
        .copied()
        .filter(|verdict| matches!(verdict, Verdict::Pass | Verdict::Fail))
        .collect();
    if informative.is_empty() {
        return false;
    }
    let window = rules.window.max(1);
    let recent = &informative[informative.len().saturating_sub(window)..];
    let passes = recent
        .iter()
        .filter(|verdict| **verdict == Verdict::Pass)
        .count();
    let failures = recent
        .iter()
        .filter(|verdict| **verdict == Verdict::Fail)
        .count();
    passes > 0 && failures >= rules.min_failures.max(1)
}

/// How often the verdict changed between consecutive informative runs: a case
/// that goes pass→fail→pass alternates twice, one that is red every time zero.
fn transitions(informative: &[Verdict]) -> usize {
    informative
        .windows(2)
        .filter(|pair| pair[0] != pair[1])
        .count()
}

struct RunRow {
    execution_id: i64,
    result: String,
    attempt: i64,
}

/// Case ids in this report are ids the flaky list cannot pronounce
/// (`case_ab12`), so the title travels with each entry. A database whose
/// `test_cases` table is missing or empty simply yields no titles — the list
/// still renders, it just falls back to the id.
fn case_titles(conn: &Connection) -> HashMap<String, String> {
    let mut titles = HashMap::new();
    let Ok(mut statement) = conn.prepare("SELECT id, title FROM test_cases") else {
        return titles;
    };
    let Ok(rows) = statement.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return titles;
    };
    for row in rows.flatten() {
        titles.insert(row.0, row.1);
    }
    titles
}

/// One entry per case that is flaky under `rules`, most failures first.
pub fn verdicts(conn: &Connection, rules: &Rules) -> ApiResult<Vec<Value>> {
    let has_attempt = crate::db::table_columns(conn, "execution_cases")?
        .iter()
        .any(|column| column == "attempt");
    let attempt_expr = if has_attempt {
        "COALESCE(attempt, 1)"
    } else {
        "1"
    };
    let sql = format!(
        "SELECT execution_id, case_id, COALESCE(result, ''), {attempt_expr} \
         FROM execution_cases ORDER BY execution_id ASC, id ASC"
    );
    let mut statement = conn.prepare(&sql)?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
        ))
    })?;

    let mut order: Vec<String> = Vec::new();
    let mut by_case: HashMap<String, Vec<RunRow>> = HashMap::new();
    for row in rows {
        let (execution_id, case_id, result, attempt) = row?;
        if !by_case.contains_key(&case_id) {
            order.push(case_id.clone());
        }
        by_case.entry(case_id).or_default().push(RunRow {
            execution_id,
            result,
            attempt,
        });
    }

    let titles = case_titles(conn);
    // Triage decisions keyed by execution; empty when the project never triaged.
    let triage = autotest_db::verdicts::by_execution(conn);
    let mut out: Vec<Value> = Vec::new();
    for case_id in order {
        let Some(runs) = by_case.get(&case_id) else {
            continue;
        };
        // What triage said about each red run: a flaky case whose last failure
        // was filed as 环境问题 is a bench problem, one filed as 产品缺陷 is a bug
        // that only shows up sometimes. The kind rides along with the run so the
        // list can say which without a second query per card.
        let kind_of = |execution_id: i64| -> Option<String> {
            triage
                .get(&execution_id)
                .and_then(|entry| entry.get("kind"))
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        // The rule reads evidence, not raw reds: a failure triage filed under a
        // dismissive kind explained itself, and a skip was never evidence.
        let evidence: Vec<Verdict> = runs
            .iter()
            .filter_map(|run| match verdict_of(&run.result) {
                Verdict::Pass => Some(Verdict::Pass),
                Verdict::Fail if !dismissed(kind_of(run.execution_id).as_deref()) => {
                    Some(Verdict::Fail)
                }
                _ => None,
            })
            .collect();
        if !is_flaky(&evidence, rules) {
            continue;
        }
        let informative_runs: Vec<&RunRow> = runs
            .iter()
            .filter(|run| matches!(verdict_of(&run.result), Verdict::Pass | Verdict::Fail))
            .collect();
        let informative: Vec<Verdict> = informative_runs
            .iter()
            .map(|run| verdict_of(&run.result))
            .collect();
        let window = rules.window.max(1);
        let recent_rows = &informative_runs[informative_runs.len().saturating_sub(window)..];
        let recent_verdicts = &informative[informative.len().saturating_sub(window)..];
        // Reds the reader still sees above but the rule did not count, so the
        // card can say "其中 2 次已归因，未计入" instead of looking inconsistent
        // with its own failure count.
        let dismissed_failures = recent_rows
            .iter()
            .filter(|run| {
                verdict_of(&run.result) == Verdict::Fail
                    && dismissed(kind_of(run.execution_id).as_deref())
            })
            .count();
        let last_failure_verdict = recent_rows
            .iter()
            .rev()
            .find(|run| verdict_of(&run.result) == Verdict::Fail)
            .and_then(|run| kind_of(run.execution_id));
        out.push(json!({
            "case_id": case_id,
            "case_title": titles.get(&case_id).cloned().unwrap_or_default(),
            "verdict": "flaky",
            "runs": recent_rows.iter().map(|run| json!({
                "execution_id": run.execution_id,
                "attempt": run.attempt,
                "result": run.result,
                "verdict": match verdict_of(&run.result) {
                    Verdict::Pass => "pass",
                    Verdict::Fail => "fail",
                    _ => "skip",
                },
                // null 表示这条执行没归因（或归因表还不存在）。
                "failure_verdict": kind_of(run.execution_id),
            })).collect::<Vec<_>>(),
            "last_failure_verdict": last_failure_verdict,
            "transitions": transitions(recent_verdicts),
            "failures": recent_verdicts.iter().filter(|verdict| **verdict == Verdict::Fail).count(),
            "dismissed_failures": dismissed_failures,
            "passes": recent_verdicts.iter().filter(|verdict| **verdict == Verdict::Pass).count(),
            "window": window,
        }));
    }
    out.sort_by(|left, right| {
        let key = |value: &Value| {
            (
                -value.get("failures").and_then(Value::as_i64).unwrap_or(0),
                value
                    .get("case_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            )
        };
        key(left).cmp(&key(right))
    });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history(items: &[&str]) -> Vec<Verdict> {
        items.iter().map(|text| verdict_of(text)).collect()
    }

    #[test]
    fn pass_fail_pass_is_flaky() {
        assert!(is_flaky(
            &history(&["通过", "失败", "通过"]),
            &DEFAULT_RULES
        ));
    }

    #[test]
    fn a_case_that_always_fails_is_broken_not_flaky() {
        assert!(!is_flaky(
            &history(&["失败", "失败", "失败"]),
            &DEFAULT_RULES
        ));
        assert!(!is_flaky(
            &history(&["通过", "通过", "通过"]),
            &DEFAULT_RULES
        ));
    }

    #[test]
    fn skips_are_not_evidence() {
        assert!(!is_flaky(
            &history(&["跳过", "通过", "跳过", "跳过"]),
            &DEFAULT_RULES
        ));
        // The one failure still counts, but a single red is below the floor.
        assert!(!is_flaky(
            &history(&["失败", "跳过", "跳过", "跳过"]),
            &DEFAULT_RULES
        ));
    }

    /// The window is what keeps an old failure from haunting a fixed case: five
    /// passes after one red push the red out of the last five.
    #[test]
    fn the_window_forgets_old_failures() {
        let long_ago = ["失败", "通过", "通过", "通过", "通过", "通过"];
        assert!(!is_flaky(&history(&long_ago), &DEFAULT_RULES));
        // The same history with a wider window is flaky — that is what the
        // window is doing, and the mutation proves the test can see it.
        let wide = Rules {
            window: 6,
            min_failures: 1,
        };
        assert!(is_flaky(&history(&long_ago), &wide));
    }

    /// A stricter failure floor is expressible, and the plan's acceptance case
    /// (`pass, fail, pass`) is exactly what it would have hidden: with a floor of
    /// two this case is called healthy and the flaky verdict disappears.
    #[test]
    fn a_floor_of_two_would_hide_a_single_alternation() {
        let strict = Rules {
            window: 5,
            min_failures: 2,
        };
        let alternating = history(&["通过", "失败", "通过"]);
        assert!(is_flaky(&alternating, &DEFAULT_RULES));
        assert!(!is_flaky(&alternating, &strict));
    }

    #[test]
    fn report_marks_only_the_flaky_case() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL, case_id TEXT NOT NULL,
                result TEXT, duration_ms INTEGER, error_message TEXT,
                attempt INTEGER DEFAULT 1);",
        )
        .expect("schema");
        for (execution_id, case_id, result) in [
            (1, "case_a", "通过"),
            (2, "case_a", "失败"),
            (3, "case_a", "通过"),
            (1, "case_b", "失败"),
            (2, "case_b", "失败"),
            (3, "case_b", "失败"),
            (1, "case_c", "通过"),
            (2, "case_c", "通过"),
        ] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, ?2, ?3)",
                rusqlite::params![execution_id, case_id, result],
            )
            .expect("row");
        }
        let report = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(report.len(), 1, "{report:?}");
        assert_eq!(report[0]["case_id"], "case_a");
        assert_eq!(report[0]["transitions"], 2);
        assert_eq!(report[0]["runs"].as_array().map(Vec::len), Some(3));
    }

    /// The list renders ids, which nobody can read; the title from `test_cases`
    /// rides along so the row says what broke. Without the table (older or
    /// hand-built database) the field is empty and the list still works.
    #[test]
    fn each_entry_carries_the_case_title_when_there_is_one() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL, case_id TEXT NOT NULL,
                result TEXT);
            CREATE TABLE test_cases (id TEXT PRIMARY KEY, title TEXT NOT NULL);",
        )
        .expect("schema");
        for (execution_id, result) in [(1, "通过"), (2, "失败")] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', ?2)",
                rusqlite::params![execution_id, result],
            )
            .expect("row");
        }
        conn.execute(
            "INSERT INTO test_cases (id, title) VALUES ('case_a', '上电后 CAN 无应答')",
            [],
        )
        .expect("title");
        let report = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(report[0]["case_title"], "上电后 CAN 无应答");
    }

    /// Triage decisions travel with the list: each red run carries what it was
    /// filed under, and the entry says what the *last* failure was filed under —
    /// "这条 flaky 最近一次是环境问题" is the difference between a bench problem
    /// and a bug that only shows up sometimes.
    #[test]
    fn the_report_carries_what_triage_said_about_each_failure() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL, case_id TEXT NOT NULL,
                result TEXT, duration_ms INTEGER, error_message TEXT,
                attempt INTEGER DEFAULT 1);",
        )
        .expect("schema");
        for (execution_id, result) in [(1, "通过"), (2, "失败"), (3, "通过"), (4, "失败")] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', ?2)",
                rusqlite::params![execution_id, result],
            )
            .expect("row");
        }
        autotest_db::verdicts::ensure(&conn).expect("verdict table");
        autotest_db::verdicts::save(&conn, 2, "case_a", "environment", "台架掉线").expect("save");
        autotest_db::verdicts::save(&conn, 4, "case_a", "automation_bug", "断言写反")
            .expect("save");

        let report = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(report.len(), 1, "{report:?}");
        let runs = report[0]["runs"].as_array().expect("runs");
        let of = |id: i64| -> Value {
            runs.iter()
                .find(|run| run["execution_id"].as_i64() == Some(id))
                .map(|run| run["failure_verdict"].clone())
                .unwrap_or(Value::Null)
        };
        assert_eq!(of(1), Value::Null, "a green run has nothing to attribute");
        assert_eq!(of(2), json!("environment"), "{report:?}");
        assert_eq!(of(4), json!("automation_bug"), "{report:?}");
        assert_eq!(
            report[0]["last_failure_verdict"],
            json!("automation_bug"),
            "the last failure wins, not the first"
        );

        // The newest failure has no verdict yet: the entry says so instead of
        // repeating an older decision that belonged to a different run. An
        // unattributed red still counts — clearing a verdict is not dismissing
        // the red; only 环境问题 / 非缺陷 do that.
        autotest_db::verdicts::clear(&conn, 4).expect("clear");
        let again = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(again.len(), 1, "{again:?}");
        assert_eq!(again[0]["last_failure_verdict"], Value::Null, "{again:?}");
        assert_eq!(again[0]["runs"][1]["failure_verdict"], json!("environment"));
        assert_eq!(again[0]["dismissed_failures"], json!(1), "{again:?}");
    }

    /// The dismissive answers are a slice of the one vocabulary, not a second
    /// list that can drift from it.
    #[test]
    fn dismissive_kinds_stay_inside_the_vocabulary() {
        for kind in DISMISSIVE_KINDS {
            assert!(autotest_db::verdicts::is_known_kind(kind), "{kind}");
        }
        assert!(dismissed(Some("environment")));
        assert!(dismissed(Some("not_a_defect")));
        assert!(!dismissed(Some("product_bug")));
        assert!(!dismissed(Some("automation_bug")));
        assert!(!dismissed(Some("")), "an empty kind is not an answer");
        assert!(!dismissed(None), "an unattributed red still counts");
    }

    /// A red filed as the bench's or the expectation's fault is not evidence
    /// that the case is unstable: pass / bench-red is not flaky, and telling
    /// triage it was the case's own problem brings the case back.
    #[test]
    fn a_red_run_filed_as_the_bench_does_not_make_a_case_flaky() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL, case_id TEXT NOT NULL,
                result TEXT);",
        )
        .expect("schema");
        for (execution_id, result) in [(1, "通过"), (2, "失败")] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', ?2)",
                rusqlite::params![execution_id, result],
            )
            .expect("row");
        }
        autotest_db::verdicts::ensure(&conn).expect("verdict table");

        // Unattributed: the list says flaky — nobody has excused the red yet.
        let untriaged = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(untriaged.len(), 1, "{untriaged:?}");
        assert_eq!(untriaged[0]["dismissed_failures"], json!(0));

        autotest_db::verdicts::save(&conn, 2, "case_a", "environment", "台架掉线").expect("save");
        let excused = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert!(excused.is_empty(), "bench red is not flaky: {excused:?}");

        autotest_db::verdicts::save(&conn, 2, "case_a", "product_bug", "").expect("save");
        let explained = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(explained.len(), 1, "{explained:?}");
        assert_eq!(explained[0]["last_failure_verdict"], json!("product_bug"));

        autotest_db::verdicts::save(&conn, 2, "case_a", "not_a_defect", "").expect("save");
        let wrong_expectation = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert!(
            wrong_expectation.is_empty(),
            "a wrong expectation is not a flaky case: {wrong_expectation:?}"
        );

        autotest_db::verdicts::clear(&conn, 2).expect("clear");
        let cleared = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(
            cleared.len(),
            1,
            "undoing the triage restores the red: {cleared:?}"
        );
        assert_eq!(cleared[0]["last_failure_verdict"], Value::Null);
    }

    /// A case that stays on the list with the bench red inside its window says
    /// how many of the reds it shows were not counted — the card's failure count
    /// includes them, the rule did not.
    #[test]
    fn the_entry_counts_the_reds_triage_explained_away() {
        let conn = rusqlite::Connection::open_in_memory().expect("memory db");
        conn.execute_batch(
            "CREATE TABLE execution_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                execution_id INTEGER NOT NULL, case_id TEXT NOT NULL,
                result TEXT);",
        )
        .expect("schema");
        for (execution_id, result) in [(1, "通过"), (2, "失败"), (3, "通过"), (4, "失败")] {
            conn.execute(
                "INSERT INTO execution_cases (execution_id, case_id, result) VALUES (?1, 'case_a', ?2)",
                rusqlite::params![execution_id, result],
            )
            .expect("row");
        }
        autotest_db::verdicts::ensure(&conn).expect("verdict table");
        autotest_db::verdicts::save(&conn, 2, "case_a", "environment", "台架掉线").expect("save");
        autotest_db::verdicts::save(&conn, 4, "case_a", "automation_bug", "").expect("save");

        let report = verdicts(&conn, &DEFAULT_RULES).expect("verdicts");
        assert_eq!(report.len(), 1, "{report:?}");
        assert_eq!(report[0]["failures"], json!(2), "{report:?}");
        assert_eq!(report[0]["dismissed_failures"], json!(1), "{report:?}");
        assert_eq!(report[0]["passes"], json!(2), "{report:?}");
        assert_eq!(report[0]["last_failure_verdict"], json!("automation_bug"));
    }
}
