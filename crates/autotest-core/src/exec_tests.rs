//! The executor's two honesty rules, each with its own test.
//!
//! 1. A skipped case is not a passed case, in the execution row the list page reads
//!    exactly as much as in the run summary it sits next to.
//! 2. A host that cannot run the shipped pytest tree — no interpreter, or a
//!    `.deps` tree built for a different CPython — is `unavailable`, with the reason
//!    attached, never a batch of failing cases.
//!
//! The end-to-end halves start a real pytest process and return early when this
//! host has no interpreter with pytest, the same way the pipeline census does.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use crate::exec;
use crate::state::AppState;

fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    exec::test_env_lock()
}

/// Set an environment variable for the length of one test and put it back after,
/// including when an assertion fails.
struct EnvGuard {
    key: &'static str,
    previous: Option<String>,
}

impl EnvGuard {
    fn set(key: &'static str, value: &str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::set_var(key, value);
        Self { key, previous }
    }

    /// Clear a variable for one test and restore whatever was there on drop.
    fn clear(key: &'static str) -> Self {
        let previous = std::env::var(key).ok();
        std::env::remove_var(key);
        Self { key, previous }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        match self.previous.take() {
            Some(value) => std::env::set_var(self.key, value),
            None => std::env::remove_var(self.key),
        }
    }
}

fn scratch_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("autotest-{tag}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).expect("scratch dir");
    dir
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

/// The first interpreter on this host that can run a script at all. `None` when
/// none can, which turns the end-to-end half of a test into a no-op.
fn any_python() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTHON") {
        if !explicit.trim().is_empty() {
            candidates.push(PathBuf::from(explicit));
        }
    }
    candidates.push(PathBuf::from("python3"));
    candidates.push(PathBuf::from("python"));
    candidates.into_iter().find(|path| {
        let doctor = exec::doctor(path);
        !doctor.version.is_empty()
    })
}

/// A `.deps` tree as pip leaves one: the interpreter it was built against is in
/// the file names of the compiled artefacts, nothing else.
fn fake_deps(dir: &Path, tag: &str) -> PathBuf {
    let deps = dir.join(".deps");
    std::fs::create_dir_all(deps.join("_cffi_backend")).expect("deps dir");
    std::fs::write(
        deps.join(format!(
            "_cffi_backend.cp{}-win_amd64.pyd",
            tag.trim_start_matches("cp")
        )),
        b"not a real extension",
    )
    .expect("pyd");
    std::fs::write(
        deps.join(format!(
            "_speedups.cpython-{}.pyc",
            tag.trim_start_matches("cp")
        )),
        b"not a real pyc",
    )
    .expect("pyc");
    deps
}

fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, body).expect("script");
    path
}

fn script_row(path: &Path, id: &str) -> serde_json::Value {
    json!({
        "id": id,
        "name": path.file_name().map(|name| name.to_string_lossy().to_string()).unwrap_or_default(),
        "filepath": path.to_string_lossy(),
        "case_id": format!("case_{id}"),
    })
}

/// `total | passed | failed | skipped | status` straight out of the row the
/// execution list page renders.
fn execution_row(db_path: &Path, execution_id: i64) -> (i64, i64, i64, i64, String) {
    let conn = crate::db::open(db_path).expect("open project db");
    conn.query_row(
        "SELECT total, passed, failed, COALESCE(skipped, 0), status FROM executions WHERE id = ?1",
        [execution_id],
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
            ))
        },
    )
    .expect("execution row")
}

fn agent_browser_row(path: &Path, id: &str) -> serde_json::Value {
    let mut row = script_row(path, id);
    row["language"] = json!("agent-browser");
    row
}

/// `std::process::Command` can spawn `.cmd` on Windows (through cmd /c), so a
/// two-line batch file is a sufficient fake CLI.
fn fake_agent_cli(dir: &Path, output: &str) -> PathBuf {
    let path = dir.join("fake-agent-browser.cmd");
    std::fs::write(&path, format!("@echo off\r\necho {}\r\n", output)).expect("fake cli");
    path
}

fn agent_script(dir: &Path, steps: serde_json::Value) -> PathBuf {
    let path = dir.join("agent_case.json");
    std::fs::write(
        &path,
        json!({"target": "https://example.com", "steps": steps}).to_string(),
    )
    .expect("agent script");
    path
}

fn run_agent(script: &Path, dir: &Path, id: &str) -> serde_json::Value {
    let state = app_state(dir);
    let db_path = dir.join("data.db");
    exec::execute_script(
        &state,
        &db_path,
        "p1",
        &agent_browser_row(script, id),
        Duration::from_secs(60),
    )
    .expect("execute")
}

fn e2e_row(path: &Path, id: &str) -> serde_json::Value {
    let mut row = script_row(path, id);
    row["language"] = json!("e2e");
    row
}

/// A fake runner: prints the given NDJSON lines and exits with `code`.
fn fake_e2e_runner(dir: &Path, ndjson: &str, code: i32) -> PathBuf {
    // A real .mjs runner via `node`: a .cmd stub launched by `cmd` opens an
    // interactive shell on Windows and never reaches the echo lines.
    let path = dir.join("fake-runner.mjs");
    let lines: Vec<&str> = ndjson
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    let body = format!(
        "for (const line of {}) console.log(line);\nprocess.exit({code});\n",
        serde_json::to_string(&lines).expect("ndjson lines")
    );
    std::fs::write(&path, body).expect("fake runner");
    path
}

/// A runner that reports which CDP endpoint it received. The dispatcher keeps
/// stderr in the response, which is the cheapest observable seam for this env.
fn cdp_probe_runner(dir: &Path) -> PathBuf {
    let path = dir.join("cdp-probe-runner.mjs");
    std::fs::write(
        &path,
        "process.stderr.write('CDP=' + (process.env.AUTOTEST_E2E_CDP || '<unset>') + '\\n');\n",
    )
    .expect("cdp probe runner");
    path
}

fn e2e_home(dir: &Path) -> PathBuf {
    let home = dir.join("e2e-home");
    std::fs::create_dir_all(home.join("node_modules").join("e2e")).expect("e2e home");
    std::fs::write(
        home.join("node_modules").join("e2e").join("package.json"),
        "{}",
    )
    .expect("pkg");
    home
}

fn e2e_script(dir: &Path) -> PathBuf {
    let path = dir.join("e2e_case.ts");
    std::fs::write(
        &path,
        "// @target http://127.0.0.1:3000\ntest('smoke', () => {});\n",
    )
    .expect("e2e script");
    path
}

fn run_e2e(script: &Path, dir: &Path, id: &str) -> serde_json::Value {
    let state = app_state(dir);
    let db_path = dir.join("data.db");
    exec::execute_script(
        &state,
        &db_path,
        "p1",
        &e2e_row(script, id),
        Duration::from_secs(60),
    )
    .expect("execute")
}

mod suite_1;

mod suite_2;
