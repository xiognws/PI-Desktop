//! Where the service keeps things.
//!
//! Every location is supplied by the host (`apps/desktop/electron/autotest`):
//! the workspace holds one directory per project, the platform database holds
//! the cross-project tables, and `platform-settings.json` remembers the
//! workspace choice a user made on the settings page — a value that must only
//! take effect on the *next* start, because running services hold the current
//! path.

use std::path::{Path, PathBuf};

use serde_json::Value;

pub const APP_VERSION: &str = "0.2.0";
/// Default customer checkout until the user chooses a different mirror.
pub const DEFAULT_FRAMEWORK_REPO_URL: &str =
    "ssh://gaia.changan.com.cn:30022/changan/changankeji/BSW/hardware_integration_test/ComTestTool.git";
pub const PLATFORM_STAGES: [(&str, &str); 3] = [
    ("analyze", "需求分析"),
    ("design", "用例设计"),
    ("author", "脚本工程"),
];
pub const MCP_HARDWARE_SERVERS: [(&str, &str, &str); 3] = [
    ("mcp_can", "CAN 总线适配", "http://127.0.0.1:9100/mcp"),
    ("mcp_hmi", "座舱 HMI 适配", "http://127.0.0.1:9101/mcp"),
    ("mcp_logger", "日志采集适配", "http://127.0.0.1:9102/mcp"),
];

#[derive(Debug, Clone)]
pub struct Paths {
    /// Effective project data root. Before the checkout exists this points at
    /// the legacy tree so startup never creates files under `AutoTest`.
    pub workspace: PathBuf,
    pub platform_db: PathBuf,
    pub settings_file: PathBuf,
    pub service_root: PathBuf,
    pub port: u16,
    /// Customer checkout (`<dataDir>/ComTestTool`).
    pub repo_dir: PathBuf,
    /// Desktop data directory, the parent of `repo_dir`.
    pub data_dir: PathBuf,
    /// Destination layout for run-time data, kept outside the checkout: the
    /// checkout is a git repository whose `target/` is committed, so the project
    /// tree and platform database must not sit inside it.
    pub target_workspace: PathBuf,
    pub target_platform_db: PathBuf,
    /// Pre-checkout layout, migrated once after the clone.
    pub legacy_workspace: PathBuf,
    pub legacy_platform_db: PathBuf,
    pub repo_ready: bool,
}

impl Paths {
    /// `service_root` is where `ui/dist` and the Python runtime live. The host
    /// launches this binary from `<resources>/autotest`, so the executable's
    /// own directory is the anchor — never the process working directory.
    pub fn load(argv: Vec<String>) -> Self {
        Self::load_with(argv, true)
    }

    /// Paths for a `--stdio-exec` child: the same locations, but nothing is
    /// moved or created on the way. The executor must not write while it starts.
    pub fn load_exec(argv: Vec<String>) -> Self {
        Self::load_with(argv, false)
    }

    fn load_with(argv: Vec<String>, migrate: bool) -> Self {
        let service_root = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from("."));

