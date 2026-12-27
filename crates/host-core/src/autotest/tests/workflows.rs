use super::*;

// ---------------------------------------------------------------------------
// Writes (ADR 0413 step D2): projects and requirements, on real files.
// ---------------------------------------------------------------------------

#[test]
fn a_project_created_by_the_host_is_a_directory_a_database_and_a_registry() {
    let dir = store_dir("autotest-write-create");
    let data_dir = dir.path();
    let created = projects::create(
        data_dir,
        &serde_json::json!({ "name": "整车回归", "description": "夜间", "type": "ECU" }),
    )
    .unwrap();
    let id = created["id"].as_str().unwrap();
    assert!(id.starts_with("proj_"));
    let project_dir = paths::projects_dir(data_dir).join(id);
    assert!(project_dir.join("project.json").is_file());
    for sub in ["specs", "cases", "scripts", "executions", "reports"] {
        assert!(project_dir.join(sub).is_dir(), "{sub} directory");
    }
    // The database exists at this build's schema, so the first read needs no
    // repair and the list sees the project with its id attached.
    let conn = autotest_db::open(&project_dir.join("data.db")).unwrap();
    assert_eq!(
        autotest_db::version(&conn).unwrap(),
        autotest_db::SCHEMA_VERSION
    );
    let listed = projects::list(data_dir).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], id);
    assert_eq!(listed[0]["name"], "整车回归");
}

#[test]
fn patching_a_project_renames_it_and_an_empty_name_is_refused() {
    let dir = store_dir("autotest-write-patch");
    let data_dir = dir.path();
    let created = projects::create(data_dir, &serde_json::json!({ "name": "旧名" })).unwrap();
    let id = created["id"].as_str().unwrap();
    let updated = projects::patch(
        data_dir,
        id,
        &serde_json::json!({ "name": " 新名 ", "description": " 说明 " }),
    )
    .unwrap();
    assert_eq!(updated["name"], "新名");
    assert_eq!(updated["description"], "说明");
    assert_eq!(updated["id"], id);
    let error = projects::patch(data_dir, id, &serde_json::json!({ "name": "   " })).unwrap_err();
    assert!(matches!(error, read::ReadError::Invalid(_)));
    // The file carries the new name and never the id.
    let text = std::fs::read_to_string(paths::projects_dir(data_dir).join(id).join("project.json"))
        .unwrap();
    let on_disk: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(on_disk["name"], "新名");
    assert!(on_disk.get("id").is_none());
}

#[test]
fn deleting_a_project_needs_the_confirmation_and_moves_it_to_the_trash() {
    let dir = store_dir("autotest-write-delete");
    let data_dir = dir.path();
    let created = projects::create(data_dir, &serde_json::json!({ "name": "待删" })).unwrap();
    let id = created["id"].as_str().unwrap();
    let refused = projects::delete(data_dir, id, "wrong").unwrap_err();
    assert!(matches!(refused, read::ReadError::Invalid(_)));
    assert!(
        paths::projects_dir(data_dir).join(id).is_dir(),
        "a wrong confirmation must not move the project"
    );
    let deleted = projects::delete(data_dir, id, id).unwrap();
    let trashed = deleted["trashed_to"].as_str().unwrap();
    assert!(std::path::Path::new(trashed).join("project.json").is_file());
    assert!(!paths::projects_dir(data_dir).join(id).exists());
    assert!(projects::list(data_dir).unwrap().is_empty());
}

#[test]
fn a_requirement_upload_writes_the_file_and_its_row_and_a_reupload_replaces_it() {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};

    let dir = store_dir("autotest-write-requirement");
    let data_dir = dir.path();
    let created = projects::create(data_dir, &serde_json::json!({ "name": "需求" })).unwrap();
    let id = created["id"].as_str().unwrap();

    let first = "需求正文".as_bytes();
    let uploaded = requirements::upload(data_dir, id, "spec.md", &B64.encode(first)).unwrap();
    assert_eq!(uploaded["filename"], "spec.md");
    assert_eq!(uploaded["size"], first.len() as i64);
    let file = paths::projects_dir(data_dir)
        .join(id)
        .join("specs")
        .join("spec.md");
    assert!(file.is_file());
    let listed = requirements::list(data_dir, id).unwrap();
    assert_eq!(listed["requirements"].as_array().unwrap().len(), 1);

    // Re-upload under the same name replaces the row instead of adding one.
    let second = "新的需求正文".as_bytes();
    requirements::upload(data_dir, id, "spec.md", &B64.encode(second)).unwrap();
    let listed = requirements::list(data_dir, id).unwrap();
    assert_eq!(listed["requirements"].as_array().unwrap().len(), 1);
    assert_eq!(
        std::fs::read(&file).unwrap(),
        second,
        "the file on disk is the newer upload"
    );

    // A path in the name is reduced to its last segment; `..` is refused.
    let moved = requirements::upload(data_dir, id, "C:\\tmp\\other.md", &B64.encode("x")).unwrap();
    assert_eq!(moved["filename"], "other.md");
    let refused = requirements::upload(data_dir, id, "..", &B64.encode("x")).unwrap_err();
    assert!(matches!(refused, read::ReadError::Invalid(_)));

    // Delete removes both halves; a second delete has nothing left to say.
    let removed = requirements::delete(data_dir, id, "spec.md").unwrap();
    assert_eq!(removed["file_removed"], true);
    assert_eq!(removed["records_removed"], 1);
    assert!(!file.exists());
    let gone = requirements::delete(data_dir, id, "spec.md").unwrap_err();
    assert!(matches!(gone, read::ReadError::NotFound(_)));
}

