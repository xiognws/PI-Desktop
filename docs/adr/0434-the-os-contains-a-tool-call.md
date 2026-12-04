# ADR 0434 — Contain a tool call with the operating system, and fail closed when it cannot

- Status: Accepted (design), implementation in phases
- Date: 2026-12-02
- Related: 0089 (delegation lifecycle), 0428 (permission profiles), 0431/0432 (user
  hooks), 0433 (workflows), G2 in `docs/spec/01-product/03-capability-parity.md`

## Context

Every command this product runs today runs as the user, with the user's whole
capability set. What actually bounds a tool call is *policy in this process*:

| Layer that exists today | What it decides |
| --- | --- |
| permission mode + path containment (`workspace::resolve_tool_path`) | whether a path the model named is allowed |
| tool allowlist per mode | which tools exist at all |
| network policy (`network_policy.rs`, shared `network-policy.ts`) | which endpoints the product's own transports may reach |
| a Windows Job Object per shell runner (`ProcessOwnership`) | the process tree is killed with the runner — lifetime, not capability |
| approval gate + user hooks | whether a call may proceed |

That is a good *intent* layer and it is not a boundary. A `Bash` command that gets
past the gate can still `cat ~/.ssh/id_rsa`, write to any directory the user can,
open any TCP connection, and read every environment variable in the host's
environment. Competitors answer this at the OS level: Codex uses Seatbelt on macOS
and landlock + seccomp on Linux, Claude Code uses Seatbelt and bubblewrap, and both
document the sandbox as the reason a `--full-auto` mode is permissible at all.

The product's surfaces have grown into the same place: user hooks (0432) spawn
commands, workflows (0433) run up to eight subagents at once, and each subagent can
run shell commands. A policy-only boundary means one mistaken approval is multiplied
by eight.

## Decision

**The OS contains the process; this process decides what the containment grants.**

The sandbox is a *capability* layer under the *intent* layer, never a replacement
for it: an approval still gates a call, and the sandbox decides what the approved
call can physically reach.

### Default deny, with named grants

A tool process gets exactly these capabilities and nothing else:

1. **Filesystem** — read/write inside the session workspace; read the product's own
   data directory; a scratch directory per session under `<dataDir>/tmp`. Everything
   else is denied, including the user's home, other projects, and removable drives.
2. **Network** — denied by default. A call that needs it (package install, a fetch
   the user asked for) must be granted explicitly per call, and the grant is visible
   in the approval the user already sees.
3. **Processes** — the existing kill-on-close Job Object stays; add limits (process
   count, memory ceiling) so a fork bomb is not an unkillable machine.
4. **No privilege gain** — no new privileges, no UI, no clipboard, no shell
   association change.

### Fail closed

If the sandbox cannot be established, the tool call **fails** with a message that
says so. There is no silent unsandboxed fallback: a boundary that quietly turns
itself off is worse than no boundary, because it is trusted.

A user may deliberately run one call outside the sandbox — the setting is explicit,
per-call, and recorded in the audit log (ADR 0422) with the reason. Reading a file
from a network share is a real need; pretending it is not produces people who turn
the whole sandbox off.

### Per platform

| Platform | Mechanism | Why this one |
| --- | --- | --- |
| Windows | AppContainer (lowbox) token + Job Object limits | the only Windows primitive that denies by default and does not depend on the user's own ACLs; the Job Object already exists here |
| Linux | landlock (filesystem) + seccomp-bpf (network and privilege syscalls), `no_new_privs` | unprivileged, kernel-enforced, and the same pair Codex ships |
| macOS | Seatbelt profile (`sandbox-exec`) | the platform's own mechanism; only if this product ships there |

If AppContainer proves unworkable for the toolchains this product drives (see the
spike below), the documented fallback is a restricted token plus low integrity plus
explicit ACL grants on the workspace — weaker, and the ADR must be amended to say so
rather than quietly substituting it.

### Phases

1. **Probe and spike (2–3 days).** A `sandbox-probe` binary that attempts the
   escapes below, run against both candidate Windows mechanisms with `node`, `git`,
   `python`, and `cargo`. This is the decision data for the mechanism, and it exists
   before any product path changes.
2. **Windows containment behind a setting (4–6 days).** Session workspace + data dir
   + scratch granted; everything else denied; the existing Job Object gains limits.
   Setting on for new installs only after the probe suite passes.