        let settings_file = std::env::var("AUTOTEST_SETTINGS_FILE")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("platform-settings.json"));

        let data_dir = std::env::var("AUTOTEST_DATA_DIR")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        // Windows filesystems are case-insensitive: `<dataDir>/AutoTest` and the
        // legacy `<dataDir>/autotest` data/settings tree would be the SAME
        // directory. The checkout lives beside that tree rather than inside it,
        // so clone never sees a non-empty target and existing user data is never
        // shadowed.
        let repo_dir = std::env::var("AUTOTEST_REPO_DIR")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("ComTestTool"));

        // Run-time data stays outside the checkout: nobody commits the project
        // tree or the platform database, while the generated scripts under
        // `<repo>/target/<display name>/` are committed on purpose.
        let data_root = data_dir.join("AutoTest").join("autotest-data");
        let target_workspace = data_root.join("projects");
        let target_platform_db = data_root.join("platform.db");
        let legacy_workspace = data_dir.join("autotest").join("workspace").join("projects");
        let legacy_platform_db = data_dir.join("autotest").join("platform.db");

        // The host passes these paths. Honour them only once the checkout really
        // exists; until then `main` must not create anything under the
        // destination roots, where `git clone` would see a non-empty target.
        let repo_ready = repo_dir.join(".git").exists();
        let (workspace, platform_db) = if repo_ready {
            if migrate {
                if let Err(error) = crate::api::repo_migrate::migrate_legacy_once(&Paths {
                    workspace: target_workspace.clone(),
                    platform_db: target_platform_db.clone(),
                    settings_file: settings_file.clone(),
                    service_root: service_root.clone(),
                    port: resolve_port(&argv),
                    repo_dir: repo_dir.clone(),
                    data_dir: data_dir.clone(),
                    target_workspace: target_workspace.clone(),
                    target_platform_db: target_platform_db.clone(),
                    legacy_workspace: legacy_workspace.clone(),
                    legacy_platform_db: legacy_platform_db.clone(),
                    repo_ready,
                }) {
                    tracing::warn!(%error, "legacy autotest data migration failed; originals kept");
                }
            }
            (target_workspace.clone(), target_platform_db.clone())
        } else {
            // A user-chosen workspace still applies before the checkout is
            // downloaded; it never points back into `AutoTest` in that case.
            let saved = read_saved_workspace(&settings_file);
            let workspace = match saved {
                Some(path) if !Path::new(&path).starts_with(&repo_dir) => PathBuf::from(path),
                _ => legacy_workspace.clone(),
            };
            (workspace, legacy_platform_db.clone())
        };

        Self {
            workspace,
            platform_db,
            settings_file,
            service_root,
            port: resolve_port(&argv),
            repo_dir,
            data_dir,
            target_workspace,
            target_platform_db,
            legacy_workspace,
            legacy_platform_db,
            repo_ready,
        }
    }

    pub fn pending_workspace(&self) -> String {
        read_platform_settings(&self.settings_file).workspace
    }

    pub fn pending_framework_repo_url(&self) -> String {
        read_platform_settings(&self.settings_file).framework_repo_url
    }

    /// Generated scripts live in the checkout's `target/<display name>/`, not
    /// in the project data tree. A missing checkout is a hard 409: there is no
    /// silent fallback to the legacy workspace.
    pub fn script_target_dir(
        &self,
        project_dir: &Path,
        project_id: &str,
    ) -> Result<PathBuf, crate::error::ApiError> {
        if !self.repo_ready && !self.repo_dir.join(".git").exists() {
            return Err(crate::error::ApiError::new(
                axum::http::StatusCode::CONFLICT,
                "REPO_MISSING: 框架仓库尚未下载，请先下载框架仓库",
            ));
        }
        let display = std::fs::read_to_string(project_dir.join("project.json"))
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|config| {
                config
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.trim().is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_else(|| project_id.to_string());
        let display = crate::api::repo::validate_project_name(&display)
            .unwrap_or_else(|_| project_id.to_string());
        Ok(self.repo_dir.join("target").join(display))
    }

    pub fn dist_dir(&self) -> PathBuf {
        self.service_root.join("ui").join("dist")
    }

    pub fn shell_dir(&self) -> PathBuf {
        self.service_root.join("ui-shell")
    }

    pub fn project_dir(&self, project_id: &str) -> Result<PathBuf, crate::error::ApiError> {
        crate::project::safe_project_dir(&self.workspace, project_id)
    }

    pub fn project_db(&self, project_id: &str) -> Result<PathBuf, crate::error::ApiError> {
        Ok(self.project_dir(project_id)?.join("data.db"))
    }
}

/// `--port` on the command line beats the environment: the host passes the port
/// it opened, and a second backend must land on that same port.
fn resolve_port(argv: &[String]) -> u16 {
    let mut iter = argv.iter();
    while let Some(item) = iter.next() {
        if item == "--port" {
            if let Some(value) = iter.next() {
                if let Ok(port) = value.parse::<u16>() {
                    return port;
                }
            }
        } else if let Some(rest) = item.strip_prefix("--port=") {
            if let Ok(port) = rest.parse::<u16>() {
                return port;
            }
        }
    }
    std::env::var("AUTOTEST_PORT")
        .or_else(|_| std::env::var("PORT"))
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(4000)
}

#[derive(Debug, Clone, Default)]
pub struct PlatformSettings {
    pub workspace: String,
    pub framework_repo_url: String,
    /// CDP endpoint for the e2e web engine. Empty means launch a local
    /// Playwright browser; a `http(s)/ws(s)` URL attaches to an external one.
    pub e2e_cdp_endpoint: String,
}

