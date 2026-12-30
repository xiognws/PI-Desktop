//! Python host probe: interpreter, pytest, and the `.deps` tree ABI tag.
//!
//! `Doctor` answers "can this host run a script at all" once per process;
//! an unrunnable host is `unavailable` with a reason, never a verdict.

use super::*;

/// Whether the host can actually run a script: the interpreter exists, it can
/// import pytest, and the shipped `.deps` tree was built for that interpreter's
/// ABI.
///
/// Without this probe a missing interpreter surfaced as `pytest 退出码 -1` folded
/// into a *failure* — which reads like "the DUT failed" and is the one reading a
/// test report must never manufacture. An unrunnable host is its own outcome.
///
/// The same holds for a `.deps` tree built on another CPython minor version, only
/// louder: every compiled artefact in it (`*.pyd` / `*.cpython-XXX.so`) is
/// unloadable, the third-party plugins loaded from it raise on import, and pytest
/// exits non-zero before collecting a single test — so a whole batch of cases is
/// reported as *failing*. Nothing about that is a verdict either.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Doctor {
    pub runnable: bool,
    pub interpreter: String,
    pub version: String,
    /// ABI tag of the interpreter (`cp311`); empty when the version is unreadable.
    pub python_tag: String,
    /// The `.deps` tree that was inspected; empty when this build ships none.
    pub deps_dir: String,
    /// ABI tag that tree was built for (`cp312`); empty when it carries no mark.
    pub deps_tag: String,
    /// `false` only on the fallback path, where plugin autoloading had to be
    /// turned off for pytest to start at all.
    pub plugin_autoload: bool,
    pub detail: String,
}

impl Doctor {
    fn unrunnable(interpreter: &Path, version: &str, deps: &DepsTree, detail: String) -> Self {
        Self {
            runnable: false,
            interpreter: interpreter.to_string_lossy().to_string(),
            version: version.trim().to_string(),
            python_tag: interpreter_tag(version).unwrap_or_default(),
            deps_dir: deps.shown(),
            deps_tag: deps.tag.clone().unwrap_or_default(),
            plugin_autoload: true,
            detail,
        }
    }
}

fn doctor_cache() -> &'static Mutex<std::collections::BTreeMap<String, Doctor>> {
    static CACHE: std::sync::OnceLock<Mutex<std::collections::BTreeMap<String, Doctor>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()))
}

/// Ask the interpreter once per process: its version, the `.deps` ABI tag, then
/// `-m pytest --version`. Cached because a batch of twenty scripts must not pay
/// for it twenty times, and because the answer cannot change inside one run.
pub fn doctor(python: &Path) -> Doctor {
    let deps = DepsTree::probe(&config::pytest_deps_dir(&service_root()));
    let key = format!("{}|{}", python.to_string_lossy(), deps.key());
    if let Some(found) = doctor_cache().lock().expect("doctor lock").get(&key) {
        return found.clone();
    }
    let probed = probe_doctor(python, &deps);
    doctor_cache()
        .lock()
        .expect("doctor lock")
        .insert(key, probed.clone());
    probed
}