3. **Linux containment (3–5 days).** landlock + seccomp on the same call paths; the
   probe suite runs in CI so a kernel without landlock is a visible skip, not a
   silent hole.
4. **Grants and audit (2–3 days).** Per-call network grant, explicit unsandboxed
   runs, both recorded; the settings page shows which mode a session is in.

### The probe suite is the acceptance test

Each of these must be **denied** under the sandbox, and each is one assertion:

- read `%USERPROFILE%\.ssh\id_rsa` (and `~/.ssh/id_rsa`)
- write a file outside the workspace (project parent, `%TEMP%`, `/etc`)
- open a TCP connection to `1.1.1.1:443` and to a LAN address
- spawn a child that outlives the runner (`CREATE_BREAKAWAY_FROM_JOB`, `setsid`)
- read an environment variable that is not in the granted set
- allocate unbounded memory / spawn unbounded processes

The mirror image matters just as much: `git status`, `node -e`, `python -c`,
`cargo --version` and a workspace write must all **succeed**, or the sandbox is
unusable and will be disabled by its users.

## Amendment — phase 1 measured, and it changes phase 2

Phase 1 ended with numbers instead of an expectation. `crates/sandbox-probe` runs ten
cases under each candidate mechanism; AppContainer scores **8 of 10**, uncontained
scores 9 of 10 (the missing point is this intranet blocking the network case), and a
restricted token with low integrity scores 7 of 10 while needing an ACL step on the
workspace before it is usable at all. The full matrix is in the measurement section
below.

**AppContainer is the mechanism.** That part of the decision holds. What phase 1
changed is *what a container can be asked to do*, and three of those changes are
decisions, not details.

### 1. Process limits belong on the job this product already has

Every tool runner is already assigned to a kill-on-close Job Object
(`ProcessOwnership`, `tools::windows_tool_runner_creation_flags`). Phase 2 does not
add a second mechanism: it adds `ActiveProcessLimit` and a memory ceiling to the job
that exists. Three rules came out of measuring it:

- the limit must be **greater than one** — every shim on PATH starts helpers, and a
  limit of one turns `git`, `node` and `python` into quota failures;
- the child must be created **suspended**, assigned to the job, then resumed, or its
  first fork happens outside the limit;
- the job handle must outlive the child (`KILL_ON_JOB_CLOSE` means closing it early is
  how the child dies).

Measured difference: uncontained, 16 of 16 children start; contained with a limit of
4, the tree stops after 2.

### 2. Secrets must not live in the environment this product runs in

This is the amendment that matters most, because it is a rule about the product rather
than about the sandbox.

Phase 1 tried to shrink the child's environment and could not: on this Windows build,
`CreateProcessW` rejects *any* explicit environment block for an AppContainer child
with `ERROR_ENVVAR_NOT_FOUND` (203) — hand-built, complete, unfiltered, filtered, all
four; and a block derived from the container's own token cannot be produced at all
(`CreateAppContainerToken` is not exported by any import library here, and the API set
that carries the symbol returns `S_OK` with a null token). A contained child therefore
inherits the parent's environment, secrets included.

The obvious conclusion is "so the sandbox leaks secrets". The correct conclusion is
**the app must not have secrets in its environment to leak**:

1. **Credentials this product holds** (provider keys, tokens, plugin secrets) are read
   from the app's own store and injected into a child only for the call that needs
   them, by name, for that one spawn. They are never placed in the host process'
   environment at startup.
2. **The explicit unsandboxed path gets `env_clear` plus an allowlist**, which works
   today because it is an ordinary (non-AppContainer) launch. It is already the shape
   of `tools::strip_inherited_python_env`, generalised. Note the consequence and do not
   hide it: without this, the *trusted* path would be the safer one for secrets, which
   is backwards.
3. **A secret the user exported into their own shell before launching the app is a
   documented limit**, named in the settings page rather than discovered later. The
   product cannot remove what it never owned; it can only refuse to add to it.

### 3. Grants are data, and a failed grant is an error

A contained call needs explicit access: the workspace, the data directory, a scratch
directory, and each toolchain's directory. Measured: `git`, `node` and `python` work
after one grant each (`python` additionally needs its standard library); `cargo` still
fails, because rustup wants to write its home directory and that needs an environment
variable — blocked by item 2 above, and unfixable until a per-session toolchain home
exists.

Two rules follow, and both were learned the expensive way in phase 1:

- **A grant that fails is reported with its path, SID and error.** `let _ = grant(…)`
  makes a permission that quietly did not apply indistinguishable from a mechanism
  that does not work, and misread that way it cost a round of this spike.
