# ADR 0470: Grep runs in-process and never spawns ripgrep

- **Status:** Accepted
- **Date:** 2026-12-12
- **Amends:** 0057 (portable native search), 0462 (Linux ships a pinned `rg`)

## Context

ADR 0057 (amended by D315) made Grep prefer a user-installed `rg` on the process
PATH or the Unix login PATH, and fall back to the in-process `ignore` + `regex`
walker when it was missing or failed. ADR 0462 then added a Linux `rg` pin so a
Linux release would stage its own copy, mirroring how Windows assembled
`rg.exe` from `scripts/ripgrep.lock.json`.

Both shapes share one property: Grep executes an unsigned child process. On
installs this product actually ships to, endpoint protection cannot be satisfied
with a signature or an allowlist entry, and it holds precisely that shape —
an unsigned parent spawning an unsigned child. Grep is the tool the agent calls
most often, so the fast path that was added for search speed was also the most
frequent quarantine trigger. `rg.exe` staged from `resources/bin` was quarantined
as a matter of course, and when `rg` resolved from the user's PATH the child
still appeared under an unsigned parent.

ADR 0457 and ADR 0458 removed the same class of trigger for command execution
(persistent interpreter, PowerShell fallback, bundled Bash). Grep was the
remaining tool that spawns a child it does not need.

## Decision

**Grep always searches in-process.** `tool_grep()` walks candidates with the
`ignore` crate's `WalkBuilder`, applies the workspace denylist and
`.pi-desktopignore`, and matches with `regex`, all inside host-core. No
`grep_rg` module, no `PI_DESKTOP_RG` / `PI_DESKTOP_DISABLE_RG` backend switch,
no bundled or PATH `rg`.

The model-facing contract does not move: same arguments (`pattern`, `path`,
`include`, `outputMode`, `headLimit`, `caseInsensitive`), same JSON result
shape, same 128 KB / `headLimit` budgets, same newest-first order, same
scoped-ignore rule for an explicit `path`, and the same per-file `tag`.
`RG_NOT_FOUND` was never an implemented error code and is not introduced.

The build chain loses the pin with the binary: the `ripgrep` step, the
`bundle:ripgrep` script, `scripts/bundle-ripgrep.mjs`, and
`scripts/ripgrep.lock.json` are removed. Electron no longer resolves a bundled
path or exports an environment variable for it.

## Consequences

- Grep spawns no child process, on either platform. There is no unsigned
  executable for endpoint protection to quarantine and no environment variable
  to configure a backend that no longer exists.
- In-process search is slower than multithreaded `rg` on very large trees. It
  is not slower than `rg -j1` in the same walk, and the previous fallback
  (identical code) already served every host without `rg`. Search remains
  bounded by `GREP_MAX_CANDIDATE_FILES`, `headLimit`, and the byte budget, so the
  worst case is a truncated result, not an unbounded scan.
- `PI_DESKTOP_RG` and `PI_DESKTOP_DISABLE_RG` are gone. Nothing user-visible or
  protocol-visible depended on them; the E2E scenario that exercised both is
  simplified to the single in-process walker.
- The Linux pack lane no longer stages an `rg`; ADR 0462's pinned-cli rule still
  covers `agent-browser`, which is a real child process the AutoTest executor
  must spawn.
