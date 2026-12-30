//! Schema preparation against in-memory and temporary files.
//!
//! The cases that matter are the three shapes a user's data arrives in: a new
//! file, a file an older build created (tables without the columns the code
//! reads today, `user_version = 0`), and a file a newer build wrote.

use super::*;

fn table_names(conn: &Connection) -> Vec<String> {
    let mut statement = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .unwrap();
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<std::result::Result<Vec<_>, _>>()
        .unwrap();
    rows
}

fn columns(conn: &Connection, table: &str) -> Vec<String> {
    table_columns(conn, table).unwrap()
}

fn temp_dir(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "autotest-db-{name}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn a_new_platform_database_is_created_at_the_current_version() {
    let conn = Connection::open_in_memory().unwrap();
    let prepared = ensure_platform(&conn).unwrap();
    assert_eq!(prepared.from, 0);
    assert_eq!(prepared.to, SCHEMA_VERSION);
    assert!(prepared.changed());
    assert_eq!(version(&conn).unwrap(), SCHEMA_VERSION);

    let tables = table_names(&conn);
    for expected in [
        "projects",
        "modules",
        "test_points",
        "test_cases",
        "case_versions",
        "scripts",
        "test_plans",
        "executions",
        "execution_cases",
        "reports",
        "requirements",
    ] {
        assert!(
            tables.iter().any(|name| name == expected),
            "missing {expected}"
        );
    }

    let again = ensure_platform(&conn).unwrap();
    assert_eq!(again.from, SCHEMA_VERSION);
    assert!(!again.changed(), "a current database is not touched again");
}

#[test]
fn a_new_project_database_has_every_table_the_code_reads() {
    let conn = Connection::open_in_memory().unwrap();
    let prepared = ensure_project(&conn).unwrap();
    assert_eq!(prepared.to, SCHEMA_VERSION);

    let tables = table_names(&conn);
    for expected in [
        "modules",
        "test_cases",
        "case_versions",
        "scripts",
        "test_plans",
        "executions",
        "execution_cases",
        "reports",
        "requirements",
        "execution_events",
        "agent_calls",
        "plan_fires",
        "resources",
        "resource_leases",
        "stage_adapters",
        "stage_manual",
        "prompt_overrides",
        "workflow_runs",
        "workflow_steps",
        "workflow_decisions",
        "knowledge_records",
        "bugs",
        "bug_occurrences",
    ] {
        assert!(
            tables.iter().any(|name| name == expected),
            "missing {expected}"
        );
    }

    let executions = columns(&conn, "executions");
    for expected in [
        "executor",
        "channel",
        "replay_hits",
        "model_calls",
        "skipped",
    ] {
        assert!(
            executions.iter().any(|name| name == expected),
            "executions.{expected}"
        );
    }
    let plans = columns(&conn, "test_plans");
    for expected in [
        "case_ids",
        "next_run_at",
        "resource_requirements",
        "max_attempts",
    ] {
        assert!(
            plans.iter().any(|name| name == expected),
            "test_plans.{expected}"
        );
    }
    assert!(columns(&conn, "scripts")
        .iter()
        .any(|name| name == "resources"));
    assert!(columns(&conn, "test_cases")
        .iter()
        .any(|name| name == "version"));
    assert!(columns(&conn, "execution_cases")
        .iter()
        .any(|name| name == "attempt"));
    for expected in ["signature", "occurrences", "last_run_id", "last_seen_at"] {
        assert!(
            columns(&conn, "bugs").iter().any(|name| name == expected),
            "bugs.{expected}"
        );
    }

    let again = ensure_project(&conn).unwrap();
    assert!(!again.changed());
}

