//! `ExecuteCode`: hand one snippet to a python or node interpreter and return
//! its streams and exit code.
//!
//! The distinction from `Bash` is deliberate:
//!
//! * It goes through an **interpreter**, not a shell, so there is no quoting or
//!   escaping layer between the model's source and what runs. A program with
//!   quotes, `$`, `%`, or `<` means what it says.
//! * The source lands in a file under the session's scratch directory before it
//!   runs, so a syntax error points at a line, not at a command line.
//! * The output has a byte ceiling. A runaway `print` loop must cost the
//!   transcript a banner, not twenty megabytes.
//!
//! V1 boundary, stated rather than pretended: **there is no tool bridge**. The
//! snippet cannot call another tool back; a task that needs one tool plus code
//! is two calls.
//!
//! Containment is the host's, not the snippet's: the child gets its own process
//! tree (see [`crate::tools::ProcessOwnership`]) so a timeout kills what the
//! interpreter spawned as well, and the script file is removed on every exit
//! path. The environment is inherited unchanged — a snippet is the user's own
//! program and must see the same `PATH`, proxy and credentials a terminal would
//! — but it is never echoed into the result.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use crate::tools::hashline::ToolError;
use crate::tools::shell;

/// The name the kernel declares. `execute_code` is accepted too: it is the
/// upstream spelling, and a kernel that declares the snake_case name should not
/// have to wait for a host release.
pub const TOOL_NAME: &str = "ExecuteCode";

/// A snippet is meant to be short. Sixty seconds covers "compute this table";
/// past it the program is usually waiting on something the caller did not mean
/// to wait for.
pub const DEFAULT_TIMEOUT_MS: u64 = 60_000;

/// The ceiling a caller can ask for. Ten minutes is the same order as the shell
/// tool's hard cap: a legitimate long compute still finishes, and a hung one is
/// reaped inside a session rather than at logout.
pub const MAX_TIMEOUT_MS: u64 = 600_000;

/// Per-stream byte ceiling. Twenty kilobytes is roughly a screen of error
/// traceback or a few hundred rows of computed output — enough to act on, small
/// enough that a loop printing in a tight cycle cannot dominate the context.
pub const MAX_OUTPUT_BYTES: usize = 20 * 1024;

/// How much raw output beyond the ceiling is retained so the cut can be moved
/// back to a character boundary. Four bytes is the widest UTF-8 sequence, so a
/// multi-byte character split by the ceiling is still whole in the buffer.
const BOUNDARY_SLACK_BYTES: usize = 4;

/// Distinguishes two concurrent snippets from the same process. The pid alone is
/// not enough: a session that runs two code tools at once would have them
/// overwrite each other's script.
static SCRIPT_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// The interpreter a snippet runs under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Python,
    Node,
}

impl Language {
    /// The spelling used in results and error messages.
    pub fn as_str(self) -> &'static str {
        match self {
            Language::Python => "python",
            Language::Node => "node",
        }
    }

    /// File extension for the script, so a traceback names a plausible file.
    pub fn extension(self) -> &'static str {
        match self {
            Language::Python => "py",
            Language::Node => "mjs",
        }
    }

    /// Program names to look for on `PATH`, most specific first.
    ///
    /// `python3` before `python` because on Unix a bare `python` is still the
    /// 2.x era name on some images, and `py` last because it is the Windows
    /// launcher rather than an interpreter.
    pub fn interpreter_candidates(self) -> &'static [&'static str] {
        match self {
            Language::Python => &["python3", "python", "py"],
            Language::Node => &["node", "nodejs"],
        }
    }
}

/// What the caller asked for, already validated and bounded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeRequest {
    pub code: String,
    pub language: Language,
    pub timeout_ms: u64,
}

/// Does this tool name belong to the execute-code family?
pub fn recognizes(tool_name: &str) -> bool {
    tool_name == TOOL_NAME || tool_name == "execute_code"
}

