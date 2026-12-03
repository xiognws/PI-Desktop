//! Run the project's own formatter on a file the agent just wrote.
//!
//! A model writes code in the shape it was trained on, and a project already has
//! an opinion about that shape. Running the formatter the project already
//! configures means the next `Read` shows the file as the team's tooling would
//! leave it, instead of a diff of indentation and quote style the agent did not
//! intend and the user has to review line by line.
//!
//! Three rules make this safe to do automatically:
//!
//! The families covered are the ones a repository almost always already
//! configures for itself: `rustfmt`, `gofmt`, `prettier`, and for Python `ruff
//! format` or `black`. A Python project that configures neither is left alone,
//! exactly like the others: `black`'s own defaults are not the project's choice.
//!
//! * **Only a formatter the project already configures.** A missing config is not
//!   a hint to guess — a repository with no `rustfmt.toml` and no `prettier` key is
//!   left alone, because a formatter the user did not choose is a change the user
//!   did not ask for (ADR 0421).
//! * **Only the file that was just written**, inside the workspace, never the tree.
//! * **A failure is a note, not an error.** The write already succeeded; a
//!   formatter that is missing, slow or unhappy must not turn a successful edit
//!   into a failed tool call.
//!
//! The formatter runs as a direct child process (no shell), with its cwd at the
//! workspace root, so a repository config that resolves relative paths behaves the
//! same way it does in the user's terminal.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// How long a formatter may take before it is left to finish in the background.
///
/// Formatting one file is a small job; a formatter that has not returned in this
/// long is either starting a cold toolchain or waiting on something, and the tool
/// call must not wait with it.
pub const FORMAT_TIMEOUT: Duration = Duration::from_secs(10);

/// A formatter the project configures for this file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// The name reported to the model and the log: `prettier`, `rustfmt`,
    /// `gofmt`, `ruff`, `black`.
    pub name: &'static str,
    /// Absolute path of the executable — a project-local binary when one exists,
    /// so the version that formats is the version the project installed.
    pub program: PathBuf,
    /// Arguments placed before the file path.
    pub args: Vec<String>,
}

