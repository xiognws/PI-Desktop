//! Preparing AutoTest storage from the host side.
//!
//! These run against real files in the test store directory: the point of the
//! module is which file is opened and what shape it ends up in, and an in-memory
//! database cannot show the checkout/legacy path rule.

use super::{
    bugs, cases, executions, paths, pending, plans, projects, read, requirements, run_status, runs,
    scripts, storage,
};
use crate::test_temp::store_dir;

fn write_legacy_project_db(data_dir: &std::path::Path, id: &str) -> std::path::PathBuf {
    let dir = paths::projects_dir(data_dir).join(id);
    std::fs::create_dir_all(&dir).unwrap();
    let db = dir.join("data.db");
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE scripts (
            id TEXT PRIMARY KEY,
            case_id TEXT,
            name TEXT NOT NULL,
            content TEXT
        );
        CREATE TABLE executions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            passed INTEGER DEFAULT 0
        );
        INSERT INTO scripts (id, name, content) VALUES ('s1', 'old.py', 'x');
        INSERT INTO executions (name, passed) VALUES ('回归', 2);
        "#,
    )
    .unwrap();
    db
}

#[test]
fn a_fresh_data_dir_gets_a_platform_database_and_no_projects() {
    let dir = store_dir("autotest-storage-fresh");
    let data_dir = dir.path();
    let report = storage::ensure_storage(data_dir).unwrap();
    assert!(report.platform_changed);
    assert_eq!(report.platform_schema_version, autotest_db::SCHEMA_VERSION);
    assert_eq!(
        std::path::Path::new(&report.platform_db),
        paths::platform_db(data_dir)
    );
    assert!(std::path::Path::new(&report.platform_db).is_file());
    assert!(report.projects.is_empty());
    assert!(report.failed.is_empty());

    // Second call: the version gate answers without a write.
    let again = storage::ensure_storage(data_dir).unwrap();
    assert!(!again.platform_changed);
}

#[test]
fn the_checkout_tree_wins_once_it_exists() {
    let dir = store_dir("autotest-storage-checkout");
    let data_dir = dir.path();
    std::fs::create_dir_all(data_dir.join("AutoTest").join("frameworks").join(".git")).unwrap();
    let report = storage::ensure_storage(data_dir).unwrap();
    let expected = data_dir
        .join("AutoTest")
        .join("frameworks")
        .join("autotest-data")
        .join("platform.db");
    assert_eq!(std::path::Path::new(&report.platform_db), expected);
    assert!(expected.is_file());
}

#[test]
fn an_old_project_database_is_prepared_and_its_rows_survive() {
    let dir = store_dir("autotest-storage-project");
    let data_dir = dir.path();
    let db = write_legacy_project_db(data_dir, "proj_a");

    let report = storage::ensure_storage(data_dir).unwrap();
    assert_eq!(report.projects.len(), 1);
    let project = &report.projects[0];
    assert_eq!(project.id, "proj_a");
    assert_eq!(project.from, 0);
    assert_eq!(project.to, autotest_db::SCHEMA_VERSION);
    assert!(project.changed);

    let conn = rusqlite::Connection::open(&db).unwrap();
    let (name, passed): (String, i64) = conn
        .query_row(
            "SELECT s.name, e.passed FROM scripts s, executions e WHERE s.id = 's1' AND e.name = '回归'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!((name.as_str(), passed), ("old.py", 2));
    // A column only the new schema has.
    let columns: Vec<String> = conn
        .prepare("PRAGMA table_info(executions)")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(1))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(columns.iter().any(|name| name == "skipped"));

    let again = storage::ensure_storage(data_dir).unwrap();
    assert!(!again.projects[0].changed);
}

#[test]
fn a_project_written_by_a_newer_build_is_reported_not_forced() {
    let dir = store_dir("autotest-storage-newer");
    let data_dir = dir.path();
    let db = write_legacy_project_db(data_dir, "proj_future");
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute_batch("PRAGMA user_version = 99;").unwrap();
    drop(conn);

    let report = storage::ensure_storage(data_dir).unwrap();
    // The platform database is still prepared; the newer project is reported.
    assert_eq!(report.platform_schema_version, autotest_db::SCHEMA_VERSION);
    assert!(report.projects.is_empty());
    assert_eq!(report.failed.len(), 1);
    assert!(
        report.failed[0].contains("proj_future"),
        "{:?}",
        report.failed
    );
    assert!(report.failed[0].contains("v99"), "{:?}", report.failed);
}