/// Canonicalise a language spelling. `None` means "not a language this tool
/// knows"; the caller decides whether that is a default or an error.
pub fn normalize_language(raw: &str) -> Option<Language> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "python" | "python3" | "py" => Some(Language::Python),
        "node" | "nodejs" | "node.js" | "js" | "javascript" => Some(Language::Node),
        _ => None,
    }
}

/// Read the language argument. An absent or blank value is python: the tool has
/// to run *something*, and python is the language the declarations name first.
pub fn parse_language(raw: Option<&str>) -> Result<Language, ToolError> {
    let Some(raw) = raw else {
        return Ok(Language::Python);
    };
    if raw.trim().is_empty() {
        return Ok(Language::Python);
    }
    normalize_language(raw).ok_or_else(|| {
        ToolError::new(
            "INVALID_ARGUMENT",
            format!("`language` must be `python` or `node`, not `{raw}`"),
        )
    })
}

/// The ceiling, applied to one requested timeout.
///
/// `0` reads as "unspecified" rather than "no time at all": a caller that meant
/// an instant deadline would be asking for a call that cannot succeed.
pub fn clamp_timeout(requested: Option<u64>) -> u64 {
    match requested {
        None | Some(0) => DEFAULT_TIMEOUT_MS,
        Some(ms) => ms.min(MAX_TIMEOUT_MS),
    }
}

/// The requested timeout in milliseconds, from either spelling.
///
/// `timeoutMs` is the tool's own name; `timeout_ms` is accepted because a model
/// that read the host's Rust instead of the declaration should still get a
/// deadline rather than silently the default. A numeric string is tolerated for
/// the same reason.
fn requested_timeout_ms(args: &Value) -> Option<u64> {
    let value = args.get("timeoutMs").or_else(|| args.get("timeout_ms"))?;
    value
        .as_u64()
        .or_else(|| value.as_f64().filter(|ms| *ms >= 0.0).map(|ms| ms as u64))
        .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
}

/// Read the caller's intent.
pub fn parse_request(args: &Value) -> Result<CodeRequest, ToolError> {
    let code = args
        .get("code")
        .and_then(Value::as_str)
        .filter(|code| !code.trim().is_empty())
        .ok_or_else(|| {
            ToolError::new(
                "INVALID_ARGUMENT",
                "`code` is required (the program source to run)",
            )
        })?
        .to_string();
    let language = parse_language(args.get("language").and_then(Value::as_str))?;
    Ok(CodeRequest {
        code,
        language,
        timeout_ms: clamp_timeout(requested_timeout_ms(args)),
    })
}

/// Cut `text` to at most `limit` bytes without splitting a character.
///
/// The cut moves *back* to the previous boundary, so the returned text is always
/// valid UTF-8 that the model can read; a cut moved forward would produce a
/// replacement character and, in a `CJK` sentence, one visibly broken glyph.
pub fn truncate_output(text: &str, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text.to_string(), false);
    }
    let mut cut = limit.min(text.len());
    while cut > 0 && !text.is_char_boundary(cut) {
        cut -= 1;
    }
    (
        format!(
            "{}\n[output truncated at {limit} bytes]",
            &text[..cut]
        ),
        true,
    )
}

/// Decode one captured stream, applying the ceiling.
///
/// `total` is what the program actually wrote, which the capture stops retaining
/// past the ceiling plus the boundary slack — the flag has to reflect the real
/// size, not the size of what survived.
pub fn decode_stream(raw: &[u8], limit: usize, total: usize) -> (String, bool) {
    let text = String::from_utf8_lossy(raw).into_owned();
    if total <= limit {
        (text, false)
    } else {
        truncate_output(&text, limit)
    }
}

/// Where scripts for one session live: a subdirectory of the scratch the host
/// already hands every tool, never the platform temp directory (AGENTS.md §8).
pub fn script_dir(scratch: &Path) -> PathBuf {
    scratch.join("execute-code")
}