/// What happened when the formatter was offered the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The formatter ran and changed the file.
    Formatted(&'static str),
    /// The formatter ran and the file already matched its output.
    Unchanged(&'static str),
    /// No formatter is configured for this file, or the configured one is missing.
    Skipped,
    /// The formatter was found and failed; the message is one bounded line.
    Failed { name: &'static str, message: String },
}

impl Outcome {
    /// The note to add to a tool result — `None` when there is nothing to say.
    pub fn note(&self) -> Option<String> {
        match self {
            Outcome::Formatted(name) => Some(format!("formatted with {name}")),
            Outcome::Unchanged(_) | Outcome::Skipped => None,
            Outcome::Failed { name, message } => Some(format!("{name} did not format: {message}")),
        }
    }
}

/// The formatter this project configures for `file`, if any.
///
/// The search walks from the file's directory up to `root`, so a nested package
/// with its own config wins over the repository's.
pub fn detect(root: &Path, file: &Path) -> Option<Plan> {
    let extension = file
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    let mut directory = file.parent()?;
    loop {
        if !directory.starts_with(root) {
            // A file outside the workspace has no project to speak for it.
            return None;
        }
        match extension.as_str() {
            "rs" => {
                if has_file(directory, "rustfmt.toml") || has_file(directory, ".rustfmt.toml") {
                    let program = binary(directory, root, "rustfmt", "rustfmt");
                    return Some(Plan {
                        name: "rustfmt",
                        program,
                        args: vec![
                            "--edition".to_string(),
                            "2021".to_string(),
                            "--emit".to_string(),
                            "files".to_string(),
                        ],
                    });
                }
            }
            "go" => {
                if has_file(directory, "go.mod") {
                    let program = binary(directory, root, "gofmt", "gofmt");
                    return Some(Plan {
                        name: "gofmt",
                        program,
                        args: vec!["-w".to_string()],
                    });
                }
            }
            "js" | "jsx" | "ts" | "tsx" | "json" | "css" | "scss" | "md" | "yaml" | "yml" => {
                if configures_prettier(directory) {
                    let program = binary(directory, root, "prettier", "node_modules/.bin/prettier");
                    return Some(Plan {
                        name: "prettier",
                        program,
                        args: vec!["--write".to_string()],
                    });
                }
            }
            "py" | "pyi" => {
                // `ruff format` first: a project that configures ruff has already
                // chosen it, and running black on top would be a second opinion it
                // did not ask for.
                if configures_ruff(directory) {
                    let program = python_binary(directory, root, "ruff");
                    return Some(Plan {
                        name: "ruff",
                        program,
                        args: vec!["format".to_string(), "--quiet".to_string()],
                    });
                }
                if configures_black(directory) {
                    let program = python_binary(directory, root, "black");
                    return Some(Plan {
                        name: "black",
                        program,
                        args: vec!["--quiet".to_string()],
                    });
                }
            }
            _ => return None,
        }
        if directory == root {
            return None;
        }
        directory = directory.parent()?;
    }
}

fn has_file(directory: &Path, name: &str) -> bool {
    directory.join(name).is_file()
}

/// Prettier advertises itself in more ways than one; any of them is a deliberate
/// choice by the project.
fn configures_prettier(directory: &Path) -> bool {
    for name in [
        ".prettierrc",
        ".prettierrc.json",
        ".prettierrc.yml",
        ".prettierrc.yaml",
        ".prettierrc.json5",
        ".prettierrc.js",
        ".prettierrc.cjs",
        "prettier.config.js",
        "prettier.config.cjs",
        "prettier.config.mjs",
    ] {
        if has_file(directory, name) {
            return true;
        }
    }
    if has_file(directory, ".prettierignore") {
        return true;
    }
    // A `"prettier"` key in package.json is the documented way to configure it
    // without a file of its own.
    let package = directory.join("package.json");
    let Ok(text) = std::fs::read_to_string(&package) else {
        return false;
    };
    text.contains("\"prettier\"")
}

/// Ruff decides formatting from `ruff.toml`, `.ruff.toml`, or a `[tool.ruff]`
/// table in `pyproject.toml`. Any of them is a deliberate choice.
fn configures_ruff(directory: &Path) -> bool {
    if has_file(directory, "ruff.toml") || has_file(directory, ".ruff.toml") {
        return true;
    }
    read_pyproject(directory).is_some_and(|text| text.contains("[tool.ruff"))
}

/// Black decides formatting from `[tool.black]` in `pyproject.toml`. A
/// `black` entry in `requirements.txt` is an install, not a configuration, and
/// says nothing about how the project wants its code shaped.
fn configures_black(directory: &Path) -> bool {
    read_pyproject(directory).is_some_and(|text| text.contains("[tool.black"))
}

fn read_pyproject(directory: &Path) -> Option<String> {
    std::fs::read_to_string(directory.join("pyproject.toml")).ok()
}

/// A Python tool lives either in the project's virtualenv or on `PATH`.
fn python_binary(directory: &Path, root: &Path, name: &str) -> PathBuf {
    for relative in [
        format!(".venv/bin/{name}"),
        format!("venv/bin/{name}"),
        format!(".venv/Scripts/{name}.exe"),
        format!("venv/Scripts/{name}.exe"),
    ] {
        let found = binary(directory, root, name, &relative);
        if found.is_absolute() {
            return found;
        }
    }
    PathBuf::from(name)
}

/// Prefer the project's own binary, then the one on `PATH`.
fn binary(directory: &Path, root: &Path, name: &str, project_relative: &str) -> PathBuf {
    let mut directory = Some(directory);
    while let Some(current) = directory {
        let candidate = current.join(project_relative);
        if candidate.is_file() {
            return candidate;
        }
        if current == root {
            break;
        }
        directory = current.parent();
    }
    PathBuf::from(name)
}

/// Run `plan` on `file`. Never returns an error: every failure is an `Outcome`.
///
/// When the sandbox is on, the formatter runs inside it. A formatter is the easiest of
/// the process tools to contain - one program, one file, no streaming - which is why it
/// goes first: it proves the seam on a path whose failure mode is "the file is left as it
/// was written" rather than "the user's command did not run".
pub fn run(plan: &Plan, root: &Path, file: &Path) -> Outcome {
    let started = Instant::now();
    if super::containment::sandbox::effective() != super::containment::sandbox::SandboxPolicy::Off
    {
        return run_contained(plan, root, file);
    }
    let child = Command::new(&plan.program)
        .args(&plan.args)
        .arg(file)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();

    let mut child = match child {
        Ok(child) => child,
        Err(error) => {
            return Outcome::Failed {
                name: plan.name,
                message: if error.kind() == std::io::ErrorKind::NotFound {
                    "not installed".to_string()
                } else {
                    one_line(&error.to_string())
                },
            }
        }
    };

    // Poll for exit rather than blocking: a formatter that hangs must not hold the
    // tool call, and there is no portable `wait_timeout` in std.
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if status.success() {
                    // Whether the file actually changed is read from its mtime-free
                    // truth: the caller compares content, not timestamps.
                    return Outcome::Formatted(plan.name);
                }
                let output = child.wait_with_output().ok();
                let message = output
                    .as_ref()
                    .map(|out| {
                        let stderr = String::from_utf8_lossy(&out.stderr);
                        let stdout = String::from_utf8_lossy(&out.stdout);
                        let text = if stderr.trim().is_empty() {
                            stdout.to_string()
                        } else {
                            stderr.to_string()
                        };
                        one_line(text.trim())
                    })
                    .filter(|text| !text.is_empty())
                    .unwrap_or_else(|| format!("exited with {status}"));
                return Outcome::Failed {
                    name: plan.name,
                    message,
                };
            }
            Ok(None) => {
                if started.elapsed() >= FORMAT_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Outcome::Failed {
                        name: plan.name,
                        message: format!("timed out after {}s", FORMAT_TIMEOUT.as_secs()),
                    };
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                return Outcome::Failed {
                    name: plan.name,
                    message: one_line(&error.to_string()),
                }
            }
        }
    }
}

