# ADR 0475 — the app's own git is preferred, a system git is the fallback

- **Status:** Accepted
- **Date:** 2026-12-13
- **Related:** amends ADR 0458 (the bundle became a MinGit tree); applies ADR 0329 (git runs hardened and non-interactively)

## Status

Accepted (2026-12-13).

## Context

ADR 0458 shipped a bash so an offline or locked-down machine could still run the
agent's shell tools. git stayed a system dependency, and the code that needed it
handled its absence by degrading:

- `host-core`'s worktree runner (`session_worktrees/git.rs`) spawned the bare
  name `git` and reported `GitError::Missing` when nothing resolved it.
- `pi.file-manager` probed `git` on PATH, then a hard-coded list of install
  locations, and rendered no status badges when all of them missed.

On the machines ADR 0458 was written for — no Git for Windows, GUI launch with a
minimal PATH — both features were simply unavailable, in the same session the
bundled bash made otherwise functional. Meanwhile ADR 0458's amendment grew the
bundle to a full MinGit tree, so the app already *has* a signed `git.exe`.

That creates a question the two call sites answered differently and neither
answered well: which git runs, and with what environment? A bundled git is not
just an executable — it resolves `git-remote-https` and the other transport
subcommands from its exec-path, which is the directory it sits in. Naming
`git.exe` alone leaves HTTPS fetch broken, and that failure mode is silent until
a clone of a remote URL is attempted.

## Decision

One rule, on every product path that runs git: **the app's git first, a system
git as the fallback, and the bundle directory always leading the child PATH.**

1. `host-process.ts::resolveBundledGit` resolves
   `<resources>/minigit/usr/bin/git.exe` (packaged) or
   `apps/desktop/resources/minigit/...` (checkout) through the same
   `resolveMinigitFile` helper `resolveBundledBash` uses, and exports
   `PI_DESKTOP_BUNDLED_GIT` to the host sidecar beside
   `PI_DESKTOP_BUNDLED_BASH`. A build without the bundle exports nothing: the
   key is absent, never empty.
2. `child-process-env.ts` carries that key into plugin processes through the
   closed allowlist (`INSTALLATION_ENV_KEYS`), not by passing `process.env`. It
   names a path inside the installation, so it does not widen the ADR 0008
   isolation surface.
3. `shell.rs::resolve`-style reuse: `shell::bundled_git_bin_dir` returns the
   bundle's `usr/bin` when — and only when — the program being spawned is the
   path the variable names, and `shell::prepend_path` does the prepending. Both
   are the functions the bash path already used; `bundled_bash_bin_dir` and
   `bundled_git_bin_dir` share one implementation body.
4. `session_worktrees/git.rs::resolve_git` turns the variable into a
   `ResolvedGit { program, bundled_bin_dir }`. A missing variable **or** a
   variable pointing at a file that is not there both yield the bare name `git`
   with no bundle directory — absent and stale are the same fallback, and
   neither panics. `GitRunner::new` reads it, and `GitRunner::command` prepends
   the bundle directory to the git child's PATH.
5. `pi.file-manager` prepends `PI_DESKTOP_BUNDLED_GIT` to its probe list
   (`[bundled, "git", ...GIT_FALLBACK_BINARIES]`), keeps the relative order of
   the system fallbacks, and prepends the bundle directory to the spawned
   child's PATH when the probed binary is the bundled one.

`crates/autotest-core` and `crates/sandbox-probe` keep their bare
`Command::new("git")`: they are tooling and probes that must exercise the
machine as it is, not as the app would like it.

## Consequences

- Worktree sessions and the file-manager status column work on a machine with
  no system git, and use the same git version the app was built and tested
  against.
- A user who deliberately installed a newer git gets the bundled one on these
  paths. That is the trade the "bundled first" rule makes, and it is the same
  trade ADR 0458 already made for the shell; there is no per-user override, so
  the versions cannot drift between the two halves of a session.
- HTTPS transports from the bundled git depend on the prepend actually
  happening. Both call sites do it, and each has a test that asserts it: a
  regression here is a broken clone, not a compile error.
- The fallback is not dead code: release builds without the bundle (and any
  half-copied installation) still resolve git from PATH, so no call site may
  assume `bundled_bin_dir` is `Some`.

## Amendment: the whole MinGit tree is preferred, not just git

The rule above named two call sites, but the bundle carries a whole `usr/bin` —
`bash`, `awk`, `sed`, `grep`, `ssh` and the other coreutils the agent's shell
tools use — and the main-process clone path still spawned the bare name `git`.
Resolving each binary at each call site would have meant a third copy of the
lookup and a different answer in every process that inherits an environment.

Electron therefore prepends `<resources>/minigit/usr/bin` to `process.env.PATH`
once at boot (`bundled-git.ts::installBundledPath`, called from `index.ts`),
dropping later duplicates and leaving PATH untouched when this build shipped no
bundle. Every child that inherits `process.env` — main-process tools, Autotest,
MCP stdio, and the closed allowlist that seeds plugin helpers — now prefers the
app's own commands with the system PATH as the fallback. host-core's Bash tool
already prepends the same directory (ADR 0458), so both halves of a session
resolve the same binaries.

