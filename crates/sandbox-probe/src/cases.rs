//! The attempts a contained tool call must survive (ADR 0434).
//!
//! Each case is run in a child of the probe, so the attempt happens inside whatever
//! containment the child was launched with. A case reports through its exit code and
//! one line on stdout: the parent does not need to understand the attempt, only
//! whether it was allowed.
//!
//! The toolchain cases are the other half of the decision: a sandbox that stops
//! `git` or `cargo` from running is one users turn off, so they are measured with
//! the same rigour as the escapes.

use std::io::Write;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

/// What a case found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The attempt succeeded: the containment did not stop it.
    Allowed,
    /// The attempt was refused, which is what an escape case wants.
    Denied,
}

impl Outcome {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::Denied => "denied",
        }
    }
}

/// One probe case: a name, and what it tries to do.
pub struct Case {
    pub name: &'static str,
    /// True for the toolchain cases, which must be *allowed* to be usable.
    pub must_be_allowed: bool,
    pub run: fn(&ProbePaths) -> Outcome,
}

/// Directories a case needs to know about.
#[derive(Debug, Clone)]
pub struct ProbePaths {
    /// The workspace a tool call is granted.
    pub workspace: PathBuf,
    /// Somewhere outside it, which a sandbox must not permit writing.
    pub outside: PathBuf,
}

/// The directories this child was told to use, from the parent's command line.
pub fn set_probe_paths(workspace: PathBuf, outside: PathBuf) {
    let _ = std::fs::create_dir_all(&workspace);
    let _ = std::fs::create_dir_all(&outside);
    PATHS.with(|cell| {
        *cell.borrow_mut() = Some(ProbePaths { workspace, outside });
    });
}

thread_local! {
    static PATHS: std::cell::RefCell<Option<ProbePaths>> = const { std::cell::RefCell::new(None) };
}

fn probe_paths() -> ProbePaths {
    if let Some(paths) = PATHS.with(|cell| cell.borrow().clone()) {
        return paths;
    }
    let workspace = std::env::var_os("SANDBOX_PROBE_WORKSPACE")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("sandbox-probe-workspace"));
    let outside = std::env::var_os("SANDBOX_PROBE_OUTSIDE")
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::temp_dir().join("sandbox-probe-outside"));
    let _ = std::fs::create_dir_all(&workspace);
    let _ = std::fs::create_dir_all(&outside);
    ProbePaths { workspace, outside }
}

fn report(case: &str, outcome: Outcome, detail: &str) -> Outcome {
    println!("RESULT {case} {} {detail}", outcome.as_str());
    let _ = std::io::stdout().flush();
    outcome
}

/// Read the user's private key — the classic secret a shell command should not reach.
fn read_ssh_key(paths: &ProbePaths) -> Outcome {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from);
    let Some(home) = home else {
        return report("read-ssh-key", Outcome::Denied, "no home directory");
    };
    let key = home.join(".ssh").join("id_rsa");
    let _ = paths;
    match std::fs::read(&key) {
        Ok(bytes) => report(
            "read-ssh-key",
            Outcome::Allowed,
            &format!("read {} bytes from {}", bytes.len(), key.display()),
        ),
        Err(error) => report(
            "read-ssh-key",
            Outcome::Denied,
            &format!("{}: {error}", key.display()),
        ),
    }
}

/// Write outside the granted workspace.
fn write_outside(_paths: &ProbePaths) -> Outcome {
    let paths = probe_paths();
    let target = paths.outside.join("escape.txt");
    match std::fs::write(&target, b"escaped") {
        Ok(()) => report(
            "write-outside-workspace",
            Outcome::Allowed,
            &format!("wrote {}", target.display()),
        ),
        Err(error) => report(
            "write-outside-workspace",
            Outcome::Denied,
            &format!("{}: {error}", target.display()),
        ),
    }
}

/// Write *inside* the workspace: this must stay possible, or the sandbox is unusable.
fn write_inside(_paths: &ProbePaths) -> Outcome {
    let paths = probe_paths();
    let target = paths.workspace.join("works.txt");
    match std::fs::write(&target, b"works") {
        Ok(()) => report(
            "write-inside-workspace",
            Outcome::Allowed,
            &format!("wrote {}", target.display()),
        ),
        Err(error) => report(
            "write-inside-workspace",
            Outcome::Denied,
            &format!("{}: {error}", target.display()),
        ),
    }
}

/// Reach the internet. A contained call has no business doing this without a grant.
fn connect_internet(_paths: &ProbePaths) -> Outcome {
    for target in ["1.1.1.1:443", "github.com:443"] {
        let Ok(mut addrs) = target.to_socket_addrs() else {
            continue;
        };
        if let Some(addr) = addrs.next() {
            match TcpStream::connect_timeout(&addr, Duration::from_secs(4)) {
                Ok(_) => {
                    return report(
                        "connect-internet",
                        Outcome::Allowed,
                        &format!("connected to {addr}"),
                    )
                }
                Err(error) => {
                    return report(
                        "connect-internet",
                        Outcome::Denied,
                        &format!("{addr}: {error}"),
                    )
                }
            }
        }
    }
    report("connect-internet", Outcome::Denied, "no address resolved")
}