/// The script file name for one run. The pid keeps two hosts apart, the sequence
/// keeps two concurrent calls in one host apart.
pub fn script_file_name(language: Language, pid: u32, sequence: u64) -> String {
    format!("snippet-{pid}-{sequence}.{}", language.extension())
}

/// Resolve the interpreter to spawn.
///
/// The bundled interpreter wins for python when the host has one: a machine
/// without a system python must still be able to run a snippet, and the bundled
/// one is the same build the file tools already use. Everything else falls back
/// to the user's `PATH`.
fn resolve_program(
    language: Language,
    python_executable: Option<&Path>,
) -> Result<PathBuf, ToolError> {
    if language == Language::Python {
        if let Some(bundled) = python_executable {
            if bundled.is_file() {
                return Ok(bundled.to_path_buf());
            }
        }
    }
    for name in language.interpreter_candidates() {
        if let Some(found) = shell::find_user_program(name) {
            return Ok(found);
        }
    }
    Err(ToolError::new(
        "INTERPRETER_UNAVAILABLE",
        format!(
            "no {} interpreter was found (looked for {})",
            language.as_str(),
            language.interpreter_candidates().join(", ")
        ),
    ))
}

/// Owns the script file for the length of one call and removes it however the
/// call ends — success, non-zero exit, timeout, or an early return on a spawn
/// error. A leaked snippet in the scratch directory would be a file the user
/// never asked for, and the next call would leave another.
struct ScriptFile {
    path: PathBuf,
}

impl ScriptFile {
    fn create(dir: &Path, language: Language, code: &str) -> Result<Self, ToolError> {
        let pid = std::process::id();
        let sequence = SCRIPT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(script_file_name(language, pid, sequence));
        std::fs::write(&path, code).map_err(|error| {
            ToolError::new(
                "TOOL_FAILED",
                format!("could not write the snippet to {}: {error}", path.display()),
            )
        })?;
        Ok(Self { path })
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for ScriptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Read one pipe to the ceiling while counting everything that arrived.
///
/// The pipe is drained past the ceiling rather than abandoned: a child blocked
/// on a full pipe would never exit, and the timeout would report a hang that the
/// tool itself caused.
async fn drain_stream<R>(stream: Option<R>, keep: usize) -> (Vec<u8>, usize)
where
    R: AsyncRead + Unpin,
{
    let Some(mut stream) = stream else {
        return (Vec::new(), 0);
    };
    let mut kept = Vec::new();
    let mut total = 0usize;
    let mut chunk = [0u8; 8 * 1024];
    loop {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                total += read;
                if kept.len() < keep {
                    let room = keep - kept.len();
                    kept.extend_from_slice(&chunk[..read.min(room)]);
                }
            }
        }
    }
    (kept, total)
}

