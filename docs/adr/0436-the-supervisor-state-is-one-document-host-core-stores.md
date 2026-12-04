# ADR 0436 — The supervisor's state is one document, stored by host-core

- Status: Accepted
- Date: 2026-12-04
- Related: 0435 (the supervisor is a setting), 0417 (local small model for the
  router's decision), 0412 (session ledger: host-core owns the table, the kernel
  writes over RPC), 0041 (bounded host runtime and persistence outbox)

## Context

ADR 0435 gave the supervisor a setting and made its wiring real. What it did not
give it is a memory: `superagent.configure` builds a fresh `SuperAgent` and replaces
whatever was there, and every piece of state behind it — the trigger store that makes
a replay a duplicate, the queue of undecided events, the workers and their reports,
the recorded "would have done" decisions ADR 0417 wanted for training data — lives in
`Mutex<State>` and nothing else.

Measured consequence, before this ADR: restart the app, or change the supervisor
mode, and the supervisor returns with zero queued events, zero workers and an empty
decision log. A worker's report that arrived but had not been read is gone. "Always
on" was true only until the next launch, and the only recovery was for a person to
repeat the request — which the duplicate store no longer recognizes as one, because
it was empty too.

Two shapes were on the table:

1. **Normalised tables** — `superagent_trigger`, `superagent_worker`,
   `superagent_report`, `superagent_decision`, one row per object.
2. **One document** — the aggregate the supervisor already holds, serialised per
   router session.

Shape 1 has one reader (the supervisor), one writer (the supervisor) and no query
anyone would run. It would also create a *second* model of the same state, in SQL
constraints, next to the model in Rust — the thing that drifts, and the reason a
schema change and a kernel change would have to land together forever.

## Decision

**One JSON document per router session, in a host-core table, moved by main.**

1. **Ownership follows the ledger's** (ADR 0412): host-core owns the table, and no
   renderer or plugin reaches it. `superagent_state(router_session PRIMARY KEY,
   format, state_json, updated_at)`, schema v39, additive.
2. **The kernel stays pure.** `SuperAgent::snapshot()` produces
   `SuperAgentSnapshot`; `SuperAgent::restore(snapshot)` replaces the state and
   refuses a `format` it does not know. Neither touches a database, a file or a
   host.
3. **Main is the seam.** The kernel exposes the document over RPC
   (`superagent.state`), host-core stores it (`superagent.state.get` /
   `superagent.state.put` / `clear`), and `apps/desktop/electron/main/super-agent-state.ts`
   moves it. Main already owns the bridge's lifecycle, so it is the process that
   knows when a change happened.
4. **Restore before reachable.** `superagent.configure` accepts `restore` and
   applies it to the new instance *before* the instance is inserted into the sidecar
   map, so no trigger can arrive against a half-restored supervisor. A refused
   restore is an RPC error and leaves the map untouched.
5. **Save points, all of them whole-document and serialised:** after a successful
   configure (baseline), after a trigger the kernel accepted as `queued` or
   `delivered`, and after every pump. Saves are chained, so an older snapshot can
   never land after a newer one. A failed save is a warn line, never a failed turn.
6. **Format gate, lenient body.** `format` is checked explicitly, and the snapshot
   deserialises with `#[serde(default)]` on every field. A document must always parse
   structurally, so the version — not whichever field a future build added — decides.
   A missing field restores as empty.
7. **Runtime state is not restored.** Async tasks, in-flight turns and watchdog
   timers died with the process; a restored worker that was `Running` reads as
   `Waiting`, and `in_flight` is never restored `true`. The dedupe store, the queue,
   workers, reports, recorded decisions and the spill store are restored exactly.
8. **Bounded.** `MAX_STATE_BYTES` (1 MiB) caps one row; the supervisor's own bounds
   (1,024 seen trigger ids, 64 workers, inbox and spill capacities) keep a real
   document orders of magnitude below it. An oversized document is refused, not
   truncated.
9. **Converge as well as migrate.** The v38 → v39 step adds the table, and
   `converge_current_shape` re-asserts it, because a profile stamped at the newest
   version by another line of development would otherwise skip the step and fail the
   first save.

## Consequences

**Positive**

- A restart continues rather than resets: queued events are still decided, a replay
  is still a duplicate, workers and their unread reports are still there, and the
  decision log ADR 0417 needs accumulates across launches.
- The supervisor's storage has one owner, one format and one version number, and the
  kernel remains testable without a database (`restore` and `snapshot` are pure).
- Nothing about the default (`off`) changes: no configure, no read, no write.

**Negative / accepted**

- **Snapshot lag.** Reports a worker publishes between two pumps are captured at the
  next pump (or the next accepted trigger). A crash inside that window loses those
  reports; the worker record and its thread still survive, so the loss is a missing
  detail, not missing work.
- **One document, no queries.** Nothing can ask the database "which workers are
  running"; that question goes to `superagent.status`. Accepted: there is no second
  reader.
- **A full document per save.** With the kernel's caps a real snapshot is tens of
  kilobytes, and a save is one SQLite upsert; the cost is paid on events a person
  caused, not on a timer. It is not free, and a future high-frequency source (CI
  polling) would want a debounce that this ADR does not add.
- **The mode lives outside the document.** Turning the supervisor off does not clear
  its document, so turning it back on continues the queued work. Clearing is an
  explicit call (`superagent.state.clear`); nothing in the UI makes it yet.

## Alternatives considered

- **Normalised tables.** Rejected above: a second model of the same state, with no
  reader to justify it.
- **The kernel writes to host-core itself, like the session ledger.** Rejected:
  half the mutations happen in synchronous RPC handlers (`superagent.trigger`), and
  the host bridge is async; making persistence work there would mean making those
  handlers async or buffering writes the kernel owns. Main already knows when the
  state changed, so the seam costs nothing.
- **Persist only on quit.** Rejected: a crash is the case that matters most, and it
  is exactly the case a quit hook never sees.
- **Restore on every pump and never on configure.** Rejected: a supervisor restored
  after its first trigger would have to merge two states, which is the one thing a
  whole-document format cannot do honestly.
