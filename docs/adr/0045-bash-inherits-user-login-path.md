# ADR 0045: Bash tool inherits the user's login-shell PATH

- Status: Accepted (amended 2026-09-20, D600 / issue #571; amended 2026-12-26, Windows)
- Date: 2026-08-02
- Related: D084, D181

## Context

The Bash tool runs agent commands through `bash -lc` (D084), which sources only
the bash profile. On macOS, where zsh initializes nvm, pnpm, and Homebrew in
`~/.zshrc` / `~/.zprofile`, commands cannot resolve anything only the user's own
shell exports, and a Finder/Dock launch reduces the environment to a minimal GUI
PATH.

## Decision

On Unix the first Bash call probes the user's login shell for its PATH — `$SHELL`
(fallback `/bin/zsh` → `/bin/bash` → `/bin/sh`) running
`-lic 'printf %s "$PATH"'` under a time bound, keeping only the last stdout line
— and caches it per process, injecting it into every Bash subprocess via
`cmd.env("PATH", ...)`. The probe is best-effort: any failure leaves the host PATH
unchanged, and Windows passes the host environment through instead of replacing
it. Agent commands remain POSIX bash; only the child PATH is enriched.

## Consequences

- `node`/`npm`/`pnpm`, Homebrew tooling, and other login-shell exports resolve
  inside Bash calls, matching a fresh terminal.
- `bash -lc` still re-runs the bash profile, so conda/brew hooks may reorder
  entries on top of the injected login PATH.
- Stdio MCP servers from Electron main use the same login-shell PATH (D600 /
  issue #571), since they share the Finder/Dock GUI PATH problem.

## Alternatives

- Run commands in `$SHELL`: breaks the D084 POSIX-bash contract.
- Source rc files from the wrapper command: each shell's rc grammar would need a
  special case.

## Amendment (2026-12-26, Windows)

The original text let Windows keep "`bash -c` with the host environment", but the
implementation did not honour it: with no login-shell probe, `user_login_path()`
returned `None`, and selecting the bundled shell then called
`prepend_path(None, bin_dir)`, which **replaced** the child PATH with the bundle
directory alone. Every toolchain the user installed — nvm-managed Node, cargo,
pnpm — became unresolvable inside Bash calls even though a fresh terminal found
it, contradicting both this ADR's consequence ("matching a fresh terminal") and
the documented fallback in `03-runtime/07-process-model.md` ("falls back to the
inherited PATH").

Windows now returns the environment host-core already inherited, which a
GUI-launched process receives as the merged machine + user PATH. Selection order
is unchanged: the bundled bin directory stays first, so bundled `bash`/`git`/
coreutils still win (ADR 0475) and only names the bundle does not provide are
resolved from the user PATH.

- Consequence: a Bash call can execute any program on the user's PATH, not just
  the bundled set. Permission handling is unchanged — Bash remains a high-risk
  tool under the existing approval model; only name resolution widened.
- Consequence: PATH edits made after the app launched are not seen until restart,
  because a GUI process snapshots the environment at launch. Probing the registry
  would avoid that at the cost of a new dependency plus `%VAR%` expansion; the
  inherited environment was chosen as the smallest change that matches a
  terminal.
- Blank inherited PATH still yields `None`, so the child keeps the previous
  behaviour instead of being handed an explicitly empty search path.