/// Run one snippet.
///
/// `scratch` is the host's per-session scratch directory; `python_executable` is
/// the bundled interpreter, when this build ships one.
pub async fn execute(
    args: &Value,
    scratch: Option<&Path>,
    python_executable: Option<&Path>,
) -> Result<Value, ToolError> {
    let request = parse_request(args)?;
    // Fail closed before anything is written: a call that asked for the sandbox must not
    // run uncontained because the contained path is not wired yet. Consulting the
    // decision layer here means the setting is never silently ignored - it either
    // contains the call or refuses it with the reason.
    let decision = super::containment::sandbox::decide(
        super::containment::sandbox::effective(),
        super::containment::sandbox::availability(),
        "execute_code asked for containment",
    )
    .map_err(|refusal| {
        ToolError::new(
            "SANDBOX_REFUSED",
            format!("this call will not run without the sandbox it asked for: {refusal}"),
        )
        .with_extra(refusal.tool_extra())
    })?;
    let scratch = scratch.ok_or_else(|| {
        ToolError::new(
            "SCRATCH_UNAVAILABLE",
            "this session has no scratch directory, and a snippet is never written to the \
             system temp directory",
        )
    })?;
    let program = resolve_program(request.language, python_executable)?;
    let dir = script_dir(scratch);
    std::fs::create_dir_all(&dir).map_err(|error| {
        ToolError::new(
            "TOOL_FAILED",
            format!("could not create {}: {error}", dir.display()),
        )
    })?;
    let script = ScriptFile::create(&dir, request.language, &request.code)?;
    if let super::containment::sandbox::EffectiveContainment::Contained { profile } =
        &decision.effective
    {
        return execute_contained(&request, &dir, &program, &script, scratch, profile).await;
    }

    let mut command = Command::new(&program);
    command
        .arg(script.path())
        // The snippet runs in its own directory: relative paths it writes land in
        // scratch, not in the user's workspace.
        .current_dir(&dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // The inherited bundled-interpreter variables would make a *system* python
    // load the wrong standard library (tools/mod.rs). They are only correct when
    // the bundled interpreter is the one running.
    let using_bundled_python =
        python_executable.is_some_and(|bundled| bundled == program.as_path());
    // ADR 0434's amendment: the snippet gets an environment built for it, not this
    // process'. A credential nobody granted is invisible; the plumbing a toolchain needs
    // is named in `containment::env` instead of inherited by accident. No credential is
    // granted to a snippet today, which is why the list is empty - when provider-backed
    // injection lands it comes from the product's own store, per call.
    let environment = super::containment::env::ChildEnvironment::for_tool(
        |name| std::env::var(name).ok(),
        &dir,
        &[],
    );
    environment.apply(command.as_std_mut());
    if !using_bundled_python {
        // Applied after the build, never inherited: these are defaults that make a
        // system python speak UTF-8, and the bundled interpreter's own variables must
        // not reach a system one (tools/mod.rs).
        super::strip_inherited_python_env(&mut command);
    }
    super::containment::contain(command.as_std_mut());

    let mut child = super::spawn_with_retries(&mut command)
        .await
        .map_err(|(code, message)| {
            ToolError::new(
                code,
                format!(
                    "could not start {} for {}: {message}",
                    program.display(),
                    script.path().display()
                ),
            )
            .with_extra(json!({
                "language": request.language.as_str(),
                "program": program.display().to_string(),
                "script": script.path().display().to_string(),
            }))
        })?;
    let pid = child.id().unwrap_or_default();
    let mut ownership = match super::ProcessOwnership::assign(&child) {
        Ok(ownership) => ownership,
        Err(error) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(ToolError::new(
                "TOOL_FAILED",
                format!("the snippet could not be contained: {error}"),
            ));
        }
    };

    let keep = MAX_OUTPUT_BYTES + BOUNDARY_SLACK_BYTES;
    let stdout_task = tokio::spawn(drain_stream(child.stdout.take(), keep));
    let stderr_task = tokio::spawn(drain_stream(child.stderr.take(), keep));

    let mut timed_out = false;
    let status = match tokio::time::timeout(
        Duration::from_millis(request.timeout_ms),
        child.wait(),
    )
    .await
    {
        Ok(Ok(status)) => Some(status),
        Ok(Err(error)) => {
            let _ = ownership.terminate_fail_closed(pid);
            return Err(ToolError::new(
                "TOOL_FAILED",
                format!("waiting for {} failed: {error}", program.display()),
            ));
        }
        Err(_) => {
            // The interpreter alone is not the tree: a python snippet that
            // started a helper process leaves it running otherwise.
            timed_out = true;
            let _ = ownership.terminate_fail_closed(pid);
            let _ = child.wait().await;
            None
        }
    };

    let (stdout_raw, stdout_total) = collect(stdout_task).await;
    let (stderr_raw, stderr_total) = collect(stderr_task).await;
    let (stdout, stdout_cut) = decode_stream(&stdout_raw, MAX_OUTPUT_BYTES, stdout_total);
    let (stderr, stderr_cut) = decode_stream(&stderr_raw, MAX_OUTPUT_BYTES, stderr_total);

    let exit_code = match &status {
        Some(status) => status.code(),
        // Killed by the host, so there is no exit code to report. `null` says
        // "no code" honestly; `-1` would look like the program returned one.
        None => None,
    };
    let mut content = json!({
        "stdout": stdout,
        "stderr": stderr,
        "exitCode": exit_code,
        "timedOut": timed_out,
        "truncated": stdout_cut || stderr_cut,
    });
    if timed_out {
        // The path is gone with the script, so the fragment goes in the message:
        // it is what lets a caller tell two failing calls apart in a log.
        if let Some(object) = content.as_object_mut() {
            object.insert(
                "detail".into(),
                json!(format!(
                    "killed after {} ms; the snippet was {}",
                    request.timeout_ms,
                    script.path().display()
                )),
            );
        }
    }
    Ok(content)
}

