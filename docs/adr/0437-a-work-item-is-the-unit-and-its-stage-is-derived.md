# ADR 0437 — The work item is the unit, and its stage is derived

- Status: Accepted
- Date: 2026-12-04
- Related: 0435 (the supervisor is a setting, off by default), 0436 (the supervisor
  state is one document host-core stores), 0417 (the router model), 0329 (worktrees)

## Context

The supervisor (ADR 0435) holds three things: threads (a subject), workers (an
isolated context with a stop button) and reports (what a worker said). All three are
visible over `superagent.threads` / `superagent.status`, and none of them answers the
question a person actually asks at the end of the day: *what is this thing doing, and
is it waiting on me?* A thread knows its subject but not its progress; a worker knows
its mission but not whether anybody read what it said; a report knows what happened but
belongs to the router's inbox, not to a card.

Upstream's design (`dsh-superagent-prototype`, `docs/001-domain.md` and
`docs/003-execution.md`) answers this with the Ticket: one open item per subject, a
stage read off a seven-row table, and a directory per item. Two properties of it are
worth keeping and one is not:

- the stage is **derived** from what the item holds (its reports, its assignment, its
  pending inputs), read top-to-bottom, first matching row wins;
- the item is what **subscribes** to a thread, which is why a later event on that
  thread reaches its worker without a router decision;
- the Ticket is also a delivery unit (a pull request belongs to it, an IM message
  answers it). This product does not have those channels, and ADR 0308 keeps them out
  until they have their own threat model.

## Decision

1. **Introduce `WorkItem` as the supervised unit** — named `WorkItem` in code, because
   `Ticket` implies the delivery channel we do not have and `Todo` is already the
   user-facing checklist (`todos.rs`, the `Todo` tool contract). One open item per
   thread; a stopped item stays as a record and is never reopened, so continuing that
   thread produces a new item with its own stop button.

2. **Derive the stage, never store it.** `derive_stage` is a pure function over
   `ItemFacts` (assignment, pending events, in-flight turn, latest report, whether an
   input arrived after that report). The upstream table is copied into the module's
   documentation; the two rows this kernel cannot produce — `person / delivery`
   (undelivered input retried) and `person / answer` (a worker raising an attention)
   — are deliberately absent from the enum until P3 gives the supervisor an outbox and
   P6 gives workers a question channel. A stage nobody can reach is a lie in a panel.

3. **A report stops describing an item as soon as an input arrives after it.** That is
   the "unless another Input arrived since" rule from upstream §37, expressed as one
   `Option<i64>` on the item rather than a second state machine. The report itself is
   kept, because the card still shows what was said last.

4. **Persist items in the same snapshot document** (ADR 0436), additively within
   `SNAPSHOT_FORMAT = 1`: the field is `#[serde(default)]`, so a document written
   before items existed restores with none, which is exactly what it meant. No new
   table, no new migration, no second store.

5. **Two RPC methods, additive**: `superagent.items` (read) and `superagent.itemStop`
   (the one write). Main relays them to the renderer over two IPC channels; the dock
   shows a section above its own lists. Nothing new crosses a trust boundary: the
   renderer already talks to main, and main already holds the supervisor bridge.

6. **Stopping an item stops its worker.** One action, because a card whose stop button
   leaves the turn running is worse than no button. The thread is released, so a later
   event on it is routed afresh instead of being delivered to a worker the person just
   stopped.

## Consequences

- A card can only say what the kernel knows. Stages the kernel cannot compute are
  missing rather than faked, which is the trade this ADR buys: today's panel is
  smaller than upstream's and every row it does show is true.
- The stage changes only when a pump, a report or a submit changes the facts. Polling
  the dock every two seconds while it is open is therefore enough, and a closed dock
  asks the kernel nothing.
- `WorkItem` is not a delivery unit: no pull request, no IM thread, no external
  source. That remains P7 and needs its own security spec.
- **Not in this change:** one directory per item prepared before its first turn
  (upstream §49). The isolation this kernel has today is a worker session, not a
  filesystem; reusing the worktree machinery from ADR 0329 to give an item its own
  checkout is a separate change with its own failure modes (preparation command,
  failed preparation, cleanup on stop), and it will land as its own ADR rather than
  growing this one.

## Alternatives considered

- **Store the stage as its own state machine.** Rejected: the reports and inputs it
  describes are already stored, so a stored stage is a second copy that drifts the
  first time a path forgets to update it — the failure this design exists to avoid.
- **Normalise items into tables (items, reports, transitions).** Rejected for the same
  reason ADR 0436 rejected it for the supervisor: one reader, one aggregate, and a
  normalised copy becomes a second model of the same facts.
- **A third tab in the task dock.** Rejected for now: the dock's tab rule is a
  two-sided choice with its own tests, and the items are a different subject from the
  user's own Todo list and background tasks. A section above the panels says what the
  supervisor is doing without rewriting the rule.