#[test]
fn a_project_id_must_be_a_plain_path_segment() {
    let data_dir = std::path::Path::new("C:/data");
    assert!(paths::project_db(data_dir, "proj_123").is_some());
    for bad in ["", ".", "..", "../evil", "a/b", "a\\b"] {
        assert!(paths::project_db(data_dir, bad).is_none(), "{bad}");
    }
}

fn write_project(data_dir: &std::path::Path, id: &str, name: &str) -> std::path::PathBuf {
    let dir = paths::projects_dir(data_dir).join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("project.json"),
        format!(r#"{{"name":"{name}","description":"d","type":"ECU"}}"#),
    )
    .unwrap();
    dir
}

#[test]
fn the_project_list_is_every_registered_directory_in_name_order() {
    let dir = store_dir("autotest-projects-list");
    let data_dir = dir.path();
    // A projects root that does not exist yet is an empty list.
    assert!(projects::list(data_dir).unwrap().is_empty());

    write_project(data_dir, "proj_b", "Beta");
    write_project(data_dir, "proj_a", "Alpha");
    // No project.json: not a project, skipped like the engine skips it.
    std::fs::create_dir_all(paths::projects_dir(data_dir).join("proj_empty")).unwrap();
    // A project.json that is not an object cannot carry an id, skipped.
    let broken = paths::projects_dir(data_dir).join("proj_broken");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(broken.join("project.json"), "[]").unwrap();

    let listed = projects::list(data_dir).unwrap();
    let ids: Vec<&str> = listed
        .iter()
        .map(|item| item["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["proj_a", "proj_b"]);
    assert_eq!(listed[0]["name"], "Alpha");
    assert_eq!(listed[0]["type"], "ECU");
}

#[test]
fn case_stats_counts_from_the_project_database_and_prepares_it_first() {
    let dir = store_dir("autotest-projects-stats");
    let data_dir = dir.path();
    let project = write_project(data_dir, "proj_stats", "Stats");
    // No data.db yet: zero of both, not an error.
    let empty = projects::case_stats(data_dir, "proj_stats").unwrap();
    assert_eq!((empty.case_count, empty.execution_count), (0, 0));

    // An old file: the count must create the tables it reads (the host owns
    // the schema — ADR 0495) instead of failing on a missing table.
    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute_batch("CREATE TABLE scripts (id TEXT PRIMARY KEY, name TEXT NOT NULL);")
        .unwrap();
    drop(conn);
    let widened = projects::case_stats(data_dir, "proj_stats").unwrap();
    assert_eq!((widened.case_count, widened.execution_count), (0, 0));

    let conn = rusqlite::Connection::open(project.join("data.db")).unwrap();
    conn.execute_batch(
        r#"
        INSERT INTO test_cases (id, title) VALUES ('c1', '一'), ('c2', '二');
        INSERT INTO executions (name, passed) VALUES ('run', 1);
        "#,
    )
    .unwrap();
    drop(conn);

    let stats = projects::case_stats(data_dir, "proj_stats").unwrap();
    assert_eq!((stats.case_count, stats.execution_count), (2, 1));
    let json = serde_json::Value::from(stats);
    assert_eq!(json["case_count"], 2);
    assert_eq!(json["execution_count"], 1);
}

#[test]
fn an_unknown_or_unsafe_project_id_is_not_found() {
    let dir = store_dir("autotest-projects-unknown");
    let data_dir = dir.path();
    write_project(data_dir, "proj_real", "Real");
    for bad in ["proj_missing", "..", "../x", ""] {
        let error = projects::case_stats(data_dir, bad).unwrap_err();
        assert!(
            matches!(error, read::ReadError::NotFound(_)),
            "{bad}: {error:?}"
        );
    }
}

/// A project with a database already prepared, ready for rows.
fn seeded_project(data_dir: &std::path::Path, id: &str) -> std::path::PathBuf {
    let dir = write_project(data_dir, id, "Seeded");
    let conn = autotest_db::open(&dir.join("data.db")).unwrap();
    autotest_db::ensure_project(&conn).unwrap();
    dir
}

mod case_list;
mod records;
mod workflows;