The main-process clone shares `resolveBundledGit` with the host and the plugin
allowlist instead of resolving `git` a second time, and prepends the bundle
directory to its child PATH just like the other two call sites.

This is a zero-dependency and version-consistency change, not a signature
claim: only git and its transport helpers in MinGit are Authenticode-signed;
the coreutils in the same tree are not. Behavior-based endpoint protection is
still governed by the shape of the child-process tree, which this amendment
does not change.

## Amendment: an incomplete bundle is a named failure, not a silent fallback

A packaged tree whose `resources/minigit` is only half there (measured
2026-12-17: `bash.exe` and `msys-2.0.dll` out of 1032 files, and Electron's own
runtime data files gone with the rest of `resources/`) still boots. The bundle
directory exists, so `resolveBundledBinDir` returns it and PATH leads with a
directory that holds no git; `resolveBundledGit` finds no `git.exe`, exports
nothing, and a system git wins without a word. Three surfaces now say so:

- `bundled-git.ts::bundledGitDiagnostic` tells "no bundle shipped" apart from
  "bundle directory present, executable missing"; `index.ts` logs the second as
  a `runtime` warning beside `installBundledPath`. It is a log line, not a
  refusal: a fallback to a system git is still allowed, just no longer silent.
- `scripts/verify-windows-package.ps1` asserts `resources/minigit/usr/bin/git.exe`,
  a minigit file count that matches the staged tree (floor 900 off-tree), and
  Electron's runtime data files (`icudtl.dat`, `snapshot_blob.bin`,
  `v8_context_snapshot.bin`, `resources.pak`, and `.pak` files under
  `locales/`) — the hollow tree passes every identity check and then dies at
  launch with `Error loading V8 startup snapshot file`.
- `scripts/package-windows.mjs` no longer lets `--allow-running` override a
  process whose image lives under the output tree (`classifyRunningApps` /
  `runningAppRefusal`). electron-builder empties the output directory before
  copying and Windows refuses to delete mapped files, so such a pack is how the
  hollow tree was produced; the flag now covers only a process whose path could
  not be read.

## Amendment: the bundled tree's credential helper is resolved, or cleared

The bundle's own `etc/gitconfig` declares `credential.helper=manager`, and
MinGit ships no `git-credential-*` executable — its `usr/bin` holds none and
there is no `usr/libexec/git-core` at all. git resolves a named helper as
`git-credential-<name>` on the exec-path first and PATH second, so the
declaration names a program that is not there. Every git command the app runs
then prints `'credential-manager' is not a git command` before doing its work:
a line of noise on every clone, fetch and status, from a config file the app
itself packaged.

`gitChildEnv` now settles the declaration instead of inheriting it:

- **A helper is reachable.** `bundled-git.ts::resolveCredentialHelper` probes a
  fixed list of Git for Windows install layouts (`mingw64/bin` and `cmd` under
  `Program Files`, `Program Files (x86)` and `%LOCALAPPDATA%\Programs`) and
  reverse-derives an install root from any `git.exe` already on PATH, ignoring
  the bundled one. On a hit the directory is prepended to the child PATH
  *behind* the bundle's own `usr/bin`, so the bundled git and the coreutils
  beside it still win the lookup, and the declaration stands.
- **No helper is reachable.** An empty `credential.helper` is appended through
  `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n`, which outranks
  both the bundled `etc/gitconfig` and the user's `~/.gitconfig`. No helper is
  then claimed and nothing complains. The entry goes to the next free index,
  or rewrites an existing `credential.helper` one, so a caller that already
  injects `GIT_CONFIG_*` keeps its own settings; the value is an empty string
  and always present, because git counts every key it is given.

A system git is handed the environment unchanged: that install ships its own
helpers, and rewriting its credential configuration would be a change to the
user's setup rather than to the bundle's.

**Known limit, measured 2026-12-17.** Finding the directory does not make
authentication work. With a Git for Windows install on PATH, the bundled git
resolves `manager` and spawns `"D:/Program Files/Git/usr/bin/sh.exe" -c 'git
credential-manager get'`, and the spawn fails with `Permission denied` — git
will not run a shell from another install tree — ending in
`fatal: could not read Username`. This amendment therefore claims no
end-to-end credential support: it removes the misleading declaration and makes
the failure legible, and it deliberately does not widen the child PATH to
chase the shell, which would trade one cross-tree spawn for several. The
restriction lifts only if the bundle ships Git Credential Manager, or ships an
`sh` of its own inside the same tree, which would make the bundle a fuller
MinGW distribution and revisit the size and surface claims above.

The probe is injectable (`exists`, `candidateDirs`, `path`, `env`) so the
behaviour is tested without depending on what happens to be installed on the
machine running the tests. This amends ADR 0329's non-interactive git rule —
a helper the bundle cannot run must not be announced — and stays inside
ADR 0458's self-contained-install boundary: nothing outside the two git trees
is copied, and no credential is read, stored or logged here.
