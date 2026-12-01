# Field notes: running tests and pushes from a shared Windows checkout

Status: field notes, 2026-12-01. Recorded after landing session-file-occupancy
(phases 1–3) while another session edited the same checkout. No code changes in
this doc.

## 1. The data directory is not the repo

- `D:\PiWorkspace` is a data/runtime directory. It has no `Cargo.toml`; `cargo`
  there fails with `error: could not find 'Cargo.toml' in 'D:\PiWorkspace' or any
  parent directory`.
- The source checkout is `D:\Code\PI-Desktop-main`.
- Before any `cargo`/`git` command, establish the root by evidence, not
  assumption: the decisive probe is `git -C <candidate> rev-parse --show-toplevel`
  plus a file that exists only in the live working tree (an untracked doc you
  just created) and `crates/host-core`.
- Do not confuse the sibling product checkout
  `D:\Code\VVSP-Next\clients\desktop\src-tauri`.

## 2. The proxy at 127.0.0.1:18080

- `HTTPS_PROXY`/`HTTP_PROXY` point at `http://127.0.0.1:18080`;
  `git config http(s).proxy` is empty, so the proxy comes from the environment,
  not git.
- When that local proxy is not listening, every push fails: `fatal: ... Failed
  to connect to 127.0.0.1 port 18080 after 2053 ms: Couldn't connect to server`.
- Verify with:
  - `git config --get http.proxy`
  - `echo $env:HTTPS_PROXY`
  - `Test-NetConnection -ComputerName 127.0.0.1 -Port 18080 -InformationLevel Quiet`
    (a `False` means it is down)
- Fix without touching system or git config — clear the proxy for the command's
  process only:

  ```powershell
  $env:HTTPS_PROXY=""; $env:HTTP_PROXY=""; $env:ALL_PROXY=""
  git -c http.proxy= -c https.proxy= push origin main
  ```

- Then confirm `git ls-remote --heads origin main` equals `git rev-parse HEAD`.
  Tell the user the proxy is down; do not change their global settings.

## 3. The command channel can die

- A trivial `echo probe` returning `host error (HOST_RPC_TIMEOUT)`, or a
  delegated subagent sitting at `turns: 0, toolCalls: 0` for many minutes, means
  the execution channel is wedged — the command did not run.
- Do not read the silence as "still compiling". Stop the stuck delegation,
  re-run a minimal probe, and only trust output produced after the probe
  succeeds.

## 4. `tempfile` is blocked by endpoint protection

- `cargo test` suites that call `tempfile::tempdir()` die with
  `Os { code: 5, kind: PermissionDenied, message: "Access is denied" }`.
- The block is per-process, not per-path: setting `TEMP`/`TMP`/`TMPDIR` to a
  writable directory (e.g. `D:\PiWorkspace\data\tmp\...`) does NOT help — the
  protection kills the test process the instant it creates a temp dir.
- Proven by pre-existing suites (e.g. `session_ledger`, 9 tests) failing
  identically.
- Verified workaround: make the test open an in-memory SQLite DB instead of a
  temp-file DB. This crate already has that fixture path; reuse it. Do not edit
  production code to dodge the block.
- State the coverage gap honestly: an in-memory DB cannot exercise a
  file-backed-only branch (e.g. a migration's pre-migrate backup). Name the
  untested branch rather than claiming full coverage.
- For suites that genuinely need a temp path, the redirect
  (`$env:TEMP="D:\Code\PI-Desktop-main\.tmptest"`) helps the test-runner process
  but not the test binary that is killed; report that honestly.

## 5. A commit can omit one of your files

- The phase-2 commit landed 4 of 5 intended files; the missing
  `crates/host-core/src/rpc/mod.rs` carried the only call that made the feature
  work, so the feature was dark while the commit message claimed it worked.
- After committing, verify content, not message:
  - `git show --stat <sha>`
  - `git show HEAD:<path> | Measure-Object -Line` per expected file
- Cheapest guard: write the intended file list before staging, then diff it
  against `git diff --cached --name-only`; any difference means stop.

## 6. Save a patch before a risky commit

- When a hunk is at risk of being consumed by another session:
  `git diff -- <paths> > tmp/phase2_diff.txt`.
- That backup later made it trivial to re-insert the dropped `claim()` block
  against freshly re-read anchors.
- Re-insert by anchor, never replay the whole patch:
  `git apply tmp/phase2_diff.txt` would double-apply the files already in HEAD.
- Keep the backup until the push is confirmed on the remote.

## 7. Foreign files stay foreign

- The checkout carried ~45 modified files belonging to another session
  (`Cargo.toml`, changelogs, `agent-core`, scratch dirs). Never stage, revert,
  reformat, or reset them.
- Stage by explicit path only; never `git add .` / `-A` / `-u`.
- When a shared file carries both your hunks and someone else's, inspect the
  diff for foreign content before staging it whole; if it is interleaved, stop
  and hand back to the user.

## 8. Do not trust a subagent's account of git state

- One delegate reported a foreign `git commit -a` had swept five of our files
  into an unrelated commit. Independent verification showed that commit
  contained exactly one file and a cited ref did not exist.
- Any claim about what landed, was lost, or was reverted is re-checked with
  `git show` / `git log --name-only` before it is reported to the user or acted
  on.