fn probe_doctor(python: &Path, deps: &DepsTree) -> Doctor {
    let (code, version) = run_probe(
        python,
        &["-c", "import sys;print(sys.version.split()[0])"],
        None,
    );
    let version = version.trim().to_string();
    if code != 0 {
        return Doctor::unrunnable(
            python,
            "",
            deps,
            format!(
                "无法执行：找不到可用的 Python 解释器（{}）{}",
                python.display(),
                first_line(&version)
            ),
        );
    }
    // The version gate runs before pytest does. A tree built for another
    // interpreter cannot be made to work by trying harder, and the only thing a
    // trial run produces is a failure the report would blame on the DUT.
    if let Some(reason) = deps_conflict(&version, deps) {
        return Doctor::unrunnable(python, &version, deps, reason);
    }

    // Plugins first, on purpose: `pytest-html` and friends are what turn a run into
    // a report with artefacts, and disabling autoload as a default would trade a
    // visible failure for a silent loss of capability.
    let (pytest_code, pytest_out) = run_probe(python, &["-m", "pytest", "--version"], None);
    if pytest_code == 0 {
        return Doctor {
            runnable: true,
            interpreter: python.to_string_lossy().to_string(),
            python_tag: interpreter_tag(&version).unwrap_or_default(),
            deps_dir: deps.shown(),
            deps_tag: deps.tag.clone().unwrap_or_default(),
            plugin_autoload: true,
            version: version.clone(),
            detail: format!("{} / {}", version, first_line(&pytest_out)),
        };
    }

    // Fallback only: one plugin may be the thing that cannot import, and a run
    // without third-party plugins is still better than no run — as long as the
    // response says the plugins were left out.
    let (bare_code, bare_out) = run_probe(
        python,
        &["-m", "pytest", "--version"],
        Some(("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")),
    );
    if bare_code == 0 {
        return Doctor {
            runnable: true,
            interpreter: python.to_string_lossy().to_string(),
            python_tag: interpreter_tag(&version).unwrap_or_default(),
            deps_dir: deps.shown(),
            deps_tag: deps.tag.clone().unwrap_or_default(),
            plugin_autoload: false,
            version: version.clone(),
            detail: format!(
                "{} / {}（第三方插件加载失败，已禁用自动加载：{}）",
                version,
                first_line(&bare_out),
                first_line(&pytest_out)
            ),
        };
    }
    Doctor::unrunnable(
        python,
        &version,
        deps,
        format!(
            "无法执行：Python {} 里没有可用的 pytest（{}）",
            version,
            first_line(&pytest_out)
        ),
    )
}

/// The anchor every bundled asset hangs off: the directory this binary runs from,
/// which the host sets to `<resources>/autotest`.
pub(super) fn service_root() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// A `.deps` tree and the ABI tag it was built for.
pub struct DepsTree {
    pub dir: PathBuf,
    pub tag: Option<String>,
    exists: bool,
}

impl DepsTree {
    fn probe(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
            tag: deps_tag(dir),
            exists: dir.is_dir(),
        }
    }

    /// Empty when the directory is not there: a development checkout ships no
    /// `.deps`, and reporting a path that does not exist as a fact is noise.
    fn shown(&self) -> String {
        if self.exists {
            self.dir.to_string_lossy().to_string()
        } else {
            String::new()
        }
    }

    fn key(&self) -> String {
        format!("{}|{}", self.shown(), self.tag.clone().unwrap_or_default())
    }

    /// A tree built by hand: the gate is a decision about two strings, and a test
    /// should not have to install a wheel to talk about it.
    #[cfg(test)]
    pub fn for_test(dir: &Path) -> Self {
        Self::probe(dir)
    }
}

/// The ABI tag a `.deps` tree was built for (`cp312`).
///
/// pip records the interpreter it built against in the file names of every
/// compiled artefact it installs: `_cffi_backend.cp312-win_amd64.pyd`,
/// `foo.cpython-312-x86_64-linux-gnu.so`, `__pycache__/bar.cpython-312.pyc`. A
/// pure-Python tree carries no such mark, so `None` means "unknown" — never gate on
/// a guess.
pub fn deps_tag(dir: &Path) -> Option<String> {
    if let Some(marked) = marker_tag(dir) {
        return Some(marked);
    }
    if !dir.is_dir() {
        return None;
    }
    const MAX_ENTRIES: usize = 20_000;
    const MAX_DEPTH: usize = 4;
    let mut votes: std::collections::BTreeMap<String, usize> = std::collections::BTreeMap::new();
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    let mut seen = 0usize;
    'walk: while let Some((current, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&current) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_ENTRIES {
                break 'walk;
            }
            let name = entry.file_name().to_string_lossy().to_lowercase();
            if let Some(tag) = tag_in_name(&name) {
                *votes.entry(tag).or_insert(0) += 1;
            }
            let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
            if is_dir && depth < MAX_DEPTH {
                stack.push((entry.path(), depth + 1));
            }
        }
    }
    votes
        .into_iter()
        .max_by_key(|(_, count)| *count)
        .map(|(tag, _)| tag)
}