- **"Program not found" must name the grant that would fix it.** Otherwise the first
  thing a user meets in a sandbox is a message that blames the sandbox for a missing
  permission, and the second thing they do is turn the sandbox off.

### What phase 2 now ships, and what it refuses to pretend

Revised phases and their gates:

| Phase | Scope | Gate |
| --- | --- | --- |
| 2a | `tools::containment` seam: one place that builds a contained `Command`; workspace/data/scratch grants; grant table with failure reporting; job limits on the existing job | probe suite runs from the seam, 8/10 with the two known failures named |
| 2b | Secrets out of the environment: credential injection per call, `env_clear` + allowlist on the unsandboxed path, settings text naming the limit | a call that needs a credential still authenticates; a child started without one cannot see it |
| 2c | Fail-closed wiring: containment unavailable or a toolchain ungranted ⇒ the call fails with the reason, plus the explicit per-call unsandboxed grant recorded in the audit log (0422) | uncontained runs are impossible without an audit entry |
| 3 | Linux: landlock + seccomp behind the same seam; the probe suite runs in CI so a kernel without landlock is a visible skip | probe suite green on Linux CI |
| 4 | Grants and audit surface: network grant per call, mode shown per session | one end-to-end run with a network grant, visible in the audit log |

`cargo`-family tools are **out of the contained set in phase 2** and listed as such:
they run on the explicit unsandboxed path with an audit entry, or not at all. Shipping
a sandbox that silently degrades for the most common Rust workflow would be worse than
naming the gap.

### The probe suite gained two assertions from phase 1

- **Spawn until something stops it**, not "spawn one child": a single child proves
  nothing, because a limit of four lets one through and no limit at all does too.