#[test]
fn a_case_created_by_the_host_is_listed_and_edited_with_its_version_trail() {
    let dir = store_dir("autotest-write-case");
    let data_dir = dir.path();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "用例项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();

    let created = cases::create(
        data_dir,
        project_id,
        &serde_json::json!({
            "name": "电压上限", "module": "电源", "steps": ["上电", "读电压"],
            "expected": "3.65V", "tags": ["边界"], "priority": "高"
        }),
    )
    .unwrap();
    let case_id = created["id"].as_str().unwrap();
    assert!(case_id.starts_with("case_"));
    assert_eq!(created["message"], "创建成功");

    let listed = cases::list(data_dir, project_id).unwrap();
    assert_eq!(listed["total"], 1);
    assert_eq!(listed["cases"][0]["name"], "电压上限");
    assert_eq!(listed["cases"][0]["tags"][0], "边界");
    assert_eq!(listed["cases"][0]["version"], 1);

    // The PUT leaves unmentioned fields alone and appends one version row.
    cases::update(
        data_dir,
        project_id,
        case_id,
        &serde_json::json!({ "name": "电压上限（改）", "priority": "高", "status": "未执行" }),
    )
    .unwrap();
    let after = cases::get(data_dir, project_id, case_id).unwrap();
    assert_eq!(after["name"], "电压上限（改）");
    let conn = autotest_db::open(
        &paths::projects_dir(data_dir)
            .join(project_id)
            .join("data.db"),
    )
    .unwrap();
    let versions: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM case_versions WHERE case_id = ?1 AND author = '人工'",
            [case_id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(versions, 1);

    cases::delete(data_dir, project_id, case_id).unwrap();
    let gone = cases::get(data_dir, project_id, case_id).unwrap_err();
    assert!(matches!(gone, read::ReadError::NotFound(_)));
}

#[test]
fn a_script_created_by_the_host_lands_in_the_checkout_target_and_saves_through() {
    let dir = store_dir("autotest-write-script");
    let data_dir = dir.path();
    std::fs::create_dir_all(data_dir.join("AutoTest").join("frameworks").join(".git")).unwrap();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "脚本项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();

    let created = scripts::create(
        data_dir,
        project_id,
        &serde_json::json!({ "name": "script_1.py", "language": "python", "content": "assert True\n" }),
    )
    .unwrap();
    let script_id = created["id"].as_str().unwrap();
    assert!(script_id.starts_with("script_"));
    let expected_file = data_dir
        .join("AutoTest")
        .join("frameworks")
        .join("target")
        .join("脚本项目")
        .join("script_1.py");
    assert!(expected_file.is_file());
    assert_eq!(
        std::fs::read_to_string(&expected_file).unwrap(),
        "assert True\n"
    );

    let saved = scripts::save_content(data_dir, project_id, script_id, "assert 1 == 1\n").unwrap();
    assert_eq!(saved["ok"], true);
    assert_eq!(
        std::fs::read_to_string(&expected_file).unwrap(),
        "assert 1 == 1\n"
    );

    // Resources: an unknown bench is refused; a registered one is stored.
    let refused = scripts::set_resources(
        data_dir,
        project_id,
        script_id,
        &serde_json::json!(["没有这个台架"]),
    )
    .unwrap_err();
    assert!(matches!(refused, read::ReadError::Invalid(_)));
    let conn = autotest_db::open(
        &paths::projects_dir(data_dir)
            .join(project_id)
            .join("data.db"),
    )
    .unwrap();
    conn.execute(
        "INSERT INTO resources (id, name, enabled) VALUES ('res_a', '台架A', 1)",
        [],
    )
    .unwrap();
    let stored = scripts::set_resources(
        data_dir,
        project_id,
        script_id,
        &serde_json::json!(["台架A"]),
    )
    .unwrap();
    assert_eq!(stored["resources"][0], "台架A");

    // Without the checkout a script cannot be created at all.
    let other = store_dir("autotest-write-script-norepo");
    let other_data = other.path();
    let bare = projects::create(other_data, &serde_json::json!({ "name": "无仓库" })).unwrap();
    let blocked = scripts::create(
        other_data,
        bare["id"].as_str().unwrap(),
        &serde_json::json!({ "name": "x.py", "content": "" }),
    )
    .unwrap_err();
    assert!(matches!(blocked, read::ReadError::Conflict(_)));
}

// ---------------------------------------------------------------------------
// State writes (ADR 0413 step D3): defect transitions, a decision, a plan.
// ---------------------------------------------------------------------------

pub(super) fn seed_run_and_bug(data_dir: &std::path::Path, project_id: &str) {
    let db = paths::projects_dir(data_dir)
        .join(project_id)
        .join("data.db");
    let conn = autotest_db::open(&db).unwrap();
    conn.execute_batch(
        "INSERT INTO workflow_runs (id, project_id, module, stage, status, updated_at) \
         VALUES ('run_1', 'proj_x', 'power', 'report', 'waiting_human', '2026-01-01T00:00:00');",
    )
    .ok();
    conn.execute(
        "INSERT OR REPLACE INTO workflow_runs (id, project_id, module, stage, status, updated_at) \
         VALUES ('run_1', ?1, 'power', 'report', 'waiting_human', '2026-01-01T00:00:00')",
        [project_id],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bugs (id, run_id, title, status, last_seen_at, created_at) \
         VALUES ('bug_1', 'run_1', '电压越界', 'open', '2026-01-01T00:00:00', '2026-01-01T00:00:00')",
        [],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO bug_occurrences (bug_id, run_id, script_name, execution_id, created_at) \
         VALUES ('bug_1', 'run_1', 'script_1.py', '1', '2026-01-01T00:00:00')",
        [],
    )
    .unwrap();
}

#[test]
fn defect_transitions_are_per_ticket_and_a_bad_status_is_refused() {
    let dir = store_dir("autotest-write-bugs");
    let data_dir = dir.path();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "缺陷项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();
    seed_run_and_bug(data_dir, project_id);

    let updated = bugs::update_status(data_dir, project_id, "bug_1", "fixed").unwrap();
    assert_eq!(updated["summary"], "bug_1 → fixed");
    assert_eq!(updated["data"]["status"], "fixed");

    let bad = bugs::update_status(data_dir, project_id, "bug_1", "gone").unwrap_err();
    assert!(matches!(bad, read::ReadError::Invalid(_)));
    let missing = bugs::update_status(data_dir, project_id, "bug_nope", "fixed").unwrap_err();
    assert!(matches!(missing, read::ReadError::NotFound(_)));

    // Batch: one real ticket and one unknown id; the real one still moves.
    let batch = bugs::update_status_batch(
        data_dir,
        project_id,
        "verified",
        &["bug_1".to_string(), "bug_nope".to_string()],
    )
    .unwrap();
    assert_eq!(batch["data"]["updated"][0], "bug_1");
    assert_eq!(batch["data"]["failed"].as_array().unwrap().len(), 1);
    assert_eq!(batch["summary"], "1 张缺陷单 → verified，1 张失败");
    let empty = bugs::update_status_batch(data_dir, project_id, "fixed", &[]).unwrap_err();
    assert!(matches!(empty, read::ReadError::Invalid(_)));
}

#[test]
fn deciding_a_pending_approval_closes_it_and_moves_the_run_back() {
    let dir = store_dir("autotest-write-decide");
    let data_dir = dir.path();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "审批项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();
    seed_run_and_bug(data_dir, project_id);
    let db = paths::projects_dir(data_dir)
        .join(project_id)
        .join("data.db");
    let conn = autotest_db::open(&db).unwrap();
    conn.execute(
        "INSERT INTO workflow_decisions (id, run_id, prompt, options, status, created_at) \
         VALUES ('dec_1', 'run_1', '继续吗', '[\"继续\",\"停止\"]', 'waiting', '2026-01-01T00:00:00')",
        [],
    )
    .unwrap();
    drop(conn);

    let decided =
        pending::decide(data_dir, project_id, "run_1", "dec_1", "继续", "看过了").unwrap();
    assert_eq!(decided["data"]["status"], "decided");
    assert_eq!(decided["summary"], "已记录确认: 继续");

    let conn = autotest_db::open(&db).unwrap();
    let (answer, note, status): (String, String, String) = conn
        .query_row(
            "SELECT answer, note, status FROM workflow_decisions WHERE id = 'dec_1'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!((answer.as_str(), status.as_str()), ("继续", "decided"));
    assert_eq!(note, "看过了");
    let run_status: String = conn
        .query_row(
            "SELECT status FROM workflow_runs WHERE id = 'run_1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(run_status, "running");

    let missing =
        pending::decide(data_dir, project_id, "run_1", "dec_nope", "继续", "").unwrap_err();
    assert!(matches!(missing, read::ReadError::NotFound(_)));
    let missing_run =
        pending::decide(data_dir, project_id, "run_nope", "dec_1", "继续", "").unwrap_err();
    assert!(matches!(missing_run, read::ReadError::NotFound(_)));
}

#[test]
fn a_plan_is_validated_and_scheduled_by_the_shared_cron_parser() {
    let dir = store_dir("autotest-write-plans");
    let data_dir = dir.path();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "计划项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();

    let created = plans::create(
        data_dir,
        project_id,
        &serde_json::json!({
            "name": "夜间回归", "cron": "0 3 * * *", "case_ids": ["c1", "c2"],
            "resource_requirements": ["台架A"], "max_attempts": 9
        }),
    )
    .unwrap();
    let plan_id = created["id"].as_str().unwrap();
    assert!(plan_id.starts_with("plan_"));
    assert_eq!(created["message"], "创建成功");
    assert!(created["next_run_at"]
        .as_str()
        .unwrap()
        .ends_with("03:00:00"));
    assert_eq!(created["case_count"], 2);
    assert_eq!(created["max_attempts"], 5);

    // No cron: a one-shot plan, stored with no next fire time.
    let oneshot = plans::create(
        data_dir,
        project_id,
        &serde_json::json!({ "name": "手动一次", "cron": "" }),
    )
    .unwrap();
    assert!(oneshot["next_run_at"].is_null());

    let bad_cron = plans::create(
        data_dir,
        project_id,
        &serde_json::json!({ "name": "坏", "cron": "99 99 * * *" }),
    )
    .unwrap_err();
    assert!(matches!(bad_cron, read::ReadError::Invalid(_)));
    let no_name = plans::create(
        data_dir,
        project_id,
        &serde_json::json!({ "name": " ", "cron": "" }),
    )
    .unwrap_err();
    assert!(matches!(no_name, read::ReadError::Invalid(_)));
}

#[test]
fn opening_a_checkpoint_parks_the_run_and_answering_it_resumes_it() {
    let dir = store_dir("autotest-write-pending-create");
    let data_dir = dir.path();
    let project = projects::create(data_dir, &serde_json::json!({ "name": "卡点项目" })).unwrap();
    let project_id = project["id"].as_str().unwrap();
    seed_run_and_bug(data_dir, project_id);

    let created = pending::create(
        data_dir,
        project_id,
        "run_1",
        "用例已生成，是否继续生成脚本？",
        &["approve".to_string(), "reject".to_string()],
        None,
    )
    .unwrap();
    assert_eq!(created["summary"], "已进入待人工确认");
    assert_eq!(created["data"]["status"], "waiting_human");
    let decision_id = created["data"]["decision_id"].as_str().unwrap().to_string();
    assert!(decision_id.starts_with("dec-"));

    let db = paths::projects_dir(data_dir)
        .join(project_id)
        .join("data.db");
    let conn = autotest_db::open(&db).unwrap();
    let (status, prompt, options): (String, String, String) = conn
        .query_row(
            "SELECT status, prompt, options FROM workflow_decisions WHERE id = ?1",
            [&decision_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(status, "waiting");
    assert_eq!(prompt, "用例已生成，是否继续生成脚本？");
    assert_eq!(options, "[\"approve\",\"reject\"]");
    let run_status: String = conn
        .query_row(
            "SELECT status FROM workflow_runs WHERE id = 'run_1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(run_status, "waiting_human");
    drop(conn);

    // The tool's next call answers it; the run is free to continue.
    pending::decide(data_dir, project_id, "run_1", &decision_id, "approve", "").unwrap();
    let conn = autotest_db::open(&db).unwrap();
    let run_status: String = conn
        .query_row(
            "SELECT status FROM workflow_runs WHERE id = 'run_1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(run_status, "running");

    let missing_run =
        pending::create(data_dir, project_id, "run_nope", "?", &[], None).unwrap_err();
    assert!(matches!(missing_run, read::ReadError::NotFound(_)));
}