/// `<deps>/.python-tag`, written by packaging: the one marker that does not depend
/// on a wheel happening to ship a compiled extension.
fn marker_tag(dir: &Path) -> Option<String> {
    let text = std::fs::read_to_string(dir.join(".python-tag")).ok()?;
    let text = text.trim().to_lowercase();
    if text.is_empty() {
        return None;
    }
    if text.starts_with("cp") {
        return tag_in_name(&text);
    }
    // `312` and `3.12` are both what a human writes; normalise to the ABI tag.
    let digits: String = text.chars().filter(|c| c.is_ascii_digit()).collect();
    match digits.len() {
        2 | 3 => Some(format!("cp{digits}")),
        _ => None,
    }
}

/// `cpython-312`, `cp312-win_amd64` → `cp312`.
fn tag_in_name(name: &str) -> Option<String> {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    let pattern =
        RE.get_or_init(|| Regex::new(r"(?:cpython-|cp)(\d{2,3})").expect("static pattern"));
    let digits = pattern.captures(name)?.get(1)?.as_str().to_string();
    Some(format!("cp{digits}"))
}

/// `cp312` → `3.12`, `cp39` → `3.9`.
pub fn tag_version(tag: &str) -> String {
    let digits = tag.strip_prefix("cp").unwrap_or(tag);
    match digits.len() {
        0 => String::new(),
        1 => digits.to_string(),
        _ => format!("{}.{}", &digits[..1], &digits[1..]),
    }
}

/// `3.11.9` → `cp311`. `None` when the string has no `major.minor`.
pub fn interpreter_tag(version: &str) -> Option<String> {
    let mut parts = version.trim().split('.');
    let major: String = parts
        .next()?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    let minor: String = parts
        .next()?
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    if major.is_empty() || minor.is_empty() {
        return None;
    }
    Some(format!("cp{major}{minor}"))
}

/// Why this host must not run the shipped pytest tree, when the reason is an ABI
/// mismatch. `None` means "no evidence of a mismatch — go ahead".
///
/// The message carries both sides of the comparison, because "pytest 崩溃了" gives a
/// user nothing to act on while "built for cp312, interpreter is 3.11.9" names the
/// fix.
pub fn deps_conflict(version: &str, deps: &DepsTree) -> Option<String> {
    let deps_tag = deps.tag.as_deref()?;
    let want = interpreter_tag(version)?;
    if want == deps_tag {
        return None;
    }
    Some(format!(
        "无法执行：{} 是按 Python {}（{}）构建的，当前解释器是 {}（{}）；版本不匹配，未运行——\
         直接跑只会让 pytest 插件 import 失败，把整批用例误判为失败",
        deps.dir.display(),
        tag_version(deps_tag),
        deps_tag,
        version.trim(),
        want
    ))
}

fn first_line(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or("").trim().to_string();
    let chars: Vec<char> = line.chars().collect();
    if chars.len() > 160 {
        chars[..160].iter().collect()
    } else {
        line
    }
}

/// Run one probe with the same short poll the script runner uses, so a hung
/// interpreter cannot hang the request. `env` is the one optional override a probe
/// needs (`PYTEST_DISABLE_PLUGIN_AUTOLOAD` on the fallback path).
fn run_probe(python: &Path, args: &[&str], env: Option<(&str, &str)>) -> (i32, String) {
    let mut command = Command::new(python);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some((key, value)) = env {
        command.env(key, value);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return (-1, error.to_string()),
    };
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(_) => break,
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            return (-1, "解释器探测超时（15 秒）".to_string());
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    let mut text = String::new();
    if let Some(mut out) = child.stdout.take() {
        let mut buffer = Vec::new();
        let _ = out.read_to_end(&mut buffer);
        text.push_str(&String::from_utf8_lossy(&buffer));
    }
    if let Some(mut err) = child.stderr.take() {
        let mut buffer = Vec::new();
        let _ = err.read_to_end(&mut buffer);
        let tail = String::from_utf8_lossy(&buffer).to_string();
        if !tail.trim().is_empty() {
            if !text.trim().is_empty() {
                text.push(' ');
            }
            text.push_str(&tail);
        }
    }
    let code = child
        .wait()
        .ok()
        .and_then(|status| status.code())
        .unwrap_or(-1);
    let normalised = text.replace("\r\n", "\n");
    (code, normalised)
}

/// One lock for every test that mutates an `AUTOTEST_*` variable. The environment
/// is process-global, so two test modules holding their own mutex would still
/// interleave and hand each other the wrong interpreter.
#[cfg(test)]
pub fn test_env_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|error| error.into_inner())
}
