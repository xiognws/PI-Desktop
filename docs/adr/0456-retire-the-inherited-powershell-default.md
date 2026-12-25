# ADR 0456: retire the inherited Windows PowerShell default

- **Status:** Accepted
- **Date:** 2026-12-10
- **Amends:** 0406 (Windows runs commands in Git Bash by default)

## Context

ADR 0406 moved the Windows default to Git Bash but stated, as a
consequence, that "a persisted `defaultCommandShell` is untouched — a user
who chose PowerShell, `cmd`, or a specific PowerShell 7 keeps it."

That assumption does not hold for installed apps. The settings page
persists the object it was shown, and what it showed before 0406 was the
old default. Any install that ever saved settings on a pre-0406 build
therefore carries `defaultCommandShell: "windows-powershell"` even though
the user never chose it — and a stored value cannot be told apart from a
deliberate choice.

The 2026-12-10 field incident on a customer deployment showed what that
ambiguity costs. The customer ran build 0.22.24, which already defaulted
new installs to Git Bash, yet every command executed in
`windows-powershell` because of the persisted value. On that host, whose
endpoint protection scores behaviour (the same deployment that quarantined
the app's binaries under `PDM:Trojan.Win32.Generic` — see ADR 0406's
context), every `powershell.exe` the app spawned was held at startup:
the persistent session's 30-second init cell never completed, the
one-shot fallback timed out on commands as short as `true`, and the tool
layer was unavailable for hours, across app restarts. The trigger was the
client's own spawn shape — the retired default kept feeding it.

Leaving persisted values untouched means every such install stays on the
flagged shell until a user notices, opens settings, and re-selects —
which is exactly the user who was never in control of the value.

## Decision

Schema v48 → v49 retires exactly one inherited value, once. The step was
first numbered v47 → v48; sharing the v46-v47 range with the upstream
Goal-identity and the fork Smart-mode steps moved it up one version:

- On open, a database stamped v48 runs the step
  (`db/shell_default_migration.rs`). If the stored app settings carry
  `defaultCommandShell: "windows-powershell"`, the value is replaced with
  the platform default (`tools::shell::default_shell_id()` — Git Bash on
  Windows, bash elsewhere). The step keeps the usual pre-migration backup.
- The version gate makes the step run exactly once per database, so a
  choice the user makes afterwards — including a deliberate
  `windows-powershell` — is honoured on every later launch.
- Everything else is untouched: other stored shell IDs, the absence of a
  stored value (the catalog default already applies), the availability
  fallback (a machine without Git Bash still reports Windows PowerShell
  as the effective shell with `fallback: true`), and the IPC / settings
  surface. No shell ID, dialect, label, or invocation contract changes.

## Consequences

- Existing Windows installs that inherited the old default now run
  commands in Git Bash from the next start, without user action. The
  EDR-flagged spawn shape stops being the product's default behaviour on
  those machines.
- The small number of users who *deliberately* chose Windows PowerShell
  5.1 lose that choice once; the settings row shows the effective shell,
  and re-selecting is a single action (sessions must be idle, as with
  any shell change). ADR 0406's per-project PowerShell setup-command
  case is the same: such a project pins `defaultCommandShell` again after
  the one-time retirement.
- A database stamped v49 opened by an older build opens as the chain
  already allows for newer files: the step is a kv-row repair with no
  table or column of its own, so there is nothing to converge.
- `SCHEMA_VERSION` moves to 49; `cargo test -p host-core` covers the
  step directly (retirement, non-default survival, absence, idempotency).

## Alternatives considered

- **Do nothing; tell stuck users to re-select in settings.** Rejected:
  the field incident proves the stuck state is not hypothetical and not
  visible to the user — the commands simply time out.
- **A `settings.get`-time repair with a kv stamp (the smart-routing
  precedent).** Rejected in favour of the version gate: the repair must
  precede the first tool call of the process, not the first settings
  read, and a schema step is the established mechanism for exactly-once
  settings-row repairs (v30 → v31).
- **Retire the value only when Git Bash is unavailable, or only when the
  stored value equals the *old* default and the machine is Windows.**
  The stored value *is* the old default by construction — the current
  default has been Git Bash since 0406, so a stored
  `windows-powershell` is either inherited or deliberate, on any
  platform. Availability is the catalog fallback's job and must not gate
  the rewrite.
