# ADR 0480: Parent-side delegation budget audit

- Status: Accepted
- Date: 2026-12-30

## Context

A delegation runs its own loop in the parent's process. Nothing forced the
parent to look at it again after `Task` returned a worker handle: a delegate
whose stream stalled, whose tool hung, or whose provider stopped answering kept
the session busy while the user waited on a progress line that never advanced.

The delegate cannot be trusted to notice this about itself. The one case that
matters — a worker that stopped moving — is exactly the case where its own
watchdog timer no longer runs. The parent, by contrast, already holds every
running `DelegationRecord`: `startedAt`, `lastActivityAt`, `turns`,
`toolCalls`, and the `abort()` handle. The decision to stop belongs there.

## Decision

The parent sweeps its running delegations on a timer and closes the ones that
went quiet:

- `DELEGATION_SWEEP_INTERVAL_MS` = 30s. Frequent enough that an over-budget
  worker is noticed quickly, cheap enough that the cost is a scan over the
  running set.
- Spend is **idle time** — `now - lastActivityAt` — not wall-clock age. A long
  delegation that keeps producing turns is doing its job; capping wall time
  would kill correct work. Silence is the signal that something is wrong.
- The ceiling is `DELEGATION_IDLE_CEILING_MS` = 15 minutes of no activity. It
  is deliberately generous: it catches a stuck worker, not a slow one.
- `PI_DELEGATION_IDLE_CEILING_MS` lowers the ceiling for one process, for tests
  and for hosts that want a tighter leash. An unparsable or non-positive value
  falls back to the built-in ceiling instead of disabling the audit.
- A record over the ceiling is aborted by the parent, so the stop is reported
  through the same path as `TaskStop` rather than as a silent disappearance.

The sweep is armed once and never stacks a second timer, is `unref()`d so it
cannot hold the process open, stops itself when no delegation is running, and
swallows its own errors so a failed audit retries on the next tick instead of
taking the runtime down.

## Consequences

- A worker that stops moving is stopped within one sweep interval of crossing
  the ceiling, without depending on its own timers.
- Delegations that keep working are never killed for being long. A run that
  emits activity every few minutes can last hours.
- The report carries elapsed time, idle time, turns and tool calls. It carries
  no token or cost spend because the runtime does not track per-delegation
  usage; if that accounting arrives, the report is the place to surface it.
- An idle ceiling that is too tight becomes a way to kill legitimate work: a
  delegate waiting on a long single tool call reports no activity while it
  waits. Raising the value, or letting the tool call refresh
  `lastActivityAt`, is the fix — not removing the audit.
