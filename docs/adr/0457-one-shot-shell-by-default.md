# ADR 0457: use the one-shot shell path by default

- **Status:** Accepted
- **Date:** 2026-12-10
- **Amends:** 0406 (Windows runs commands in Git Bash by default)

## Context

ADR 0406 chose Git Bash as the Windows default and, among the rejected
alternatives, kept a persistent session on Windows: dropping it was judged to
"trade one flagged shape for hundreds of extra interpreter processes per
conversation — the other axis this deployment was flagged on."

A 2026-12-10 field incident tested both halves of that trade. The machine's
endpoint agent held the session's long-lived interpreter: the startup cell
never returned its marker, the session died, and every subsequent foreground
command re-spawned an interpreter, waited ~90 s, and timed out without output.
The log shows a dead session at 10:24 followed by a ~90 s `init cell failed:
TimedOut` rhythm on every command through 14:48. The persistent shape was the
flagged axis that actually broke this customer; the short-lived interpreter
processes were the recovery attempt, not the original trigger.

The reference implementation (Hermes desktop, `terminal_backends/local.py`)
runs every command as a fresh `bash -c` process with no persistent interpreter,
no stdin cell protocol and no init-cell handshake. No deployment of that shape
has been reported to trip the same endpoint protection. PI is a port of that
agent and is expected to match its command-execution shape (ADR 0406's
"reference implementation" rationale).

The existing `PI_DESKTOP_PERSISTENT_SHELL` switch bounded the cost of this
decision: `=0` already forced every call onto the one-shot path without a
rebuild, so the fallback is exercised code, not a new path.

## Decision

Default the persistent shell session off. `persistent_enabled_for` now returns
false when `PI_DESKTOP_PERSISTENT_SHELL` is absent or empty; only an explicit
`1`/`true`/`on`/`yes` opts back into the long-lived session shape. The one-shot
path (`bash --noprofile --norc -c <command>` on Windows, `bash -lc` on Unix)
becomes the default for every foreground call that previously used a session.

The session implementation, its protocol, the idle sweep and the runner mode
are kept intact behind the opt-in. No IPC, RPC, persisted-setting or tool
schema contract changes.

## Consequences

- Every foreground command spawns one short-lived interpreter instead of
  reusing a session. No stdin-fed long-lived process remains in the default
  shape, which is the form endpoint protection flags on this deployment.
- Hosts that need the session's speed can opt in with
  `PI_DESKTOP_PERSISTENT_SHELL=1`; they keep the prior behaviour exactly.
  This is a runtime switch, not a build or settings change.
- The per-conversation interpreter count rises, the cost ADR 0406 accepted to
  avoid. Field evidence now shows that axis is tolerable while the persistent
  axis is not, so the trade is reversed deliberately.
- Unit tests cover the new switch semantics; the one-shot path is already
  covered by the existing command-execution tests.

## Amendment (2026-12-14): persistent sessions are the default again, up to 50

The field incident above is not retracted: an endpoint agent really did hold a
long-lived interpreter and every later command timed out. This amendment
reverses the default deliberately, at the operator's request, to cut child
process volume instead. The failure mode is survivable now: a wedged session is
killed on handover timeout and the next call replays on the one-shot path
(`PersistentAttempt::SessionDied`), so one bad session no longer turns into a
90-second stall on every subsequent command.

`persistent_enabled_for` returns true when the variable is absent or empty;
`PI_DESKTOP_PERSISTENT_SHELL=0` (`false`/`off`/`no`) is now the kill switch that
restores the one-shot path. The live-shell cap rises from 8 to 50 so a host
running many subagents can give each conversation its own interpreter: the
registry key is `(session_id, shell_id, workspace)`, so two sessions never share
a shell even when they use the same workspace (environment mutations would
otherwise leak between them). Eviction above the cap and the 10-minute idle
sweep are unchanged; an evicted slot is killed rather than left running.

Consequences: a busy host can now hold up to 50 interpreter processes instead
of 8, with the matching memory and pipe cost. The earlier incident's risk
returns with it; the kill switch and the `SessionDied` replay are the escape
hatches. This is a runtime default, not an IPC, RPC or schema contract change.