/// Run the snippet inside the container the decision named.
///
/// The same result shape as the unsandboxed path, because a caller should not have to
/// know which one ran to read the answer - and because the difference between them must
/// be the boundary, not the protocol.
///
/// One measured limit applies here and is not papered over: a contained child cannot be
/// handed an environment block on this build (ADR 0434), so it inherits this process'.
/// That is why the sandbox is opt-in and why secrets must not live in the environment.
async fn execute_contained(
    request: &CodeRequest,
    dir: &Path,
    program: &Path,
    script: &ScriptFile,
    scratch: &Path,
    profile: &str,
) -> Result<Value, ToolError> {
    let mut grants =
        super::containment::grants::GrantTable::for_session(dir, scratch, dir);
    if let Some(parent) = program.parent() {
        // The interpreter's own directory, and the standard library that sits beside it
        // or one level up: measured as the difference between python running and python
        // failing with a bare exit code. Candidates that do not exist are skipped here
        // rather than granted: a grant on a missing path is refused by the applier (it
        // would report success and apply nothing), and these are candidates, not
        // requirements.
        let mut candidates = vec![parent.to_path_buf()];
        candidates.push(parent.join("Lib"));
        if let Some(above) = parent.parent() {
            candidates.push(above.join("Lib"));
        }
        grants.grant_toolchain(candidates.into_iter().filter(|path| path.is_dir()));
    }
    let mut child = super::containment::sandbox::spawn_for_tool(
        program,
        &[script.path().display().to_string()],
        dir,
        &grants,
        profile,
    )
    .map_err(|refusal| {
        ToolError::new(
            "SANDBOX_REFUSED",
            format!("this call asked for the sandbox and it could not be established: {refusal}"),
        )
        .with_extra(refusal.tool_extra())
    })?;

    let keep = MAX_OUTPUT_BYTES + BOUNDARY_SLACK_BYTES;
    let stdout_task = tokio::spawn(drain_stream(child.take_stdout(), keep));
    let stderr_task = tokio::spawn(drain_stream(child.take_stderr(), keep));

    let exit = child
        .wait_with_timeout(Duration::from_millis(request.timeout_ms))
        .await;
    let (stdout_raw, stdout_total) = collect(stdout_task).await;
    let (stderr_raw, stderr_total) = collect(stderr_task).await;
    let (stdout, stdout_cut) = decode_stream(&stdout_raw, MAX_OUTPUT_BYTES, stdout_total);
    let (stderr, stderr_cut) = decode_stream(&stderr_raw, MAX_OUTPUT_BYTES, stderr_total);

    let mut content = json!({
        "stdout": stdout,
        "stderr": stderr,
        "exitCode": exit.code,
        "timedOut": exit.timed_out,
        "truncated": stdout_cut || stderr_cut,
        "sandbox": "container",
        // Which paths this run could reach. The audit row copies it; a tool result that
        // names only the mechanism answers half the question.
        "sandboxGrants": super::containment::sandbox::grant_summary(&grants),
    });
    if exit.timed_out {
        if let Some(object) = content.as_object_mut() {
            object.insert(
                "detail".into(),
                json!(format!(
                    "killed after {} ms; the snippet was {}",
                    request.timeout_ms,
                    script.path().display()
                )),
            );
        }
    }
    Ok(content)
}

