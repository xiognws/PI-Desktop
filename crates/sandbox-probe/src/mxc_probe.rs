//! Ask Microsoft's own containment whether a program starts, instead of inferring it
//! from ACL grants.
//!
//! The AppContainer route needs `icacls` writes and a per-toolchain table of directories,
//! and MSYS refuses to initialise under it. MXC states a policy instead of mutating the
//! filesystem, which is why Codex uses it on Windows and why it is worth measuring here
//! before choosing a mechanism for the product.
//!
//! `SANDBOX_PROBE_READ` and `SANDBOX_PROBE_WRITE` are `;`-separated path lists for the
//! policy's read-only and read-write grants.

#[cfg(windows)]
pub fn run(program: &std::path::Path, arguments: &[String]) -> i32 {
    let mut command_line = format!("\"{}\"", program.display());
    for argument in arguments {
        if argument.contains(' ') {
            command_line.push_str(&format!(" \"{argument}\""));
        } else {
            command_line.push(' ');
            command_line.push_str(argument);
        }
    }

    let readable = std::env::var("SANDBOX_PROBE_READ").unwrap_or_default();
    let writable = std::env::var("SANDBOX_PROBE_WRITE").unwrap_or_default();
    let split = |value: &str| -> Vec<String> {
        value
            .split(';')
            .filter(|entry| !entry.trim().is_empty())
            .map(|entry| entry.trim().to_string())
            .collect()
    };

    // `process` lets the host pick its native backend; naming one explicitly is how a
    // measurement tells the tiers apart, since a host may resolve `process` to a weaker
    // fallback than the one the caller believes it asked for.
    let containment = std::env::var("SANDBOX_PROBE_MXC_CONTAINMENT")
        .unwrap_or_else(|_| "process".to_string());

    let request = serde_json::json!({
        "version": "1.0.0",
        "containment": containment,
        "process": {
            "commandLine": command_line,
            "timeout": 60_000u32,
            "inheritDefaultEnv": true,
        },
        "filesystem": {
            "readonlyPaths": split(&readable),
            "readwritePaths": split(&writable),
        },
    });

    println!("request: {request}");
    match mxc_sdk::v1::dev::run_json(
        &request.to_string(),
        mxc_sdk::v1::dev::JsonOptions::default(),
    ) {
        Ok(result) => {
            for warning in &result.warnings {
                println!("warning: {warning}");
            }
            let stdout = String::from_utf8_lossy(&result.stdout);
            let stderr = String::from_utf8_lossy(&result.stderr);
            if !stdout.trim().is_empty() {
                println!("--- stdout ---\n{stdout}");
            }
            if !stderr.trim().is_empty() {
                println!("--- stderr ---\n{stderr}");
            }
            match result.outcome {
                mxc_sdk::v1::WaitResult::Exited(code) => {
                    println!("exit code: {code}");
                    code
                }
                other => {
                    println!("outcome: {other:?}");
                    1
                }
            }
        }
        Err(error) => {
            println!("MXC refused the request: {error:?}");
            2
        }
    }
}
