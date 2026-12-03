//! What a tool process is allowed to see in its environment.
//!
//! ADR 0434's amendment puts the rule plainly: the sandbox cannot shrink a contained
//! child's environment on this build, so **the product must not have secrets in its own
//! environment to leak**. This module is the other half of that sentence — the path a
//! child's environment is built from, instead of inherited.
//!
//! Two things it is not. It is not a sandbox: it decides visibility, not reach. And it is
//! not a filter applied to a secret dump: the parent's environment is never copied and
//! then trimmed, because a name nobody thought of would slip through the trim. The child
//! gets an explicitly built environment, and anything a tool needs is named here.
//!
//! The inverse matters as much. A credential a call genuinely needs is injected for that
//! call, by name, and disappears with it, so "the tool could not authenticate" is never
//! the price of "the tool could not read a token".

use std::path::Path;
use std::process::Command;

/// Names whose *shape* says they carry a secret, whatever the value.
///
/// Kept generous on purpose: a false positive costs one explicit injection, a false
/// negative is a leaked credential.
const SECRET_HINTS: [&str; 8] = [
    "TOKEN",
    "SECRET",
    "PASSWORD",
    "PASSWD",
    "API_KEY",
    "APIKEY",
    "CREDENTIAL",
    "PRIVATE_KEY",
];

/// Variables that are paths or Windows plumbing: they identify nothing and a tool that
/// cannot see them misbehaves in ways that look like a broken install.
const PASS_THROUGH: [&str; 13] = [
    "PATH",
    "SystemRoot",
    "COMSPEC",
    "PATHEXT",
    "windir",
    "SystemDrive",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "CommonProgramFiles",
    "ProgramData",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
];

/// Variables a toolchain needs to find its own home. Paths, not credentials — and a
/// `cargo` that cannot see `CARGO_HOME` fails in a way that reads like a missing install.
const TOOLCHAIN_HOMES: [&str; 5] = [
    "CARGO_HOME",
    "RUSTUP_HOME",
    "HOME",
    "USERPROFILE",
    "APPDATA",
];

/// The environment one tool call gets.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ChildEnvironment {
    vars: Vec<(String, String)>,
}

impl ChildEnvironment {
    /// Build the environment for a call.
    ///
    /// `scratch` becomes the child's temporary directory: a tool that writes a temp file
    /// must write it somewhere the session owns, not in a directory shared with every
    /// other process on the machine.
    ///
    /// `credentials` is what this call was granted — a name and a value from the
    /// product's own store, never a copy of the parent's environment.
    pub fn for_tool(
        host: impl Fn(&str) -> Option<String>,
        scratch: &Path,
        credentials: &[(String, String)],
    ) -> Self {
        let mut vars: Vec<(String, String)> = Vec::new();
        for name in PASS_THROUGH.iter().chain(TOOLCHAIN_HOMES.iter()) {
            if let Some(value) = host(name) {
                vars.push((name.to_string(), value));
            }
        }
        let temp = scratch.display().to_string();
        vars.push(("TEMP".to_string(), temp.clone()));
        vars.push(("TMP".to_string(), temp));
        for (name, value) in credentials {
            // An injected credential replaces an inherited-looking name of the same
            // shape; both cannot be present, and the injected one is the intended one.
            vars.retain(|(existing, _)| existing != name);
            vars.push((name.clone(), value.clone()));
        }
        Self { vars }
    }

    pub fn vars(&self) -> &[(String, String)] {
        &self.vars
    }

    /// Apply the environment to a command: clear first, then set exactly these.
    ///
    /// Call sites that drive a `tokio::process::Command` pass `command.as_std_mut()`, the
    /// same bridge `contain()` uses, so there is one signature rather than two.
    ///
    /// The clear is the whole point. `env_remove` for a known list is what this replaces:
    /// a list of known-bad names cannot cover a credential with a name no one predicted.
    pub fn apply(&self, command: &mut Command) {
        command.env_clear();
        for (name, value) in &self.vars {
            command.env(name, value);
        }
    }
}