#[test]
fn an_old_project_database_is_widened_without_losing_rows() {
    // The narrow tables an early build created: no executor columns, no
    // plan_fires/resources/adapters, no scripts.filepath.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE scripts (
            id TEXT PRIMARY KEY,
            case_id TEXT,
            name TEXT NOT NULL,
            language TEXT DEFAULT 'python',
            content TEXT,
            status TEXT DEFAULT '就绪',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE test_cases (
            id TEXT PRIMARY KEY,
            module_id TEXT,
            title TEXT NOT NULL,
            precondition TEXT,
            steps TEXT,
            expected TEXT,
            case_type TEXT DEFAULT '正向',
            priority TEXT DEFAULT '中',
            status TEXT DEFAULT '未执行',
            tags TEXT DEFAULT '[]',
            favorite BOOLEAN DEFAULT 0,
            review_status TEXT DEFAULT '待评审',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE executions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            plan_id TEXT,
            name TEXT NOT NULL,
            total INTEGER DEFAULT 0,
            passed INTEGER DEFAULT 0,
            failed INTEGER DEFAULT 0,
            running INTEGER DEFAULT 0,
            status TEXT DEFAULT '执行中',
            started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            finished_at TIMESTAMP
        );
        CREATE TABLE execution_cases (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            execution_id INTEGER NOT NULL,
            case_id TEXT NOT NULL,
            result TEXT DEFAULT '未执行',
            duration_ms INTEGER,
            error_message TEXT
        );
        CREATE TABLE test_plans (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT DEFAULT '',
            cron TEXT,
            case_count INTEGER DEFAULT 0,
            last_run TIMESTAMP,
            last_result TEXT,
            status TEXT DEFAULT 'enabled',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO scripts (id, name, content) VALUES ('s1', 'login.py', 'print(1)');
        INSERT INTO test_cases (id, title) VALUES ('c1', '登录');
        INSERT INTO executions (name, total, passed) VALUES ('夜间回归', 3, 2);
        "#,
    )
    .unwrap();
    assert_eq!(version(&conn).unwrap(), 0);

    let prepared = ensure_project(&conn).unwrap();
    assert_eq!(prepared.from, 0);
    assert_eq!(version(&conn).unwrap(), SCHEMA_VERSION);
    assert!(prepared
        .changes
        .iter()
        .any(|step| step == "scripts.filepath"));
    assert!(prepared
        .changes
        .iter()
        .any(|step| step == "executions.skipped"));
    assert!(prepared
        .changes
        .iter()
        .any(|step| step == "test_plans.case_ids"));

    // Existing rows survive untouched; the new columns carry their defaults.
    let (name, content, filepath): (String, String, Option<String>) = conn
        .query_row(
            "SELECT name, content, filepath FROM scripts WHERE id = 's1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(name, "login.py");
    assert_eq!(content, "print(1)");
    assert_eq!(
        filepath, None,
        "the backfill is the engine's step, not the schema's"
    );

    let (passed, skipped): (i64, i64) = conn
        .query_row(
            "SELECT passed, skipped FROM executions WHERE name = '夜间回归'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((passed, skipped), (2, 0));

    let tables = table_names(&conn);
    for expected in [
        "plan_fires",
        "resources",
        "stage_adapters",
        "agent_calls",
        "workflow_runs",
        "bugs",
        "bug_occurrences",
        "execution_verdicts",
    ] {
        assert!(
            tables.iter().any(|name| name == expected),
            "missing {expected}"
        );
    }

    // Second run is a no-op: the version gate skips the DDL.
    assert!(!ensure_project(&conn).unwrap().changed());
}

#[test]
fn a_database_from_a_newer_build_is_refused_not_downgraded() {
    let conn = Connection::open_in_memory().unwrap();
    stamp(&conn, SCHEMA_VERSION + 7).unwrap();
    let platform = ensure_platform(&conn).unwrap_err();
    assert!(matches!(
        platform,
        Error::NewerSchema { found, supported } if found == SCHEMA_VERSION + 7 && supported == SCHEMA_VERSION
    ));
    let project = ensure_project(&conn).unwrap_err();
    assert!(matches!(project, Error::NewerSchema { .. }));
    assert_eq!(
        version(&conn).unwrap(),
        SCHEMA_VERSION + 7,
        "the file is left as it was"
    );
}

#[test]
fn open_creates_the_directory_and_keeps_the_engine_pragmas() {
    let dir = temp_dir("open");
    let path = dir.join("nested").join("platform.db");
    let conn = open(&path).unwrap();
    ensure_platform(&conn).unwrap();
    let journal: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .unwrap();
    assert_eq!(journal.to_lowercase(), "wal");
    drop(conn);
    assert!(path.is_file());
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_v1_project_file_gains_the_workflow_tables_on_the_next_prepare() {
    // A project database the previous build prepared: v1 tables, stamped 1,
    // with a run row in a `workflow_runs` table the engine created itself.
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE test_cases (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO test_cases (id, title) VALUES ('c1', '登录');
        CREATE TABLE workflow_runs (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            module TEXT DEFAULT '',
            requirement_ref TEXT DEFAULT '',
            stage TEXT DEFAULT 'created',
            status TEXT DEFAULT 'running',
            session_id TEXT DEFAULT '',
            created_at TEXT,
            updated_at TEXT
        );
        INSERT INTO workflow_runs (id, project_id, created_at)
        VALUES ('wf-old', 'p1', '2026-01-01T00:00:00');
        "#,
    )
    .unwrap();
    stamp(&conn, 1).unwrap();

    let prepared = ensure_project(&conn).unwrap();
    assert_eq!(prepared.from, 1);
    assert_eq!(prepared.to, SCHEMA_VERSION);
    assert_eq!(
        prepared.changes,
        vec![
            "workflow schema v2".to_string(),
            "failure verdict schema v3".to_string()
        ],
        "a v1 file runs the steps it is missing, in order"
    );

    let tables = table_names(&conn);
    for expected in [
        "workflow_runs",
        "workflow_steps",
        "workflow_decisions",
        "knowledge_records",
        "bugs",
        "bug_occurrences",
        "execution_verdicts",
    ] {
        assert!(
            tables.iter().any(|name| name == expected),
            "missing {expected}"
        );
    }
    // The row the engine wrote is still there.
    let kept: String = conn
        .query_row(
            "SELECT id FROM workflow_runs WHERE id = 'wf-old'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(kept, "wf-old");
    // And the case row from v1 survived the walk.
    let cases: i64 = conn
        .query_row("SELECT COUNT(*) FROM test_cases", [], |row| row.get(0))
        .unwrap();
    assert_eq!(cases, 1);
    assert!(!ensure_project(&conn).unwrap().changed());
}

/// A file a v2 build prepared (the workflow tables are there, the verdict table
/// is not) only runs the v3 step — it must not replay v1 or v2.
#[test]
fn a_v2_project_file_gains_the_verdict_table_on_the_next_prepare() {
    let conn = Connection::open_in_memory().unwrap();
    let fresh = ensure_project(&conn).unwrap();
    assert_eq!(fresh.to, SCHEMA_VERSION);
    // Roll the file back to the v2 shape: same rows, one table short.
    conn.execute_batch("DROP TABLE execution_verdicts;")
        .unwrap();
    stamp(&conn, 2).unwrap();

    let prepared = ensure_project(&conn).unwrap();
    assert_eq!(prepared.from, 2);
    assert_eq!(prepared.to, SCHEMA_VERSION);
    assert_eq!(
        prepared.changes,
        vec!["failure verdict schema v3".to_string()],
        "a v2 file runs only the v3 step"
    );
    assert!(
        table_names(&conn)
            .iter()
            .any(|name| name == "execution_verdicts"),
        "the verdict table is back"
    );
    assert!(!ensure_project(&conn).unwrap().changed());
}

/// A v3 file (the verdict table is there, the defect column is not) gains the
/// link on the next prepare, and an existing decision survives untouched.
#[test]
fn a_v3_project_file_gains_the_defect_column_on_the_next_prepare() {
    let conn = Connection::open_in_memory().unwrap();
    ensure_project(&conn).unwrap();
    conn.execute_batch(
        "DROP TABLE execution_verdicts;
         CREATE TABLE execution_verdicts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            execution_id INTEGER NOT NULL,
            case_id TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL);
         INSERT INTO execution_verdicts (execution_id, kind, created_at, updated_at)
         VALUES (7, 'product_bug', '2026-12-22T10:00:00', '2026-12-22T10:00:00');",
    )
    .unwrap();
    stamp(&conn, 3).unwrap();

    let prepared = ensure_project(&conn).unwrap();
    assert_eq!(prepared.from, 3);
    assert_eq!(prepared.to, SCHEMA_VERSION);
    assert_eq!(
        prepared.changes,
        vec!["execution_verdicts.defect_id".to_string()]
    );
    assert!(columns(&conn, "execution_verdicts")
        .iter()
        .any(|name| name == "defect_id"));
    let (kind, defect): (String, String) = conn
        .query_row(
            "SELECT kind, defect_id FROM execution_verdicts WHERE execution_id = 7",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(kind, "product_bug");
    assert_eq!(defect, "", "an existing decision has no defect yet");
    assert!(!ensure_project(&conn).unwrap().changed());
}