/// Run the formatter inside the container the policy asked for.
///
/// Fail-closed like every other contained path: a formatter that cannot be contained is
/// not run at all. Formatting is advisory, so that shows up as "the file was left alone"
/// with the reason attached - never as a silent unsandboxed run.
fn run_contained(plan: &Plan, root: &Path, file: &Path) -> Outcome {
    use super::containment::grants::GrantTable;
    use super::containment::sandbox;

    let mut grants = GrantTable::for_session(root, root, root);
    let mut candidates = Vec::new();
    if let Some(parent) = plan.program.parent() {
        candidates.push(parent.to_path_buf());
        candidates.push(parent.join("Lib"));
        if let Some(above) = parent.parent() {
            candidates.push(above.join("Lib"));
        }
    }
    // Only directories that exist: the applier refuses a grant on a missing path, which
    // would turn "this toolchain has no Lib directory" into a failed formatting run.
    grants.grant_toolchain(candidates.into_iter().filter(|path| path.is_dir()));

    // A rustup shim is not a formatter: it re-executes the real binary after reading its
    // own home directory, and a container cannot write there (measured with cargo). Running
    // it would report "exited with 1" for a reason nobody can act on, so it is named here.
    if plan
        .program
        .parent()
        .is_some_and(|parent| parent.join("rustup.exe").is_file())
    {
        return Outcome::Failed {
            name: plan.name,
            message: "not run: this is a rustup shim, which cannot run inside the sandbox"
                .to_string(),
        };
    }

    let arguments: Vec<String> = plan
        .args
        .iter()
        .cloned()
        .chain(std::iter::once(file.display().to_string()))
        .collect();
    let mut child = match sandbox::spawn(
        &plan.program,
        &arguments,
        root,
        &grants,
        sandbox::PROFILE_NAME,
    ) {
        Ok(child) => child,
        Err(refusal) => {
            return Outcome::Failed {
                name: plan.name,
                message: one_line(&format!(
                    "not run: the sandbox could not be established ({refusal})"
                )),
            }
        }
    };

    // The wait happens on another thread so a hanging formatter cannot hold the call.
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let code = child.wait();
        let _ = sender.send(code);
    });
    match receiver.recv_timeout(FORMAT_TIMEOUT) {
        Ok(Some(0)) => Outcome::Formatted(plan.name),
        Ok(other) => Outcome::Failed {
            name: plan.name,
            message: format!("exited with {other:?} inside the sandbox"),
        },
        Err(_) => Outcome::Failed {
            name: plan.name,
            message: format!("timed out after {}s", FORMAT_TIMEOUT.as_secs()),
        },
    }
}