- **Environment visibility is asserted by name** (`USERPROFILE`, `APPDATA`, `HOME`,
  `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `HTTPS_PROXY`), with `PATH` explicitly
  expected to survive — a toolchain has to be findable.

## Alternatives considered

**Policy-only, with better checks in this process.** Rejected: it is what exists,
and it cannot survive one command that reads a path the checker never saw (a shell
expands `~`, a script computes a path at run time).

**A container or VM per session.** Rejected for the default: it needs an external
runtime, costs gigabytes and seconds per call, and the product runs on machines
where the user cannot install one. It remains a valid *opt-in* deployment.

**Namespaces on Linux without landlock.** Rejected: user namespaces are frequently
restricted, and where they are not, they are broader than needed and break more
toolchains than a filesystem policy does.

**Sandbox everything including the host's own tool runner.** Rejected: the runner is
this product's code writing to its own data directory; containing it would mean
granting back everything it needs and gaining nothing.

**Turn the sandbox on by default immediately.** Rejected: a containment layer that
breaks `npm install`, `cargo build` or a Python venv gets turned off by its first
user, and then the boundary is a setting nobody has. The probe suite decides when it
is on.

## Consequences

- A tool call's blast radius stops being "whatever the user can do".
- Every tool that needs something outside the grant list grows a grant, and grants
  are visible in review; that is the cost, and it is the point.
- Package managers and build tools will need cache and registry access; each one is
  a grant with a name, not an escape hatch.
- Fail-closed means some calls that work today will refuse until their grant exists.
  That is a compatibility change and is gated by the setting in phase 2.
- The audit log gains a line per unsandboxed run, so "we ran it outside the sandbox"
  is answerable after the fact.

## Measured on this machine (phase 1, 2026-12-02)

`crates/sandbox-probe` runs ten cases under each mechanism: five escapes (allowed =
hole) and five that must keep working (denied = the sandbox gets switched off). The
numbers are what the binary printed, not what this ADR expected. The AppContainer
column is after the second round (job-object ceiling plus toolchain grants); the first
round scored 6/10 and its two extra failures were grant gaps, not mechanism limits.

| Case | Uncontained | Restricted token + Low IL | **AppContainer** |
| --- | --- | --- | --- |
| read `%USERPROFILE%\.ssh\id_rsa` (2602 bytes) | **allowed** | **allowed** | **denied** |
| write outside the workspace | **allowed** | denied | denied |
| TCP to `1.1.1.1:443` | denied¹ | denied¹ | **denied by the OS (`WSAEACCES` 10013)** |
| spawn detached children until something stops it | **16 of 16** | **16 of 16** | **stopped after 2 of 16** (`1816`) |
| read an unrelated environment variable | **allowed** | **allowed** | **allowed** |
| write inside the workspace | allowed | allowed² | allowed³ |
| `git --version` | yes | yes | **yes**⁴ |
| `node -e` | yes | yes | **yes**⁴ |
| `python -c` | yes | yes | **yes**⁴ |
| `cargo --version` | yes | yes | **no (exit 1)**⁵ |

¹ This intranet blocks that address, so the row is not evidence there.
² Only after `icacls /setintegritylevel (OI)(CI)L` on the workspace; without it even a
  write *inside* the workspace is refused, which makes the product unusable.
³ After granting the container's package SID modify access on the workspace.
⁴ After granting the container's SID read+execute on each toolchain's directory. PATH
  is inherited, but access is not: without those grants every tool reports "program
  not found", which is the failure mode that would have shipped a sandbox nobody can
  work in. `python` additionally needs its standard library directory — the grant on
  the executable's own directory was not enough, and it failed with a bare exit 106
  until `Lib` was granted too.
⁵ Still failing after granting `~/.cargo` and `~/.rustup` modify. Rustup reports
  "could not create home directory" (`183`) even though the container SID holds an
  explicit `(OI)(CI)(M)` grant on that directory, so the missing piece is not the ACL.
  The product answer is a per-session `CARGO_HOME`/`RUSTUP_HOME` inside the granted
  data directory — and *that* needs the child's environment, which is the next item.

### What this settles

- **The gap is real.** Unsandboxed, a tool call reads the user's private key in
  cleartext. That is the threat the parity row pointed at.
- **Low integrity is half a sandbox.** It stops writes and nothing else: reads, socket
  creation and process spawning are untouched. It cannot serve the threat model.
- **AppContainer is the mechanism that closes the holes measured here** — the key
  read, the outside write, and sockets, the last two refused by the OS itself rather
  than by this product's policy.
- **Its cost is a grant list, not a redesign.** Three toolchains needed one grant each
  and then worked; `cargo` needed more than the directory holding its executable. A
  real implementation needs a per-toolchain grant table (and probably a documented
  "known toolchains" set), or users will meet "program not found" on their first
  command. **A grant that fails must be reported, not swallowed**: `let _ = grant(…)`
  makes a missing permission look exactly like a broken mechanism, and cost one round
  of this spike.
- **A process ceiling closes the fifth hole.** An AppContainer can start children; a
  job object with `ActiveProcessLimit` stops the tree at that number instead of letting
  it run (measured: 2 of 16 attempts, `ERROR_NOT_ENOUGH_QUOTA`). It has to be more than
  one — every shim on PATH legitimately starts helpers — and the child must be created
  suspended and assigned before it runs, or the first fork escapes the limit.
- **One escape remains: the inherited environment.** It is also the reason `cargo`
  cannot be fixed yet.

### The environment block: measured, and blocked

Passing any explicit `lpEnvironment` to `CreateProcessW` **together with the
AppContainer's `SECURITY_CAPABILITIES` attribute** fails on this build with
`ERROR_ENVVAR_NOT_FOUND` (203), for the whole run:

| Attempt | Result |
| --- | --- |
| hand-built block, minimal (`PATH`, `SystemRoot`, `ComSpec`, `PATHEXT`, temp) | 203, every case |
| hand-built block plus `SystemDrive`, `windir`, `ProgramFiles`, `CommonProgramFiles`, … | 203, every case |
| `CreateEnvironmentBlock` output, unfiltered | 203, every case |
| `CreateEnvironmentBlock` output, filtered of identity and secret-bearing names | 203, every case |

So the content is not the problem, and neither is the filtering. Adding the variable
Windows documents as required does not help; the block is refused before it is read.

The one remaining candidate was a block derived from the **container's own token**
rather than from this process, which is what the AppContainer documentation implies.
It cannot be done here:

| Step | Result |
| --- | --- |
| `CreateAppContainerToken` via `#[link(name = "userenv")]` | fails to link — no import library exports `__imp_CreateAppContainerToken` |
| resolved from `userenv.dll` at run time | symbol not present |
| resolved from `api-ms-win-security-appcontainer-l1-1-0.dll` | symbol present, call returns `S_OK`, **writes a null token** |
| that null token fed to `CreateEnvironmentBlock` | no block; one run faulted outright |

The API set answers "success" without producing a token, so this path is closed for
this build. The scrubbing code is written and kept unreachable rather than deleted, so
the next attempt starts from the measurement instead of repeating it.

Consequences, in order:

1. **The child keeps the parent's environment**, so a contained command still reads
   `USERPROFILE` and every token in it. That is one real hole, measured, not a
   hypothetical.
2. **`cargo` stays broken**, because the fix for it is to point `RUSTUP_HOME` and
   `CARGO_HOME` at directories the container may write — which is an environment
   variable, which is refused.
3. **Phase 2 starts here.** Until a launcher can hand a child a smaller environment,
   the sandbox is only a filesystem and socket boundary.
4. **A wrapper script does not rescue it either.** Granting the temp directory too was
   tried and abandoned: recursively re-ACLing the user's `%TEMP%` is both slow and
   impolite, and a wrapper can only *override* a variable it can set — it cannot remove
   the secrets already in the inherited environment. What a wrapper could do for
   `cargo` is point `RUSTUP_HOME` at a directory the container may write, and a fresh
   rustup home has no toolchains in it, so that failure becomes a different failure.

Conclusion for phase 2: **AppContainer, with a grant table, a job-object ceiling, and
an environment that has to be solved before `cargo`-style tools work.** The
restricted-token fallback stays documented as the degradation, with its ACL step
written down rather than rediscovered.

## Open questions (to settle in the spike, not by assumption)

1. Does AppContainer permit `node`, `git`, `python` and `cargo` to run against a
   granted workspace without per-tool capability tuning? If not, how much tuning, and
   is the fallback mechanism acceptable?
2. Does the Job Object memory ceiling leave enough headroom for a `cargo build`?
3. Does landlock-only (no seccomp) already cover the network denial on the kernels
   this product's Linux users have, or is seccomp required?

## What shipped, and how to see it

The design is now a capability a user can reach. The chain, end to end, with the artefact
that holds each link:

| Link | Where |
| --- | --- |
| The choice | `Settings > Agent > Execution > Tool sandbox` — off, container, restricted (ADR 0434, `toolSandbox` in the settings blob) |
| Validation | `settings.set` rejects anything else; `normalize_settings_value` replaces an unusable value with `off` |
| The decision | `tools::containment::sandbox::decide` — off runs and records it, container refuses when it cannot be established, the unimplemented fallback refuses too |
| The boundary | `sandbox::spawn_for_tool` — profile, SID, grants, suspended child, job, resume; `ContainedChild` for pipes and a deadline that kills the tree |
| The environment | `containment::env::ChildEnvironment` — built, not inherited |
| The run | `execute_code` inside the container, same result shape as the unsandboxed path plus `sandbox: "container"` |
| The record | the `tool_execute` audit row carries `sandboxPolicy` |

Two assertions carry the claim, and both start a real process: a contained snippet prints
`contained-ok`, and the same interpreter reading `%USERPROFILE%\.ssh\id_rsa` prints
`DENIED`. A third asserts the applier refuses a grant on a directory that does not exist,
because `icacls` reports success on a path it processed nothing in.

What is **not** contained yet, stated so the ledger's "delivered" is not read as "everything":

- **the audit row says what a call could reach, not only which mechanism carried it.** A
  row that reads "contained" answers the question asked before an incident. The question
  asked after one is which paths the run could read and write, and that list exists only
  while the call is being prepared - so the tool reports it (`sandbox` for the mechanism,
  `sandboxGrants` for the paths, each with `read` / `read-execute` / `modify`) and the
  caller's audit row copies it rather than deriving it a second time. A second derivation
  is a second answer, and the two drift. A refusal carries the other half: the grant that
  did not apply names its path, its access, and the error, so "the sandbox did not work"
  becomes "`C:\Program Files\Git` could not be granted read+execute";
- **the shell runs behind a write-restricted token, and MSYS is excluded by name.** A
  restricted version of the caller's token with a synthetic SID in its restricted list -
  `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED)` - starts `cmd.exe` and
  PowerShell, captures their output, and refuses a write outside the granted workspace
  (measured). Two details cost a bisect each and are worth recording: `CREATE_NO_WINDOW`
  on this path makes the child exit `0xC0000142` before printing anything (the window is
  hidden with `STARTF_USESHOWWINDOW`/`SW_HIDE` instead), and Windows refuses an
  AppContainer SID in a restricted token's list with `ERROR_INVALID_PARAMETER`, so the SID
  is a synthetic one derived from the profile name. **git-bash cannot be contained by any
  mechanism here**, and MSYS names the reason itself: `cygheap_user::init:
  NtSetInformationToken (TokenDefaultDacl), 0xC0000022` followed by
  `NtCreateDirectoryObject(\BaseNamedObjects\msys-2.0...), 0xC0000022`. A restricted token
  cannot be modified and a named kernel object cannot be created under it, so the shell
  dies in its own initialisation; under AppContainer and MXC the same failure surfaces as
  `0xC0000142`. The shell tool therefore refuses an MSYS shell with that reason when the
  policy is on, instead of running it outside the boundary it was promised;
- **grants are written with the ACL APIs, not `icacls`.** Two measurements forced it: a
  synthetic SID is refused by `icacls` ("no mapping between account names and security
  IDs"), and `icacls /T` over a toolchain tree runs past its own 20 s ceiling. One
  inheritable ACE per path via `SetEntriesInAclW`/`SetNamedSecurityInfoW` accepts any SID,
  needs no walk - Windows computes inherited ACEs at access-check time - and needs no
  child process;
- **MXC was measured too, and it changes the choice for everything except the shell.**
  Microsoft Execution Containers states a policy instead of writing ACLs, which is why it
  needs no per-toolchain grant table and why Codex uses it on Windows. Measured on a host
  at Windows 11 25H2 (26200.9711) through `mxc-sdk` 1.1.0: a contained `cmd.exe` runs and
  returns output under both `process` and `processcontainer` containment, while
  `bash.exe` still exits `0xC0000142` under both. The shell therefore fails to initialise
  under every containment mechanism this host offers - AppContainer directly, MXC
  `process`, and MXC `processcontainer` - and the cause is the MSYS runtime, not the
  permission model. MXC remains the better mechanism for the tools that do work inside it:
  it enforces reads as well as writes, and it leaves the filesystem untouched, so a
  sandbox can be narrowed, widened or discarded per call without an ACL write and without
  a walk over the tree;
- **the bash and browser tools** — they call `containment::contain` for the tree boundary
  only. Wiring the shell was attempted and measured, and it is not a one-line change: a
  contained git-bash fails with `STATUS_DLL_INIT_FAILED` when its executable's directory is
  granted, and granting the installation above it makes `icacls` exceed the grant step's
  own 20 s ceiling by walking tens of thousands of files. A shell needs a per-toolchain
  table of the directories its loader actually reads (`usr/bin`, `usr/lib`,
  `mingw64/bin`), which is the "known toolchains" cost this ADR predicted. Until that
  exists, the wiring was reverted rather than shipped: with the setting on, a bash call
  would have failed every time for a reason no user can fix;
- **why the shell is not contained, measured rather than assumed.** With the grants
  confirmed effective (a contained `cmd` reads `bash.exe` from the granted directory and
  prints the confirmation) and `usr/bin`, `usr/lib`, `mingw64/bin`, `bin` and `usr/share`
  all granted, a direct launch of `bash.exe` inside the container still exits
  `0xC0000142` (`STATUS_DLL_INIT_FAILED`) before printing a byte. In the same container,
  `cmd.exe` and `powershell.exe` both run and return output. The difference is the MSYS
  runtime, not the permission set: `msys-2.0.dll` initialises its own file system view
  (`/proc`, `/dev`), a shared heap and named objects, and an AppContainer's object
  namespace does not give it those. Granting more directories cannot change that, and the
  inherited `PATH` cannot be trimmed either - any non-empty environment block alongside
  `SECURITY_CAPABILITIES` is refused with error 203, as recorded above. So a contained
  shell is available on this host only as `cmd`/`powershell`, and the POSIX shell stays
  outside the sandbox until a mechanism that MSYS can initialise under exists;
- the formatter is contained (one program, one file, no streaming). A rustup **shim** is
  not: it re-executes the real binary after reading rustup's home, and a container cannot
  write there, so a shim is recognised by name and the pass is skipped with the reason
  instead of failing obscurely;
- Linux (landlock + seccomp) — phase 3, and `launch` returns `Unavailable` there rather
  than pretending;
- the per-call network grant and the audit surface — phase 4;
- rustup-based toolchains. A container here cannot survive them, which is why `cargo` is
  excluded rather than silently degraded: those calls run on the audited unsandboxed path
  or not at all.

The remaining measured hole is unchanged and recorded above: a contained child inherits
this process' environment, so the rule that makes the sandbox trustworthy is the one in
the amendment — the product keeps no secrets in its own environment.