/// Reads both the current shape and the older workspace-only file. An absent
/// or malformed file is not an error: the caller writes a complete file back.
pub fn read_platform_settings(settings_file: &Path) -> PlatformSettings {
    let mut result = PlatformSettings::default();
    let Ok(text) = std::fs::read_to_string(settings_file) else {
        return result;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return result;
    };
    result.workspace = parsed
        .get("workspace")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    result.framework_repo_url = parsed
        .get("frameworkRepoUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    result.e2e_cdp_endpoint = parsed
        .get("e2eCdpEndpoint")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    result
}

fn read_saved_workspace(settings_file: &Path) -> Option<String> {
    let value = read_platform_settings(settings_file).workspace;
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

pub fn write_platform_settings(paths: &Paths, settings: &PlatformSettings) -> std::io::Result<()> {
    let payload = serde_json::json!({
        "workspace": settings.workspace,
        "frameworkRepoUrl": settings.framework_repo_url,
        "e2eCdpEndpoint": settings.e2e_cdp_endpoint,
    });
    if let Some(parent) = paths.settings_file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(
        &paths.settings_file,
        serde_json::to_string_pretty(&payload).unwrap_or_default(),
    )
}

/// Path to the bundled interpreter, when this build ships one. Reported by
/// `/api/platform` (the settings page shows it) and used by the script gate for
/// Python syntax checks and by the executor to run pytest.
pub fn python_executable(service_root: &Path) -> Option<PathBuf> {
    // The desktop shell resolves the interpreter (the user's choice in Settings,
    // then a venv in the data directory, then PATH) and hands the answer to this
    // process as `AUTOTEST_PYTHON`. It has to be honoured first: a build that
    // ships no bundled runtime leaves every candidate below absent, the callers
    // then fall back to `python` on PATH, and an interpreter whose ABI does not
    // match the dependency tree turns every case into "无法执行" while the
    // settings page shows a perfectly good interpreter.
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTHON") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return Some(path);
            }
        }
    }
    let candidates = [
        service_root
            .join("..")
            .join("python")
            .join("runtime")
            .join("python.exe"),
        service_root.join("python").join("python.exe"),
    ];
    candidates.into_iter().find(|path| path.is_file())
}

/// The pytest dependency tree: `<resources>/autotest/.deps`, the same directory
/// the host puts on `PYTHONPATH` for this process.
///
/// The executor reads the CPython ABI tag out of it before running anything. A
/// tree built on another interpreter imports nothing, and the resulting failure
/// would be recorded against the DUT — so the tag has to be known up front.
pub fn pytest_deps_dir(service_root: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("AUTOTEST_PYTEST_DEPS") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    service_root.join(".deps")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch_dir(tag: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("pi-autotest-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn default_repo_url_is_exact() {
        assert_eq!(
            DEFAULT_FRAMEWORK_REPO_URL,
            "ssh://gaia.changan.com.cn:30022/changan/changankeji/BSW/hardware_integration_test/ComTestTool.git"
        );
    }

    #[test]
    fn settings_round_trip_keeps_both_fields() {
        let dir = scratch_dir("settings");
        let file = dir.join("platform-settings.json");
        let paths = Paths {
            workspace: PathBuf::new(),
            platform_db: PathBuf::new(),
            settings_file: file.clone(),
            service_root: PathBuf::new(),
            port: 0,
            repo_dir: dir.join("AutoTest"),
            data_dir: dir.clone(),
            target_workspace: PathBuf::new(),
            target_platform_db: PathBuf::new(),
            legacy_workspace: PathBuf::new(),
            legacy_platform_db: PathBuf::new(),
            repo_ready: false,
        };
        let settings = PlatformSettings {
            workspace: "D:/data/work".to_string(),
            framework_repo_url: "ssh://host/repo.git".to_string(),
            e2e_cdp_endpoint: String::new(),
        };
        write_platform_settings(&paths, &settings).unwrap();
        let read = read_platform_settings(&file);
        assert_eq!(read.workspace, settings.workspace);
        assert_eq!(read.framework_repo_url, settings.framework_repo_url);
        assert_eq!(read.e2e_cdp_endpoint, "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_round_trip_keeps_cdp_endpoint() {
        let dir = scratch_dir("settings-cdp");
        let file = dir.join("platform-settings.json");
        let paths = Paths {
            workspace: PathBuf::new(),
            platform_db: PathBuf::new(),
            settings_file: file.clone(),
            service_root: PathBuf::new(),
            port: 0,
            repo_dir: dir.join("AutoTest"),
            data_dir: dir.clone(),
            target_workspace: PathBuf::new(),
            target_platform_db: PathBuf::new(),
            legacy_workspace: PathBuf::new(),
            legacy_platform_db: PathBuf::new(),
            repo_ready: false,
        };
        let settings = PlatformSettings {
            workspace: String::new(),
            framework_repo_url: String::new(),
            e2e_cdp_endpoint: "http://127.0.0.1:9335".to_string(),
        };
        write_platform_settings(&paths, &settings).unwrap();
        let read = read_platform_settings(&file);
        assert_eq!(read.e2e_cdp_endpoint, "http://127.0.0.1:9335");
        // Whitespace around a pasted endpoint must not leak into the runner env.
        std::fs::write(&file, r#"{"e2eCdpEndpoint":"  ws://127.0.0.1:9335  "}"#).unwrap();
        assert_eq!(
            read_platform_settings(&file).e2e_cdp_endpoint,
            "ws://127.0.0.1:9335"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_reader_tolerates_legacy_shape() {
        let dir = scratch_dir("legacy-settings");
        let file = dir.join("platform-settings.json");
        std::fs::write(&file, r#"{"workspace": "D:/old/work"}"#).unwrap();
        let read = read_platform_settings(&file);
        assert_eq!(read.workspace, "D:/old/work");
        assert_eq!(read.framework_repo_url, "");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
