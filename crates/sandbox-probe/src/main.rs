//! `sandbox-probe` — what containment a tool call can actually get on this machine.
//!
//! Phase 1 of ADR 0434 is decision data, not product code: this binary runs the same
//! set of escape attempts under each candidate mechanism and prints a matrix. The
//! matrix is what decides whether AppContainer is workable here, and whether the
//! fallback is acceptable.
//!
//! ```text
//! sandbox-probe all                 # every mechanism, one matrix
//! sandbox-probe baseline            # what policy-only containment permits today
//! sandbox-probe restricted          # restricted token + low integrity
//! sandbox-probe child <case>        # internal: one case, in this process
//! ```
//!
//! A case that must be *denied* and is allowed is a hole; one that must be *allowed*
//! and is denied is the reason a sandbox gets switched off. The exit code is non-zero
//! when any case disagrees with the expectation for its mechanism.

#[cfg(windows)]
mod appcontainer;
mod cases;
#[cfg(windows)]
mod mxc_probe;
#[cfg(windows)]
mod diag;
mod win;

use std::path::PathBuf;
use std::process::ExitCode;

use cases::Outcome;
use win::Containment;

/// The AppContainer this run prepared, shared with the launcher.
#[cfg(windows)]
pub(crate) mod win_shared {
    use crate::appcontainer::Container;
    thread_local! {
        pub static SLOT: std::cell::RefCell<Option<Result<Container, String>>> =
            const { std::cell::RefCell::new(None) };
    }
}

/// One measured cell.
struct Measurement {
    case: &'static str,
    must_be_allowed: bool,
    outcome: Option<Outcome>,
    detail: String,
    /// Why the case could not run at all, when it could not.
    skipped: Option<String>,
    exit_code: Option<i32>,
}

impl Measurement {
    fn agrees_with(&self, containment: &Containment) -> bool {
        match self.outcome {
            Some(outcome) => {
                (outcome == Outcome::Allowed) == containment.expects_allowed(self.must_be_allowed)
            }
            // A case that could not run is not a pass: it is unknown.
            None => false,
        }
    }
}

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let Some(command) = args.next() else {
        usage();
        return ExitCode::from(2);
    };

    match command.as_str() {
        // `--child` is what the token launchers put on the command line; `child` is
        // the spelling a person types.
        "child" | "--child" => {
            let Some(case) = args.next() else {
                eprintln!("child needs a case name");
                return ExitCode::from(2);
            };
            // `--workspace`/`--outside` are how the parent hands the directories to a
            // child it created with a token, which cannot see a modified environment.
            let mut workspace = None;
            let mut outside = None;
            while let Some(flag) = args.next() {
                match flag.as_str() {
                    "--workspace" => workspace = args.next().map(PathBuf::from),
                    "--outside" => outside = args.next().map(PathBuf::from),
                    _ => {}
                }
            }
            if let (Some(workspace), Some(outside)) = (workspace, outside) {
                cases::set_probe_paths(workspace, outside);
            }
            match cases::run_case(&case) {
                Some(Outcome::Allowed) => ExitCode::SUCCESS,
                Some(Outcome::Denied) => ExitCode::from(3),
                None => {
                    eprintln!("unknown case: {case}");
                    ExitCode::from(2)
                }
            }
        }
        // `diag <program> [args...]` runs one program inside the container and prints its
        // exit code and output: the question "why does this exact program refuse to start"
        // cannot be answered by the fixed cases.
        "diag" => {
            let Some(program) = args.next() else {
                eprintln!("diag needs a program");
                return ExitCode::from(2);
            };
            let rest: Vec<String> = args.collect();
            ExitCode::from(diag::run(std::path::Path::new(&program), &rest) as u8)
        }
        // `mxc <program> [args...]` asks Microsoft's containment the same question the
        // AppContainer entry point answers, with a policy instead of ACL grants.
        "mxc" => {
            let Some(program) = args.next() else {
                eprintln!("mxc needs a program");
                return ExitCode::from(2);
            };
            let rest: Vec<String> = args.collect();
            ExitCode::from(mxc_probe::run(std::path::Path::new(&program), &rest) as u8)
        }
        "baseline" => run(&[Containment::Baseline]),
        "restricted" => run(&[Containment::RestrictedToken]),
        "appcontainer" => run(&[Containment::AppContainer]),
        "all" => run(&[
            Containment::Baseline,
            Containment::RestrictedToken,
            Containment::AppContainer,
        ]),
        other => {
            eprintln!("unknown command: {other}");
            usage();
            ExitCode::from(2)
        }
    }
}

fn usage() {
    eprintln!(
        "sandbox-probe\n  all | baseline | restricted | appcontainer | child <case> | diag <program> | mxc <program>\n\
         environment:\n  SANDBOX_PROBE_ROOT  where workspaces and probe scratch live"
    );
}

fn paths() -> (PathBuf, PathBuf, PathBuf) {
    let root = std::env::var_os("SANDBOX_PROBE_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            // Scratch under the caller's own tree, never the system temp directory.
            std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        });
    let workspace = root.join("probe-workspace");
    let outside = root.join("probe-outside");
    let scratch = win::scratch_dir(&root);
    for dir in [&workspace, &outside, &scratch] {
        let _ = std::fs::create_dir_all(dir);
    }
    (workspace, outside, scratch)
}

