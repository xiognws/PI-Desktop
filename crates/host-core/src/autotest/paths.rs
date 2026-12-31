//! Where AutoTest's files live under the user's data directory.
//!
//! One rule, mirrored from the engine's `config.rs`: the checkout is
//! `<dataDir>/ComTestTool`, and once its `.git` exists the run-time data lives
//! beside it under `<dataDir>/AutoTest/autotest-data`; before it exists, the host
//! and the engine both use the legacy tree directly under the data directory. The
//! host never creates the checkout directory itself — that is the engine's
//! download — so this module only answers *where*, and callers decide whether to
//! create.
//!
//! `knowledge_rpc` used to carry its own inline copy of this rule; it now calls
//! [`project_db`], so the two readers of a project database cannot disagree
//! about which file that is.

use std::path::{Path, PathBuf};

/// The customer checkout the engine downloads under the data directory.
pub fn repo_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("ComTestTool")
}

/// Run-time data root: beside the checkout, never inside it, so a user who
/// commits from the checkout cannot stage their own project tree or database.
fn run_time_root(data_dir: &Path) -> PathBuf {
    data_dir.join("AutoTest").join("autotest-data")
}

/// Whether the checkout exists. The engine refuses to place a script before the
/// checkout is there (its `script_target_dir`), and the host follows the same rule.
pub fn checkout_ready(data_dir: &Path) -> bool {
    repo_dir(data_dir).join(".git").exists()
}

/// Directory holding one subdirectory per project.
pub fn projects_dir(data_dir: &Path) -> PathBuf {
    if checkout_ready(data_dir) {
        run_time_root(data_dir).join("projects")
    } else {
        data_dir.join("autotest").join("workspace").join("projects")
    }
}

/// The cross-project platform database.
pub fn platform_db(data_dir: &Path) -> PathBuf {
    if checkout_ready(data_dir) {
        run_time_root(data_dir).join("platform.db")
    } else {
        data_dir.join("autotest").join("platform.db")
    }
}

/// One project's own database (`<projects_dir>/<id>/data.db`).
///
/// The id is also the directory name, so it must be a plain path segment: a
/// separator or `..` would point the caller at a file outside the workspace.
pub fn project_db(data_dir: &Path, project_id: &str) -> Option<PathBuf> {
    if project_id.is_empty()
        || project_id.contains('/')
        || project_id.contains('\\')
        || project_id == "."
        || project_id == ".."
    {
        return None;
    }
    Some(projects_dir(data_dir).join(project_id).join("data.db"))
}
