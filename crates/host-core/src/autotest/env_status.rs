//! `autotest.env.status`: what the project's footer and settings modal show.
//!
//! ADR 0413 step D6: the page asked the engine's
//! `GET /api/projects/{id}/env-status` for this, and that route was the last
//! read a workbench page still issued over `/api/`. The probes are the engine's
//! own: two filesystem checks, the interpreter resolution, `basedpyright` on
//! `PATH`, and a 1-second TCP reachability probe for each hardware adapter.
//! Nothing here touches a project database — this is host facts, not rows.

use std::net::TcpStream;
use std::path::Path;
use std::time::Duration;

use serde_json::{json, Value};

use super::paths;
use super::read::ReadError;

/// One-second reachability probe, same budget and same request as the engine's
/// `probe_http`: an adapter that is not running is simply not running.
fn probe_http(url: &str) -> bool {
    use std::io::{Read, Write};
    let without_scheme = url.trim_start_matches("http://");
    let Some((authority, path)) = without_scheme.split_once('/') else {
        return false;
    };
    let Ok(address) = authority.parse() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(1)));
    let request = format!("GET /{path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buffer = [0u8; 64];
    matches!(stream.read(&mut buffer), Ok(read) if read > 0)
}

fn which(program: &str) -> bool {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path_var).any(|dir| {
        let candidate = dir.join(program);
        candidate.is_file()
            || candidate.with_extension("exe").is_file()
            || candidate.with_extension("cmd").is_file()
    })
}

/// The interpreter the shell resolved and handed to this process, or the
/// bundled runtime beside the binaries. Mirrors the engine's
/// `config::python_executable` order, with the shell's own variable first
/// because that is the one Electron sets for the host process.
fn python_available() -> bool {
    for key in ["NUBO_PYTHON", "PI_PYTHON", "AUTOTEST_PYTHON"] {
        if let Ok(explicit) = std::env::var(key) {
            let trimmed = explicit.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return true;
            }
        }
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let Some(dir) = exe.parent() else {
        return false;
    };
    let resource_roots = [
        dir.to_path_buf(),
        dir.parent().map(Path::to_path_buf).unwrap_or_default(),
    ];
    resource_roots
        .into_iter()
        .filter(|root| !root.as_os_str().is_empty())
        .any(|root| {
            ["python/runtime/python.exe", "autotest/python/python.exe"]
                .iter()
                .any(|relative| root.join(relative).is_file())
        })
}

/// The engine's `probe_env` answer, field for field.
pub fn status(data_dir: &Path, project_id: &str) -> Result<Value, ReadError> {
    let db_path = paths::project_db(data_dir, project_id)
        .ok_or_else(|| ReadError::Invalid(format!("非法项目 id: {project_id}")))?;
    let project_dir = db_path.parent().unwrap_or(data_dir).to_path_buf();
    let db_exists = db_path.is_file();
    let scripts_exist = project_dir.join("scripts").is_dir();
    let entry = |label: &str, ok: bool| json!({ "ok": ok, "label": label });
    Ok(json!({
        "api": entry("后端 API", true),
        "database": entry("数据库", db_exists),
        "python": entry("Python", python_available()),
        "scripts_dir": entry("脚本目录", scripts_exist),
        "basedpyright": entry("basedpyright", which("basedpyright-langserver")),
        "mcp_can": entry("CAN 总线适配", probe_http("http://127.0.0.1:9100/mcp")),
        "mcp_hmi": entry("座舱 HMI 适配", probe_http("http://127.0.0.1:9101/mcp")),
        "mcp_logger": entry("日志采集适配", probe_http("http://127.0.0.1:9102/mcp")),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_reports_the_projects_files_and_the_engines_fields() {
        let dir = tempfile::tempdir().unwrap();
        let project = paths::projects_dir(dir.path()).join("proj_env");
        std::fs::create_dir_all(project.join("scripts")).unwrap();
        std::fs::write(project.join("data.db"), b"").unwrap();

        let value = status(dir.path(), "proj_env").expect("status");
        assert_eq!(value["api"], json!({ "ok": true, "label": "后端 API" }));
        assert_eq!(value["database"]["ok"], json!(true));
        assert_eq!(value["scripts_dir"]["ok"], json!(true));
        for key in ["python", "basedpyright", "mcp_can", "mcp_hmi", "mcp_logger"] {
            assert!(value[key]["label"].is_string(), "{key} missing label");
            assert!(value[key]["ok"].is_boolean(), "{key} missing ok");
        }

        // A missing project is honest: the footer shows the dots red instead of
        // a made-up healthy page.
        let absent = status(dir.path(), "proj_absent").expect("absent status");
        assert_eq!(absent["database"]["ok"], json!(false));
        assert_eq!(absent["scripts_dir"]["ok"], json!(false));

        // A path-like id is refused before any filesystem join.
        assert!(matches!(
            status(dir.path(), "../escape"),
            Err(ReadError::Invalid(_))
        ));
    }
}