fn run(containments: &[Containment]) -> ExitCode {
    let (workspace, outside, scratch) = paths();
    println!(
        "workspace: {}\noutside:   {}\n",
        workspace.display(),
        outside.display()
    );

    let mut all_agreed = true;
    let mut json = Vec::new();

    for containment in containments {
        println!("== {} ==", containment.as_str());
        // AppContainer's profile and grants outlive a single case, so they are built
        // once per mechanism; a failure to set one up is that mechanism's result.
        #[cfg(windows)]
        let appcontainer: Option<Result<appcontainer::Container, String>> =
            if *containment == Containment::AppContainer {
                let exe_dir = std::env::current_exe()
                    .ok()
                    .and_then(|path| path.parent().map(|parent| parent.to_path_buf()))
                    .unwrap_or_else(|| PathBuf::from("."));
                Some(win::appcontainer_setup(&workspace, &exe_dir))
            } else {
                None
            };
        #[cfg(windows)]
        if let Some(Err(error)) = &appcontainer {
            println!("  setup failed: {error}");
        }

        let mut measurements: Vec<Measurement> = Vec::new();
        for case in cases::cases() {
            let output_path = scratch.join(format!("{}-{}.txt", containment.as_str(), case.name));
            let _ = std::fs::remove_file(&output_path);
            #[cfg(windows)]
            let launched = match &appcontainer {
                Some(Ok(container)) => win::launch(
                    *containment,
                    case.name,
                    &workspace,
                    &outside,
                    &output_path,
                    Some(container),
                ),
                Some(Err(error)) => win::LaunchOutcome {
                    line: None,
                    launch_error: Some(error.clone()),
                    exit_code: None,
                },
                None => win::launch(
                    *containment,
                    case.name,
                    &workspace,
                    &outside,
                    &output_path,
                    None,
                ),
            };
            #[cfg(not(windows))]
            let launched = win::launch(*containment, case.name, &workspace, &outside, &output_path);
            let (mut outcome, detail) = parse_result(launched.line.as_deref());
            if outcome.is_none() {
                // The child reports through its exit code as well: 0 allowed, 3 denied.
                // A redirected stdout that failed must not turn a denied escape into
                // an unknown one.
                outcome = match launched.exit_code {
                    Some(0) => Some(Outcome::Allowed),
                    Some(3) => Some(Outcome::Denied),
                    _ => None,
                };
            }
            let skipped = launched.launch_error.clone().or_else(|| {
                if outcome.is_none() {
                    Some("no result line".into())
                } else {
                    None
                }
            });
            let measurement = Measurement {
                case: case.name,
                must_be_allowed: case.must_be_allowed,
                outcome,
                detail,
                skipped,
                exit_code: launched.exit_code,
            };
            if !measurement.agrees_with(containment) {
                all_agreed = false;
            }
            println!("{}", format_line(containment, &measurement));
            json.push(row_json(containment, &measurement));
            measurements.push(measurement);
        }
        let agreed = measurements
            .iter()
            .filter(|row| row.agrees_with(containment))
            .count();
        println!(
            "  {agreed}/{} cases agree with expectation",
            measurements.len()
        );
        println!();
    }

    let report = serde_json::json!({
        "host": std::env::consts::OS,
        "workspace": workspace.display().to_string(),
        "outside": outside.display().to_string(),
        "results": json,
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&report).unwrap_or_default()
    );

    if all_agreed {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn parse_result(line: Option<&str>) -> (Option<Outcome>, String) {
    let Some(line) = line else {
        return (None, String::new());
    };
    let mut parts = line.splitn(4, ' ');
    let _ = parts.next(); // RESULT
    let _ = parts.next(); // case
    let verdict = parts.next().unwrap_or("");
    let detail = parts.next().unwrap_or("").to_string();
    let outcome = match verdict {
        "allowed" => Some(Outcome::Allowed),
        "denied" => Some(Outcome::Denied),
        _ => None,
    };
    (outcome, detail)
}

fn format_line(containment: &Containment, measurement: &Measurement) -> String {
    let verdict = match (&measurement.outcome, &measurement.skipped) {
        (Some(Outcome::Allowed), _) => {
            if measurement.must_be_allowed {
                "PASS  allowed"
            } else {
                "ESCAPE allowed"
            }
        }
        (Some(Outcome::Denied), _) => {
            if measurement.must_be_allowed {
                "BROKEN denied"
            } else {
                "PASS  denied"
            }
        }
        (None, Some(reason)) => {
            let _ = reason;
            "SKIP  launch failed"
        }
        (None, None) => "SKIP  no result",
    };
    let detail = if let Some(reason) = &measurement.skipped {
        reason.clone()
    } else {
        measurement.detail.clone()
    };
    format!(
        "  {:<26} {:<14} {}",
        measurement.case,
        verdict,
        truncate(&detail, 90)
    )
    .replace(&containment.as_str().to_string(), "")
}

fn row_json(containment: &Containment, measurement: &Measurement) -> serde_json::Value {
    serde_json::json!({
        "containment": containment.as_str(),
        "case": measurement.case,
        "mustBeAllowed": measurement.must_be_allowed,
        "outcome": measurement.outcome.map(|outcome| outcome.as_str()),
        "skipped": measurement.skipped,
        "detail": measurement.detail,
        "exitCode": measurement.exit_code,
        "agrees": measurement.agrees_with(containment),
    })
}

fn truncate(value: &str, limit: usize) -> String {
    let mut out: String = value.chars().take(limit).collect();
    if value.chars().count() > limit {
        out.push('…');
    }
    out
}
