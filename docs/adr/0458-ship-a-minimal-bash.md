# ADR 0458: ship a minimal Bash with the app

- **Status:** Accepted
- **Date:** 2026-12-10
- **Amends:** 0457 (one-shot shell by default)

## Context

ADR 0457 made every command use the one-shot `bash -c` path so the app no
longer runs the persistent, stdin-fed interpreter shape that endpoint
protection flags. That removes the *shape* only if a Bash exists: PI has no
bundled shell and falls back to Windows PowerShell when Git Bash is absent
(`shell.rs::catalog_for_platform`, `fallback: true`). Field deployments may be
offline, so asking the user to install Git for Windows is not an option, and
falling back to PowerShell reintroduces a `powershell.exe` interpreter on the
machine this fix is meant to protect.

The reference implementation (Hermes desktop) does not have this gap: it
ships Git for Windows as a managed package and resolves Bash from its own
store (`pm.shell.bash()`), refusing to run rather than falling back to
PowerShell. PI is port of that agent and is expected to be self-contained.

Measured on the stock Git for Windows 2.53.0 MinGit release: the full tree is
379 MB / 6350 files, but the 23 coreutils the agent actually invokes (cat,
grep, sed, mktemp, mv, rm, mkdir, cp, echo, printf, head, tail, wc, sort,
find, date, sh, env, which, touch, expr, tr) plus their six-DLL import closure
(msys-2.0, iconv, gmp, gcc_s, intl, pcre) and the `/etc` mount skeleton total
13.2 MB / 68 files. A probe of that subset ran echo/cat/sed/grep/mktemp/sort/
tr/find/mkdir/touch and composite commands (redirection, pipelines, variables,
`$PWD`, `PI_SCRATCH_DIR`) successfully with no system Git on PATH.

End-to-end verification over the packaged host's real NDJSON RPC, with every
system-Git PATH entry removed, exposed one integration gap: the host replaced
the child's PATH with the user login PATH (Windows: none) and Electron does
not add the bundle directory, so `cat` failed with "command not found" even
though bash itself ran from the bundle. `spawn_tool_runner` and
`run_one_shot_runner` now prepend the bundled bash's `usr/bin` directory to the
child PATH (only when the program is the exact binary Electron exported; a
user's system Git Bash is untouched). After that fix a burst of three commands
all returned `rc=0` in under a second with no system Git on PATH.

## Decision

Bundle the minimal Bash under `apps/desktop/resources/minigit/` and ship it
with the Windows installer via `extraResources` (`to: minigit`). Electron
resolves the executable and exports `PI_DESKTOP_BUNDLED_BASH` to host-core
(`host-process.ts::resolveBundledBash`, mirroring `PI_DESKTOP_RG`, which ADR 0470
has since removed);
`shell.rs::find_bash()` prefers that path over a system Git Bash, with the
explicit `PI_DESKTOP_BASH` override still winning. A stale or missing bundle
is ignored and the resolver falls back as before.

The binaries are unmodified GPL-2.0 redistributions; `NOTICE.md` and the full
`COPYING-GPL-2.0` text ship alongside them. No IPC, RPC, settings or
tool-schema contract changes.

## Consequences

- Offline Windows machines run agent commands in the same one-shot `bash -c`
  shape as the reference implementation, with no PowerShell fallback and no
  requirement that Git be installed.
- The installer grows by ~13 MB. Source checkouts that never staged the
  bundle behave exactly as before (system Git Bash / PowerShell fallback).
- The bundle is a fixed file set: coreutils missing from it (for example a
  rarely used tool) fail with "command not found" until added. The set is
  derived from what the agent's own tools invoke; new dependencies must be
  added deliberately.
- GPL-2.0 obligations are carried by the shipped NOTICE and license text.

## Amendment: the bundle is now MinGit, and git is bundled too

The subset above was the right answer while the bundle held only a shell. It
stopped being one the moment the app needed git itself: worktree sessions
(ADR 0329) and the file manager's status column both shell out to git, and on a
machine with no Git for Windows installed they degraded to "git executable was
not found" / "no status badges" inside the very sessions the bundled bash made
possible. Two bundles were also two copies of `msys-2.0.dll` and its siblings.

`apps/desktop/resources/minigit/` therefore carries the stock MinGit tree
instead of the curated 23-coreutils subset: **1031 files / 138.2 MB**
(`usr/bin` alone: 383 files / 129.2 MB), including a signed `git.exe` (5.1 MB)
and the exec-path helpers git looks up at run time (`git-remote-https.exe` and
the other `git-remote-*` / `git-*-pack` programs). The installer consequence
grows from ~13 MB to ~138 MB. Nothing else about the bundle changed: same
`extraResources` copy to `minigit`, same unmodified GPL-2.0 redistributions,
same NOTICE.

The resolution rule is the same one ADR 0458 set for bash, applied to git:

1. **Bundled first.** Electron resolves `<resources>/minigit/usr/bin/git.exe`
   (`host-process.ts::resolveBundledGit`, next to `resolveBundledBash`, both
   sharing one `<resources>/minigit/usr/bin/<name>` lookup) and exports
   `PI_DESKTOP_BUNDLED_GIT` to the host sidecar beside
   `PI_DESKTOP_BUNDLED_BASH`. A build without the bundle exports nothing — the
   key stays absent, not empty, so the absence is distinguishable from a path
   that is merely wrong.
2. **System git as the fallback.** No variable, or a variable pointing at a
   file that is not there, resolves to the bare name `git` and the OS resolves
   it from the child PATH exactly as before. A half-copied installation still
   works.
3. **The bundle directory always leads the child PATH.** git resolves
   subcommands from its exec-path, not from the process image, so naming
   `git.exe` alone is not enough: `GitRunner` (host-core) and the file manager
   both prepend the bundled `usr/bin` to the git child's PATH, reusing
   `shell.rs::prepend_path` / `shell::bundled_git_bin_dir` — the same pair the
   bash path already used, so there is one implementation of "prepend the
   bundle".

Plugin processes see the same variable through the closed allowlist in
`child-process-env.ts` (`INSTALLATION_ENV_KEYS`); it names a path inside the
installation, not a user secret, so it does not breach the isolation rule of
ADR 0008.

The bundled set is now a whole MinGit tree rather than a curated list, so "a
coreutil the agent needs is missing" is no longer the expected failure mode;
the size of the installer is.