/// Whether a variable's name says it carries a secret.
pub fn is_secret_name(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    SECRET_HINTS.iter().any(|hint| upper.contains(hint))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn host_with(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        move |name: &str| {
            owned
                .iter()
                .find(|(existing, _)| existing == name)
                .map(|(_, value)| value.clone())
        }
    }

    /// The rule the amendment exists for: a credential in this process' environment does
    /// not reach the child, even though the child needs an environment.
    #[test]
    fn a_credential_in_the_parent_does_not_reach_the_child() {
        let host = host_with(&[
            ("PATH", "C:\\Windows"),
            ("GITHUB_TOKEN", "ghp_do_not_leak"),
            ("AWS_SECRET_ACCESS_KEY", "also-do-not-leak"),
        ]);
        let environment = ChildEnvironment::for_tool(host, &PathBuf::from("C:/scratch"), &[]);
        assert!(
            environment
                .vars()
                .iter()
                .all(|(name, _)| name != "GITHUB_TOKEN"),
            "a token reached the child"
        );
        assert!(
            environment
                .vars()
                .iter()
                .any(|(name, value)| name == "PATH" && value == "C:\\Windows"),
            "PATH did not survive"
        );
    }

    /// The inverse: a credential the call was granted is present, and only that one. A
    /// tool that cannot authenticate is not a safety feature.
    #[test]
    fn a_granted_credential_is_present_for_that_call() {
        let host = host_with(&[("GITHUB_TOKEN", "the-process-token")]);
        let environment = ChildEnvironment::for_tool(
            host,
            &PathBuf::from("C:/scratch"),
            &[("GITHUB_TOKEN".to_string(), "the-granted-token".to_string())],
        );
        let found: Vec<&str> = environment
            .vars()
            .iter()
            .filter(|(name, _)| name == "GITHUB_TOKEN")
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(
            found,
            vec!["the-granted-token"],
            "the call's credential did not win"
        );
    }

    /// The child's temp directory is the session's scratch directory, not a directory
    /// shared with every other process on the machine.
    #[test]
    fn temp_points_into_the_scratch_directory() {
        let environment = ChildEnvironment::for_tool(
            host_with(&[("TEMP", "C:\\Users\\someone\\AppData\\Local\\Temp")]),
            &PathBuf::from("C:/sessions/one/scratch"),
            &[],
        );
        let temp: Vec<&str> = environment
            .vars()
            .iter()
            .filter(|(name, _)| name == "TEMP" || name == "TMP")
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(temp, vec!["C:/sessions/one/scratch"; 2]);
    }

    #[test]
    fn secret_shaped_names_are_recognised() {
        for name in [
            "GITHUB_TOKEN",
            "aws_secret_access_key",
            "ANTHROPIC_API_KEY",
            "npm_config_//registry:_authToken",
            "DB_PASSWORD",
            "SSH_PRIVATE_KEY",
        ] {
            assert!(
                is_secret_name(name),
                "{name} was not recognised as secret-shaped"
            );
        }
        for name in ["PATH", "SystemRoot", "CARGO_HOME", "DISPLAY", "LANG"] {
            assert!(
                !is_secret_name(name),
                "{name} was wrongly treated as a secret"
            );
        }
    }

    /// End to end: a child started with this environment prints its own environment, and
    /// the assertion is on what the child actually saw.
    #[cfg(windows)]
    #[test]
    fn a_real_child_sees_the_built_environment_and_nothing_else() {
        let directory = tempfile::tempdir().expect("temp dir");
        // The real environment for the plumbing, plus a credential that must not
        // survive: the assertion is about what the child saw, so the host here is this
        // process, not a fixture.
        let host = |name: &str| -> Option<String> {
            if name == "GITHUB_TOKEN" {
                return Some("ghp_must_not_appear".to_string());
            }
            std::env::var(name).ok()
        };
        let environment = ChildEnvironment::for_tool(
            host,
            directory.path(),
            &[("INJECTED_MARKER".to_string(), "injected-value".to_string())],
        );
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "set"]);
        environment.apply(&mut command);
        let output = command.output().expect("run cmd /C set");
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            !stdout.contains("ghp_must_not_appear"),
            "the token was visible: {stdout}"
        );
        assert!(
            !stdout.to_ascii_uppercase().contains("GITHUB_TOKEN"),
            "the token name was visible"
        );
        assert!(
            stdout.contains("INJECTED_MARKER=injected-value"),
            "the credential was missing: {stdout}"
        );
        assert!(
            stdout.contains("SystemRoot="),
            "Windows plumbing was missing: {stdout}"
        );
    }
}
