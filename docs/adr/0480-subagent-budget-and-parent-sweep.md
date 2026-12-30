# ADR 0480: Code-enforced subagent budget and parent sweep

- Status: Accepted
- Date: 2026-12-29
- Amends: ADR 0253 (definition-level `maxTurns` stays removed), D328 (idle/duration
  watchdog withdrawal), ADR 0166 (parent-judged lifetime)
- Related: ADR 0119, ADR 0299, D423

## Context

ADR 0253 / D423 removed `maxTurns` because a parent cannot see the work it would
cap, and D328 withdrew the armed idle/duration watchdogs. `SubagentRuntime` still
arms an event-driven idle watchdog, but it only detects *silence* between events:
a continuously active delegate keeps bumping the deadline and can emit tool calls
without bound. Two real local runs reached 555 tool calls / 4097 s and 527 tool
calls / 4085 s before the main session noticed and stopped them with `TaskStop`.

A limit written into a task prompt is unenforceable, and a rule that lives only in
a skill document is not loaded reliably. The user requires the bound to live in
code, and requires the parent to check on its delegates on a fixed cadence instead
of relying on model attention.

## Decision

1. **Delegate budget watchdog.** `SubagentRuntime` enforces, for the whole
   delegation, a `maxToolCalls` (default `SUBAGENT_MAX_TOOL_CALLS = 250`) and a
   `maxWallClockMs` (default `SUBAGENT_MAX_WALL_CLOCK_MS = 30 min`). It is checked
   on every watchdog tick *and* on every tool execution, so a tight tool loop is
   cut off immediately rather than at the next tick.
2. **Hard ceilings, no unbounded escape.** `maxToolCalls` is clamped to
   `SUBAGENT_MAX_TOOL_CALLS_CEILING = 800`, `maxWallClockMs` to
   `SUBAGENT_MAX_WALL_CLOCK_MS_CEILING = 90 min`. A non-positive or missing value
   means "use the default"; a larger request is clamped, never honoured verbatim.
   Prompt text is never parsed as a budget.
3. **Failure, not silent truncation.** On breach the run is aborted, the partial
   report is preserved, and the delegation settles as `failed` with code
   `SUBAGENT_BUDGET_EXCEEDED`. The parent session is unaffected.
4. **Parent sweep.** `DesktopAgentRuntime` arms `DELEGATION_SWEEP_INTERVAL_MS`
   (`30_000`) whenever a delegation starts and disarms it when none remain or the
   runtime is disposed. `auditRunningDelegations()` reports each running
   delegation's tool calls and elapsed time, flags `overBudget`, and terminates a
   run that outlived the hard ceiling. The parent therefore audited its delegates
   twice a minute in code, independent of model attention.
5. **Unchanged.** No `maxTurns` returns to any subagent definition, frontmatter,
   registry, parser, or editor. The idle watchdog, `TaskStop`, `TaskSend` and
   parent judgement remain in force; the budget is a backstop, not a substitute
   for small task packages.

## Consequences

- A runaway delegate is terminated by code even when the parent cannot observe it
  or has ended its turn; an ordinary bounded delegation is unaffected.
- A caller inside the runtime that genuinely needs more can raise
  `SubagentRunOptions.maxToolCalls` / `maxWallClockMs` up to the ceilings (no
  `Task`-tool field is introduced: the model cannot raise its own budget), or
  split the work into smaller packages.
- `SUBAGENT_BUDGET_EXCEEDED` joins the runtime error vocabulary; the withdrawn
  `SUBAGENT_IDLE_TIMEOUT` / `SUBAGENT_DURATION_TIMEOUT` remain withdrawn.
- No protocol, schema, or persisted-state change: the budget lives on in-memory
  runtime options, and the sweep timer is created and cleared per runtime
  lifetime.