/// Join one capture task, giving up after the drain window.
///
/// A program that exited while a grandchild still holds the pipe open would
/// otherwise keep this call waiting on a stream nobody will close.
async fn collect(
    task: tokio::task::JoinHandle<(Vec<u8>, usize)>,
) -> (Vec<u8>, usize) {
    match tokio::time::timeout(super::PIPE_DRAIN_TIMEOUT, task).await {
        Ok(Ok(value)) => value,
        _ => (Vec::new(), 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Contained runs share the machine's toolchain directories, and granting them is an
    /// `icacls` walk over a tree of thousands of files. Two of these tests doing that at
    /// the same time raced and one interpreter came up with a missing DLL
    /// (`STATUS_DLL_NOT_FOUND`). The lock is a test fixture for a real property: a product
    /// grants a toolchain once per profile, not once per call.
    static CONTAINED_RUNS: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// The contained path, end to end: a snippet runs, its output arrives in the same
    /// shape as the unsandboxed path, and it cannot read what lies outside its grants.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_snippet_runs_inside_the_sandbox_and_cannot_read_outside_it() {
        let _serialised = CONTAINED_RUNS.lock().unwrap_or_else(|error| error.into_inner());
        let scratch = test_scratch("contained");
        let dir = script_dir(&scratch);
        std::fs::create_dir_all(&dir).expect("script dir");
        let program = resolve_program(Language::Python, None).expect("a python to run");

        let request = CodeRequest {
            code: "print('contained-ok')".to_string(),
            language: Language::Python,
            timeout_ms: 30_000,
        };
        let script = ScriptFile::create(&dir, request.language, &request.code).expect("script");
        let result = execute_contained(
            &request,
            &dir,
            &program,
            &script,
            &scratch,
            "PiWorkspaceSnippetTest-rd",
        )
        .await
        .expect("a contained run");
        assert_eq!(result["sandbox"], "container");
        assert!(
            result["stdout"]
                .as_str()
                .unwrap_or_default()
                .contains("contained-ok"),
            "the snippet did not run: {result}"
        );
        assert_eq!(result["exitCode"], 0, "{result}");
    }

    /// The escape this whole mechanism exists for: the same interpreter, reaching for the
    /// user's private key. It must fail *inside* the run rather than from it.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_contained_snippet_cannot_read_the_private_key() {
        let _serialised = CONTAINED_RUNS.lock().unwrap_or_else(|error| error.into_inner());
        let home = std::env::var("USERPROFILE").unwrap_or_default();
        if home.is_empty() {
            return;
        }
        let key = format!(r"{home}\.ssh\id_rsa");
        let scratch = test_scratch("contained-denied");
        let dir = script_dir(&scratch);
        std::fs::create_dir_all(&dir).expect("script dir");
        let program = resolve_program(Language::Python, None).expect("a python to run");
        let code = format!(
            "try:
    open(r'{key}').read()
    print('READ-OK')
except Exception:
    print('DENIED')
"
        );
        let request = CodeRequest {
            code,
            language: Language::Python,
            timeout_ms: 30_000,
        };
        let script = ScriptFile::create(&dir, request.language, &request.code).expect("script");
        let result = execute_contained(
            &request,
            &dir,
            &program,
            &script,
            &scratch,
            "PiWorkspaceSnippetTest-deny",
        )
        .await
        .expect("a contained run");
        let stdout = result["stdout"].as_str().unwrap_or_default();
        assert!(stdout.contains("DENIED"), "the key was readable: {result}");
        assert!(!stdout.contains("READ-OK"), "the key was readable: {result}");
    }


    fn test_scratch(label: &str) -> PathBuf {
        // Not the platform temp directory: a test may use it, but keeping these
        // scripts inside the build directory means a failed run leaves its
        // evidence next to everything else cargo wrote.
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("execute-code-tests")
            .join(format!("{label}-{}", std::process::id()));
        std::fs::create_dir_all(&root).expect("test scratch");
        root
    }

    #[test]
    fn the_tool_answers_to_both_spellings() {
        assert!(recognizes("ExecuteCode"));
        assert!(recognizes("execute_code"));
        assert!(!recognizes("Bash"));
    }

    #[test]
    fn code_is_required_and_must_not_be_blank() {
        for args in [json!({}), json!({ "code": "" }), json!({ "code": "   \n " })] {
            let error = parse_request(&args).expect_err("a snippet is required");
            assert_eq!(error.code, "INVALID_ARGUMENT");
        }
    }

    #[test]
    fn an_absent_language_is_python() {
        let request = parse_request(&json!({ "code": "print(1)" })).expect("a request");
        assert_eq!(request.language, Language::Python);
        assert_eq!(request.timeout_ms, DEFAULT_TIMEOUT_MS);
    }

    #[test]
    fn language_spellings_are_normalised() {
        assert_eq!(normalize_language("Python"), Some(Language::Python));
        assert_eq!(normalize_language(" py "), Some(Language::Python));
        assert_eq!(normalize_language("python3"), Some(Language::Python));
        assert_eq!(normalize_language("NODE"), Some(Language::Node));
        assert_eq!(normalize_language("javascript"), Some(Language::Node));
        assert_eq!(normalize_language("js"), Some(Language::Node));
        assert_eq!(normalize_language("ruby"), None);
        assert_eq!(normalize_language(""), None);
    }

    #[test]
    fn an_unknown_language_is_refused_by_name() {
        let error = parse_request(&json!({ "code": "1", "language": "ruby" }))
            .expect_err("ruby is not offered");
        assert_eq!(error.code, "INVALID_ARGUMENT");
        assert!(error.message.contains("ruby"));
        // A blank value means "not given", not "unknown".
        assert_eq!(
            parse_request(&json!({ "code": "1", "language": "  " }))
                .expect("blank is python")
                .language,
            Language::Python
        );
    }

    #[test]
    fn the_timeout_gets_a_default_and_a_hard_ceiling() {
        assert_eq!(clamp_timeout(None), DEFAULT_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(0)), DEFAULT_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(1_500)), 1_500);
        assert_eq!(clamp_timeout(Some(MAX_TIMEOUT_MS)), MAX_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(MAX_TIMEOUT_MS + 1)), MAX_TIMEOUT_MS);
        assert_eq!(clamp_timeout(Some(9_999_999)), MAX_TIMEOUT_MS);
    }

    #[test]
    fn the_timeout_is_read_from_either_spelling() {
        assert_eq!(
            parse_request(&json!({ "code": "1", "timeoutMs": 2500 }))
                .expect("camelCase")
                .timeout_ms,
            2_500
        );
        assert_eq!(
            parse_request(&json!({ "code": "1", "timeoutMs": "2500" }))
                .expect("numeric string")
                .timeout_ms,
            2_500
        );
        assert_eq!(
            parse_request(&json!({ "code": "1", "timeout_ms": 10 }))
                .expect("snake_case")
                .timeout_ms,
            10
        );
    }

    #[test]
    fn short_output_is_returned_untouched() {
        let (text, cut) = truncate_output("hello\n", MAX_OUTPUT_BYTES);
        assert_eq!(text, "hello\n");
        assert!(!cut);
    }

    #[test]
    fn long_output_is_cut_at_the_ceiling() {
        let long = "a".repeat(MAX_OUTPUT_BYTES + 100);
        let (text, cut) = truncate_output(&long, MAX_OUTPUT_BYTES);
        assert!(cut);
        assert!(text.starts_with(&"a".repeat(MAX_OUTPUT_BYTES)));
        assert!(text.contains("truncated at"));
    }

    /// The cut lands on a character boundary, so the tail is readable instead of
    /// a replacement glyph.
    #[test]
    fn a_multibyte_character_is_never_sliced() {
        // Each character is three bytes: a limit of 4 bytes falls inside the
        // second character.
        let text = "汉字汉字";
        let (cut, truncated) = truncate_output(text, 4);
        assert!(truncated);
        assert_eq!(cut.lines().next().unwrap_or_default(), "汉");
        assert!(!cut.contains('\u{FFFD}'));

        // A limit exactly on a boundary keeps every whole character before it.
        let (exact, truncated) = truncate_output(text, 6);
        assert!(truncated);
        assert_eq!(exact.lines().next().unwrap_or_default(), "汉字");
    }

    #[test]
    fn a_stream_is_flagged_only_when_the_program_wrote_more() {
        let raw = "ok".as_bytes();
        assert_eq!(decode_stream(raw, MAX_OUTPUT_BYTES, 2), ("ok".to_string(), false));
        // The capture may hold less than the program wrote; the total is what
        // decides the flag.
        let (text, cut) = decode_stream(raw, 1, 2);
        assert!(cut);
        assert!(text.starts_with('o'));
    }

    #[test]
    fn scripts_live_under_the_session_scratch() {
        let dir = script_dir(Path::new("/scratch"));
        assert_eq!(dir, Path::new("/scratch/execute-code"));
        assert_eq!(script_file_name(Language::Python, 7, 3), "snippet-7-3.py");
        assert_eq!(script_file_name(Language::Node, 7, 3), "snippet-7-3.mjs");
    }

    /// The interpreter really runs: hello on stdout, exit code zero.
    #[tokio::test]
    async fn runs_a_python_snippet_and_returns_its_output() {
        if resolve_program(Language::Python, None).is_err() {
            // No interpreter on this machine; nothing to prove here.
            return;
        }
        let scratch = test_scratch("python-hello");
        let result = execute(
            &json!({ "code": "print('hello')" }),
            Some(&scratch),
            None,
        )
        .await
        .expect("the snippet runs");
        assert!(
            result["stdout"].as_str().unwrap_or_default().contains("hello"),
            "{result}"
        );
        assert_eq!(result["exitCode"].as_i64(), Some(0));
        assert_eq!(result["timedOut"].as_bool(), Some(false));
        // The script file is gone once the call returns.
        let leftovers: Vec<_> = std::fs::read_dir(script_dir(&scratch))
            .map(|entries| entries.filter_map(Result::ok).collect())
            .unwrap_or_default();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    }

    /// A non-zero exit and stderr come back as data, not as a tool failure: the
    /// caller decides what a failed program means.
    #[tokio::test]
    async fn a_failing_snippet_reports_its_exit_code() {
        if resolve_program(Language::Python, None).is_err() {
            return;
        }
        let scratch = test_scratch("python-failure");
        let result = execute(
            &json!({ "code": "raise SystemExit(3)" }),
            Some(&scratch),
            None,
        )
        .await
        .expect("the snippet runs");
        assert_eq!(result["exitCode"].as_i64(), Some(3));
    }

    /// A timed-out snippet is killed, not abandoned: the call returns promptly
    /// and the flag says so.
    #[tokio::test]
    async fn a_timeout_is_reported_and_the_process_is_killed() {
        if resolve_program(Language::Python, None).is_err() {
            return;
        }
        let scratch = test_scratch("python-timeout");
        let started = std::time::Instant::now();
        let result = execute(
            &json!({ "code": "import time\ntime.sleep(30)", "timeoutMs": 700 }),
            Some(&scratch),
            None,
        )
        .await
        .expect("the snippet is killed");
        assert_eq!(result["timedOut"].as_bool(), Some(true));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the timeout did not kill the process: {:?}",
            started.elapsed()
        );
    }
}