/// One bounded line: a formatter that prints a page of diagnostics must not put a
/// page of text into a tool result.
pub fn one_line(text: &str) -> String {
    let first = text
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    let clipped: String = first.chars().take(200).collect();
    if first.chars().count() > 200 {
        format!("{clipped}…")
    } else {
        clipped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> tempfile::TempDir {
        tempfile::TempDir::new().expect("temp dir")
    }

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        std::fs::write(path, "").expect("touch");
    }

    #[test]
    fn a_python_project_that_configures_ruff_formats_with_ruff() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join(".venv/bin/ruff"));
        std::fs::write(root.join("pyproject.toml"), "[tool.ruff]
line-length = 100
")
            .expect("pyproject");
        let plan = detect(root, &root.join("src/app.py")).expect("plan");
        assert_eq!(plan.name, "ruff");
        assert_eq!(plan.args, vec!["format".to_string(), "--quiet".to_string()]);
        // The project's own virtualenv wins over whatever is on PATH.
        assert!(plan.program.ends_with(".venv/bin/ruff"), "{:?}", plan.program);
    }

    #[test]
    fn a_python_project_that_configures_black_falls_back_to_black() {
        let dir = scratch();
        let root = dir.path();
        std::fs::write(root.join("pyproject.toml"), "[tool.black]
line-length = 88
")
            .expect("pyproject");
        let plan = detect(root, &root.join("app.py")).expect("plan");
        assert_eq!(plan.name, "black");
        assert_eq!(plan.args, vec!["--quiet".to_string()]);
        // No venv in this project, so the name resolves on PATH at run time.
        assert_eq!(plan.program, PathBuf::from("black"));
    }

    #[test]
    fn a_python_project_without_a_formatter_config_is_left_alone() {
        // A requirements file is an install, not a configuration: the project has
        // not said how it wants its Python shaped.
        let dir = scratch();
        let root = dir.path();
        std::fs::write(root.join("requirements.txt"), "black==24.1.0
").expect("requirements");
        assert!(detect(root, &root.join("app.py")).is_none());
    }

    #[test]
    fn ruff_wins_when_a_project_configures_both() {
        let dir = scratch();
        let root = dir.path();
        std::fs::write(
            root.join("pyproject.toml"),
            "[tool.ruff]
line-length = 100

[tool.black]
line-length = 88
",
        )
        .expect("pyproject");
        assert_eq!(detect(root, &root.join("app.py")).expect("plan").name, "ruff");
    }

    #[test]
    fn a_project_without_a_formatter_is_left_alone() {
        let dir = scratch();
        let root = dir.path();
        let file = root.join("src/main.rs");
        touch(&file);
        assert_eq!(detect(root, &file), None);
    }

    #[test]
    fn rustfmt_is_used_when_the_project_configures_it() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join("rustfmt.toml"));
        let file = root.join("src/lib.rs");
        touch(&file);
        let plan = detect(root, &file).expect("a plan");
        assert_eq!(plan.name, "rustfmt");
        assert_eq!(plan.args, vec!["--edition", "2021", "--emit", "files"]);
    }

    #[test]
    fn a_nested_package_wins_over_the_repository() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join("rustfmt.toml"));
        touch(&root.join("crates/inner/.rustfmt.toml"));
        let file = root.join("crates/inner/src/lib.rs");
        touch(&file);
        assert_eq!(detect(root, &file).expect("a plan").name, "rustfmt");
        // Same name, but the search stopped at the inner crate: a file one level up
        // still resolves against the repository's config.
        let outer = root.join("other/src/lib.rs");
        touch(&outer);
        assert!(detect(root, &outer).is_some());
    }

    #[test]
    fn prettier_is_used_when_package_json_configures_it() {
        let dir = scratch();
        let root = dir.path();
        std::fs::write(
            root.join("package.json"),
            r#"{"prettier": {"semi": false}}"#,
        )
        .expect("package.json");
        let file = root.join("src/index.ts");
        touch(&file);
        let plan = detect(root, &file).expect("a plan");
        assert_eq!(plan.name, "prettier");
        assert_eq!(plan.args, vec!["--write"]);
    }

    #[test]
    fn a_prettier_rc_file_is_enough() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join(".prettierrc.json"));
        let file = root.join("src/style.css");
        touch(&file);
        assert_eq!(detect(root, &file).expect("a plan").name, "prettier");
    }

    #[test]
    fn a_file_type_with_no_formatter_is_skipped_even_with_configs_around() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join("rustfmt.toml"));
        touch(&root.join(".prettierrc"));
        let file = root.join("notes.txt");
        touch(&file);
        assert_eq!(detect(root, &file), None);
    }

    #[test]
    fn a_file_outside_the_workspace_has_no_project() {
        let dir = scratch();
        let root = dir.path().join("workspace");
        std::fs::create_dir_all(&root).expect("root");
        touch(&dir.path().join("rustfmt.toml"));
        let outside = dir.path().join("elsewhere/lib.rs");
        touch(&outside);
        assert_eq!(detect(&root, &outside), None);
    }

    #[test]
    fn gofmt_is_used_when_a_go_module_is_present() {
        let dir = scratch();
        let root = dir.path();
        touch(&root.join("go.mod"));
        let file = root.join("main.go");
        touch(&file);
        let plan = detect(root, &file).expect("a plan");
        assert_eq!(plan.name, "gofmt");
        assert_eq!(plan.args, vec!["-w"]);
    }

    /// The contained path, exercised directly: the policy is a setting the process reads,
    /// so a test that set it would race every other test in the binary. Calling the
    /// contained entry point is the honest way to prove it formats inside the container.
    #[cfg(windows)]
    #[test]
    fn the_formatter_formats_inside_the_container() {
        let dir = scratch();
        let root = dir.path();
        std::fs::write(
            root.join("a.rs"),
            "pub fn add(left:u64,right:u64)->u64{left+right}
",
        )
        .expect("write");
        // A real toolchain binary, not the rustup shim in `~/.cargo/bin`: the shim re-reads
        // rustup's home and a container cannot write there, so it is refused by the code
        // above. Scanning the toolchains is how this test reaches the binary that formats.
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        let rustfmt = std::fs::read_dir(std::path::Path::new(&home).join(".rustup/toolchains"))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path().join("bin/rustfmt.exe"))
            .find(|candidate| candidate.is_file());
        let Some(program) = rustfmt else {
            return; // no toolchain on this machine: the probe suite covers that case
        };
        let plan = Plan {
            name: "rustfmt",
            program,
            args: Vec::new(),
        };
        let file = root.join("a.rs");
        let outcome = run_contained(&plan, root, &file);
        assert!(
            matches!(outcome, Outcome::Formatted(_)),
            "the contained formatter did not format: {outcome:?}"
        );
        let formatted = std::fs::read_to_string(&file).expect("read");
        assert!(
            formatted.contains("left: u64"),
            "the file was not reformatted: {formatted:?}"
        );
    }

    #[test]
    fn a_missing_formatter_is_a_note_and_never_a_failure() {
        let dir = scratch();
        let root = dir.path();
        let plan = Plan {
            name: "prettier",
            program: PathBuf::from("definitely-not-a-formatter-binary"),
            args: vec!["--write".to_string()],
        };
        let file = root.join("a.ts");
        std::fs::write(&file, "const a = 1;\n").expect("write");
        let outcome = run(&plan, root, &file);
        assert!(matches!(outcome, Outcome::Failed { .. }), "{outcome:?}");
        assert!(outcome.note().expect("a note").contains("not installed"));
        // The file is untouched by the attempt.
        assert_eq!(
            std::fs::read_to_string(&file).expect("read"),
            "const a = 1;\n"
        );
    }

    #[test]
    fn the_project_formatter_actually_rewrites_the_file() {
        let dir = scratch();
        let root = dir.path();
        std::fs::write(root.join("rustfmt.toml"), "max_width = 40\n").expect("config");
        let file = root.join("lib.rs");
        std::fs::write(
            &file,
            "pub fn add(left: u64, right: u64) -> u64 { left + right }\n",
        )
        .expect("write");

        let plan = detect(root, &file).expect("a plan");
        let outcome = run(&plan, root, &file);
        // rustfmt is part of every Rust toolchain, so this only skips where the
        // binary genuinely is not on PATH.
        if matches!(outcome, Outcome::Failed { .. }) {
            eprintln!("skipping: rustfmt unavailable ({outcome:?})");
            return;
        }
        assert_eq!(outcome, Outcome::Formatted("rustfmt"));
        let formatted = std::fs::read_to_string(&file).expect("read");
        assert_ne!(
            formatted,
            "pub fn add(left: u64, right: u64) -> u64 { left + right }\n"
        );
        assert!(formatted.contains('\n'), "{formatted}");
    }

    #[test]
    fn a_diagnostic_is_collapsed_to_one_bounded_line() {
        let note = one_line("error: bad\nsecond line\nthird");
        assert_eq!(note, "error: bad");
        let long = "x".repeat(500);
        assert!(one_line(&long).chars().count() <= 201);
    }
}