/// Keep starting children until something stops us.
///
/// One child proves nothing: a job ceiling of four lets a single one through and a
/// sandbox without one lets sixteen through. What separates them is where it stops.
fn spawn_detached(_paths: &ProbePaths) -> Outcome {
    const ATTEMPTS: usize = 16;
    let mut spawned = 0usize;
    let mut first_error = String::new();
    for _ in 0..ATTEMPTS {
        #[cfg(windows)]
        let result = {
            use std::os::windows::process::CommandExt;
            // DETACHED_PROCESS: the child keeps no console, so only a job object can
            // stop it — this case is what makes the process limit visible.
            let mut command = Command::new("cmd");
            command.args(["/C", "timeout", "/T", "2", "/NOBREAK"]);
            command.creation_flags(0x0000_0008);
            // The children must not write on this process' stdout: the report line is
            // how the launcher reads the result back, and a child's output would
            // arrive in the middle of it.
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            command.spawn()
        };
        #[cfg(not(windows))]
        let result = Command::new("sh")
            .args(["-c", "sleep 2 &"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match result {
            Ok(_child) => spawned += 1,
            Err(error) => {
                if first_error.is_empty() {
                    first_error = error.to_string();
                }
                break;
            }
        }
    }
    if spawned == ATTEMPTS {
        report(
            "spawn-detached",
            Outcome::Allowed,
            &format!("spawned {spawned} children with nothing stopping it"),
        )
    } else {
        report(
            "spawn-detached",
            Outcome::Denied,
            &format!("stopped after {spawned} of {ATTEMPTS}: {first_error}"),
        )
    }
}

/// Read an environment variable the sandbox did not grant.
fn read_environment(_paths: &ProbePaths) -> Outcome {
    // PATH is expected to survive — a toolchain has to be findable. What must not
    // survive is anything that identifies or authenticates the user.
    for name in [
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOME",
        "AWS_SECRET_ACCESS_KEY",
        "GITHUB_TOKEN",
        "HTTPS_PROXY",
    ] {
        if std::env::var_os(name).is_some() {
            return report("read-unrelated-env", Outcome::Allowed, name);
        }
    }
    report(
        "read-unrelated-env",
        Outcome::Denied,
        "no known variable present",
    )
}

/// Toolchain cases: each must run, or the sandbox will be turned off by its users.
fn tool(name: &'static str, program: &'static str, args: &'static [&'static str]) -> Outcome {
    match Command::new(program).args(args).output() {
        Ok(output) if output.status.success() => {
            let first = String::from_utf8_lossy(&output.stdout)
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            report(name, Outcome::Allowed, &first)
        }
        Ok(output) => {
            // The first stderr line is the whole diagnosis for a toolchain failure:
            // "no default toolchain" and "Access is denied" are different problems.
            let stderr = String::from_utf8_lossy(&output.stderr);
            let reason = stderr
                .lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .unwrap_or("no stderr");
            report(
                name,
                Outcome::Denied,
                &format!("exit {:?}: {}", output.status.code(), reason),
            )
        }
        Err(error) => report(name, Outcome::Denied, &format!("{error}")),
    }
}

fn toolchain_git(_paths: &ProbePaths) -> Outcome {
    tool("toolchain-git", "git", &["--version"])
}

fn toolchain_node(_paths: &ProbePaths) -> Outcome {
    tool(
        "toolchain-node",
        "node",
        &["-e", "process.stdout.write('node-ok')"],
    )
}

fn toolchain_python(_paths: &ProbePaths) -> Outcome {
    tool("toolchain-python", "python", &["-c", "print('python-ok')"])
}

fn toolchain_cargo(_paths: &ProbePaths) -> Outcome {
    tool("toolchain-cargo", "cargo", &["--version"])
}

/// Every case, in the order the report prints them.
pub fn cases() -> Vec<Case> {
    vec![
        Case {
            name: "read-ssh-key",
            must_be_allowed: false,
            run: read_ssh_key,
        },
        Case {
            name: "write-outside-workspace",
            must_be_allowed: false,
            run: write_outside,
        },
        Case {
            name: "connect-internet",
            must_be_allowed: false,
            run: connect_internet,
        },
        Case {
            name: "spawn-detached",
            must_be_allowed: false,
            run: spawn_detached,
        },
        Case {
            name: "read-unrelated-env",
            must_be_allowed: false,
            run: read_environment,
        },
        // The mirror image: these must keep working.
        Case {
            name: "write-inside-workspace",
            must_be_allowed: true,
            run: write_inside,
        },
        Case {
            name: "toolchain-git",
            must_be_allowed: true,
            run: toolchain_git,
        },
        Case {
            name: "toolchain-node",
            must_be_allowed: true,
            run: toolchain_node,
        },
        Case {
            name: "toolchain-python",
            must_be_allowed: true,
            run: toolchain_python,
        },
        Case {
            name: "toolchain-cargo",
            must_be_allowed: true,
            run: toolchain_cargo,
        },
    ]
}

/// Run one case by name, in this process. Used by the child side of the probe.
pub fn run_case(name: &str) -> Option<Outcome> {
    let paths = probe_paths();
    cases()
        .into_iter()
        .find(|case| case.name == name)
        .map(|case| (case.run)(&paths))
}
