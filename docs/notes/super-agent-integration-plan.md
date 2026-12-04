# Super-agent integration plan

- Status: proposed — nothing in this document is implemented by it
- Date: 2026-12-04
- Companion: [super-agent-mapping.md](super-agent-mapping.md) (what exists today, and what was declined)
- Related ADRs: 0417 (local small model judge, P0 shipped), 0403 (kernel as runtime),
  0433 (workflow documents), 0089 (delegation), 0213 (persisted turn queue),
  0329 (session worktree isolation), 0041 (bounded host + persistence outbox),
  0308 (pull-request destination removed), 0385 (sidebar workline strip, withdrawn)

This plan assumes the product shape does not change: a desktop workbench where a
person starts the work. It does **not** propose becoming the duty robot upstream
describes. It proposes closing the gap between the supervisor machinery the kernel
already carries and a feature the product actually owns.

## 0. Where this starts (measured, not remembered)

| Piece | State today | Evidence |
| --- | --- | --- |
| Kernel supervisor | exists: 8 files, 5,616 lines (router, worker, trigger, recall, async task, watchdog, runtime, mod) | `crates/agent-core/src/super_agent/` |
| Wire surface | 13 `superagent.*` RPC methods | `crates/agent-core/src/sidecar.rs:673-685` |
| Kernel tests | 11 cases, 790 lines | `crates/agent-core/tests/superagent_rpc.rs` |
| Desktop event source | wired and **always on**; no setting, no flag | `apps/desktop/electron/main/index.ts:92,1013,1031,1081`; `super-agent-bridge.ts` |
| What feeds the router | the app's own `turn_end`, one trigger per meaningful turn | `super-agent-bridge.ts:183-235` |
| Router model | local `qwen3-1.7b` through in-process llama.cpp FFI, rule fallback on failure | ADR 0417 amendment 2026-12-03; `sidecar.rs:3325-3347` |
| Worker turns | real kernel turns: transcript repair, tools, compaction, cancellation | `crates/agent-core/src/super_agent/runtime.rs:1-10,193-217`; `driveWorkers` defaults to true, `crates/agent-core/src/sidecar.rs:3366-3371` |
| State | in memory only; `superagent.configure` **replaces** the instance | `sidecar.rs:3217-3270`; no store reference in `super_agent/*.rs` |
| Persistence / restart | none — triggers, workers, reports, decisions are lost on restart or reconfigure | same |
| UI, settings, off switch, i18n | none — no renderer or shared reference to `superagent` | grep over `apps/desktop/src`, `packages/*/src` returns nothing |
| External intake (GitHub, chat, mail) | none | ADR 0308 removed the PR destination |
| Delivery channel (PR, IM) | none, deliberately | mapping note |
| E2E | one script exists, untracked | `scripts/e2e-superagent-bridge.mjs` (untracked) |

So the first layer of integration is already shipped: every meaningful turn ends,
a trigger is submitted, a local model decides, and a worker turn may be started.
What is missing is ownership — a switch, a way to see it, durable state, and an
input that is not the app talking to itself. That is the real subject of this plan.

`SourceKind` already names `chat`, `issue_comment`, `pull_request_review`, `ci`,
`mail`, `calendar`, `internal` (`crates/agent-core/src/super_agent/trigger.rs:45-86`), so the intake
vocabulary exists before any intake does.

## 1. What "integration" means here — three shapes, one recommendation

| Shape | What it is | Cost | Verdict |
| --- | --- | --- | --- |
| A. Duty robot | external intake + unattended branch/PR delivery, i.e. upstream's product | new trust boundary (untrusted input starts work with no operator), ADR 0308 reversal, a delivery channel, and a threat model | rejected for now |
| **B. In-app supervisor** | inputs are events *this app produces*; outputs land in the transcript, the task dock and the inbox; every dispatch stays an ordinary, interruptible, permission-checked turn | persistence, a visible work item, a policy surface | **recommended** |
| C. Remove it | drop the bridge, keep the kernel module dormant | cheapest, and honest | kept as the exit from P0 |

Why B is not a second product:

- no new trust boundary: the inputs are `turn_end`, background-job completion,
  workflow steps and scheduled automations — all produced by us;
- no delivery channel: results are reported into the session that asked, which is
  what the notification and inbox machinery already does (ADR 0107, 0187);
- session stays the unit a person sees; the work item is what the *supervisor*
  tracks, projected into surfaces that already exist (`TaskDock.tsx`, transcript
  cards) — ADR 0385 already tried a dedicated sidebar region and withdrew it.

The one thing B does adopt from the essay in full is that a **turn is not a work
item**: an item survives the turn that started it, gathers events from several
turns, and reports when it can no longer proceed. That is P2, the only structural
change in this plan.

## 2. Gaps, in the order they block value

| # | Gap | Evidence | Impact |
| --- | --- | --- | --- |
| G1 | No off switch, no visibility | no setting, no renderer reference | a background feature spends a local-model decision on every turn with nothing to show the user and no way to say no |
| G2 | No durable state | `configure` replaces the instance; nothing persists | restart, sidecar crash or a settings save silently erases triggers, workers, reports and the decision log ADR 0417 wants to train on |
| G3 | The only input is the app's own output | bridge submits on `turn_end` | the router grades its own work; the "event from outside the current loop" half of the design is absent |
| G4 | Policy is parsed but never set | `superagent_configure` reads `policy`; the bridge passes `{}` | autonomy is always the permissive default; there is no allowlist, no rule, no `record_only` |
| G5 | Watchdog never scheduled | `superagent.watchdog` exists, nothing calls it | the only module that detects a stalled worker is idle |
| G6 | Async `start`/`stop` not exposed | `superagent.asyncStart/List/Stop` exist; no tool | a long command still blocks the turn; the full-duplex half of the design is unused |
| G7 | Recall store is memory-only and fed only by triggers | `crates/agent-core/src/super_agent/recall.rs` | chain-of-recall cannot reach real transcripts, files or tickets |
| G8 | Workers share the main workspace | `TurnWorker` uses the host tool registry as-is | two items editing one checkout collide; `Task` delegation already solves this with worktrees (ADR 0329) |

## 3. Phases

Each phase is one delivery unit: it lands, is validated at its own boundary, and
can be reverted alone. Nothing later starts before the earlier phase's exit
criteria are met. Effort is engineering sessions on this checkout, not calendar
time.

### P0 — Make it owned: switch, visibility, telemetry

Effort: ~1 session.

**Shipped 2026-12-04** (ADR 0435): the `supervisor` setting (`off` default,
`observe`, `active`) replaces the always-on wiring, the kernel's trigger wire
shape and snake_case `SubmitOutcome` are read correctly for the first time, the
pump log line carries latency and router tokens, and a dispatch is announced in one
line. `scripts/e2e-superagent-bridge.mjs` is tracked and walks all three modes in a
real app. G2 below still stands: nothing is persisted, so a restart or a mode change
starts from an empty kernel.

- Setting `runtime.supervisor` = `off | observe | active`, default **off** on the
  first landing. Today's behaviour (decide on every turn, invisible) is the one
  state that cannot be defended, and turning it off is also the cheapest proof
  that the feature is removable.
- `super-agent-bridge.ts` reads the setting: `off` never configures, `observe`
  configures with `autonomy: "record_only"`, `active` is today's path.
- Settings surface in `apps/desktop/src/features/settings/agent-sections.tsx`; strings through
  `packages/i18n` in every shipped locale.
- One transcript line when a batch decides something (`dispatch 1 · ignore 2`),
  so the user can see the supervisor exists without opening a log.
- Track `scripts/e2e-superagent-bridge.mjs` and add it to the E2E index; it is
  currently the only end-to-end proof of the bridge and it is untracked.
- Log fields already exist (`super-agent pump completed`); add latency and token
  counts to that same line so P1 can measure before/after.

Acceptance: with `off`, a 10-turn session produces zero `superagent.*` calls in
the runtime log; with `observe`, decisions are logged and no worker starts; the
setting survives a restart and is honoured after a settings save.

Rollback: set the default back to `off`, or delete the bridge wiring at
`index.ts:1013,1031,1081`.

### P1 — Persist the supervisor

Effort: ~2 sessions.

**Shipped 2026-12-04** (ADR 0436): host-core stores one snapshot document per router
session (`superagent_state`, schema v39, additive + converge), the kernel exports and
restores it (`SuperAgent::snapshot` / `restore`, RPC `superagent.state`, `configure`
accepts `restore`), and main moves the document — restoring before the supervisor
becomes reachable and saving after each configure, accepted trigger and pump, with
serialised writes. A restored worker reads as `Waiting`; async tasks and in-flight
turns are not restored. Verified at the RPC boundary: a snapshot taken mid-queue
restores into a fresh supervisor, the queued event is still decidable there, and a
replay of the same trigger is `dropped` as a duplicate. **Not yet automated:** an
app-level restart E2E (kill the app with work in flight, relaunch, compare counts) —
`scripts/e2e-superagent-bridge.mjs` still walks only the three modes.

- host-core owns the storage (SQLite stays exclusive to it, AGENTS.md §4):
  tables `superagent_trigger`, `superagent_worker`, `superagent_report`,
  `superagent_decision`; schema version bump; migration; tests for upgrade from
  the current version.
- The kernel stays pure. The host injects a store port on `configure` and
  receives state back, mirroring `crates/host-core/src/session_collaboration/`
  and its ledger rather than inventing a second pattern.
- Restart recovery: rehydrate on `configure` instead of replacing the instance;
  triggers are idempotent by id (the kernel already answers `stored` /
  `duplicate` — `sidecar.rs:3272+`), so a replay cannot double-dispatch.
- ADR required: persisted supervisor state is new data ownership.

Acceptance: kill the app with two items in flight; after restart the trigger
count, worker records and last decision match the pre-kill snapshot taken by the
test, and no item is dispatched twice. `cargo test -p host-core` covers the
migration from the previous schema version.

### P2 — The work item becomes the unit (the only structural change)

Effort: ~3 sessions.

**Shipped 2026-12-04** (ADR 0437): `WorkItem` is the unit — `work_item.rs` holds the
type, the store and `derive_stage`, a pure function over the facts the supervisor
already has (upstream's seven-row table, minus `person / delivery` and
`person / answer`, which this kernel cannot produce yet). One open item per thread,
opened by the first accepted event, stopped is terminal, and a report stops describing
an item as soon as an input arrives after it. Items persist inside the existing
snapshot document, additively within format 1. Two additive RPCs —
`superagent.items` and `superagent.itemStop` — reach the renderer over two IPC
channels, and the task dock shows a section above its own lists with each item's
stage, event count and last report. Stopping an item stops its worker and releases
the thread. Verified: 13 unit tests over the table (`cargo test -p agent-core --lib
super_agent::work_item`), 3 RPC tests (two items side by side each carrying a stage
and a report; a stop that revokes the item and lets the next event open a new one; an
item surviving a restart with its report), 3 bridge tests, and the desktop typecheck.
**Not in this change:** one directory per item prepared before its first turn
(upstream §49) — that reuses the worktree machinery from ADR 0329 and needs its own
ADR; and an app-level E2E for the dock section, since Electron cannot start in the
agent context this was built in.

- Introduce a persisted work item — named `WorkItem` in code, not `Ticket` and
  not `Todo` (`todos.rs` already owns that name and the `Todo` tool contract).
- Its stage is **derived** from stored reports and inputs, not stored as an
  independent state machine: copy the seven-row table from upstream's 003 —
  `person/delivery · answer · review · blocked · failed`, `working/queued`,
  `idle` — because deriving a stage cannot drift from the facts, and a stored
  one always does.
- One directory per item, prepared once before its first turn; reuse the
  worktree machinery from ADR 0329 instead of a second isolation mechanism.
- The item is what subscribes to a thread: subsequent events on that thread reach
  the worker directly and do not pass the router again (upstream's fast path,
  and the reason their Router decision count fell 30%).
- Surfaces: `TaskDock.tsx` gains the item's stage and last report; no new
  permanent sidebar region.

Acceptance: two items started from two turns run in parallel without blocking
each other (a test with a deliberately slow shell command); each shows one card
with stage and report; stopping an item revokes its authority and its later
messages are not executed.

### P3 — Feed it the app's own events (still no external intake)

Effort: ~2 sessions.

**Partly shipped 2026-12-04** (ADR 0438). Two halves are in.

*Explainability* (the gate this phase names): `classify` returns the written rule that
allowed unsolicited work (`Classification::Accept { rule }`, `Record { reason, rule }`),
the dispatch records it on the worker (`WorkerRecord::provisional_rule`,
`WorkerView.rule`), the recorded "would have done" action carries it
(`RecordedAction.rule`), and the work item's card shows it. Proven at the RPC boundary:
a `calendar`-kind event nobody typed, on a thread covered by `internal:ci-*`, is
queued and dispatched in `rule_allowlist` mode and the worker names `internal:ci-*`;
the same event in `record_only` is recorded with its rule and starts nothing.

*The first real source*: a background command that reaches `exited` or `failed` becomes
an `internal` trigger on the session's own thread
(`apps/desktop/electron/main/supervisor-task-events.ts`), driven by the host's
`backgroundTasks.changed` notification and a diff against the last seen states, so a
command that stays in the registry is reported once. `stopped` is not a source: a
person killed it.

*The scheduled source*: a run whose turn ends `error` becomes an unaddressed
`calendar` trigger on that run's own thread (`triggerForFailedScheduledRun`), reported
from `plans.ts` after the host settles the run and carrying the schedule's title —
`scheduled.finishRun` now answers with `{ ok, task: { id, title } }` so nobody has to
quote a uuid at a person. `completed` is not news and `aborted` is a person's decision,
so neither becomes an event. Because the trigger is *not* addressed, the policy decides:
`desktop:*` covers the thread, so `active` dispatches it (worker `provisional`, rule
named) and `observe` records it — the P3 acceptance path, end to end, without a person.

*The workflow source*: `runner::execute_with_progress` reports every step boundary as
it settles (failed, completed, skipped), the `workflows.run`/`dryRun` RPC forwards each
one as a `workflows.step` notification shaped by `step_notification` (a named payload
because the listener parses exactly those fields), and main turns **a failed step** into
an unaddressed `calendar` trigger on the run's own thread — the same gate as a failed
schedule, so `active` may act and `observe` only records. Completed and skipped steps are
progress, not work.

**P3 is complete.** Watchdog verdicts became the P5 source. No app-level E2E exists for
any of it: Electron cannot start in the agent context this was built in.

### P4 — Policy surface: who may start work

Effort: ~1.5 sessions.

**Shipped 2026-12-04** (ADR 0439). Settings → Agent behavior → Supervisor now carries
the policy, not just the mode: the rule list (one per line, `desktop:*` default), the
people whose requests count, and the worker ceiling (1–64, clamped in shared, in the
RPC and in the kernel). The kernel keeps the policy as live state behind its own mutex
(`SuperAgent::set_policy`), and `superagent.policy` updates it **in place** — replacing
the instance would have dropped the workers the change is supposed to leave alone. Main
picks the path: a mode change still reconfigures, a policy change on a live supervisor
takes the update. Revalidation on resume is the new behaviour: an unaddressed
environment event is refused (`RULE_REVOKED`) when no written rule covers its thread
any more, while an addressed event and the kernel's own `internal` traffic always pass.
Proven at the RPC boundary: tighten the rules while an item runs — the item keeps
running, finishes normally, and the next unaddressed event on that thread is refused;
a mode switch to `off` still tears the supervisor down.

- Settings → Supervisor: autonomy, `maxWorkers` (1–64, already clamped in
  `sidecar.rs:3260`), the rule list as text, and the allowed actors per source.
- Rules are prompt text plus an id, not a schema (upstream's choice, and the
  reason their policy fits a team that only edits words): the id is what the
  decision records.
- A policy change does not kill in-flight items. It is recorded and delivered to
  the workers it bears on; a stricter policy revokes authority only at
  revalidation on resume. This is a behavioural rule worth copying verbatim,
  because the alternative — cancelling work mid-flight — leaves half-finished
  state on disk.

Acceptance: weakening a rule while an item runs leaves the item running; after
the item ends, a later message that would resume it is refused when the rule no
longer covers it.

### P5 — Watchdog on a clock

Effort: ~1 session.

**Shipped 2026-12-04** (ADR 0440). The scan rides the app's existing 30-second poll (the
one that dispatches due schedules and runs the curator), so there is one clock and it
survives a kernel restart. `supervisorWatchdog` (default on, resolved in shared) is a
scheduler decision in main: with it off no scan happens at all, which is exactly the
behaviour the app had before this phase. Every applied verdict now lands in the
router's inbox as a notice (`workerId` = `watchdog:<worker>`, one sentence naming the
worker, the kind and the reason) and in the recall chain — a supervision verdict no
longer exists only as a return value. Notices deliberately do not move the thread's
status: the thread's work did not change, the supervision did. The bridge also refuses
to overlap passes. Verified: an RPC test where a failed worker produces one `recover`
intervention, `notices: 1`, and a readable notice in the supervisor state; three bridge
tests (no tick when the supervisor is off, none when the setting is off, no stacking of
overlapping passes); the stall window itself was already covered by the watchdog's unit
test.

- Schedule `superagent.watchdog` from the existing host-side clock (scheduled
  automations) rather than a timer inside the kernel, so it survives a kernel
  restart and is visible in the same place as other scheduled work.
- Verdicts become notices (inbox + transcript), never a silent kill. Upstream's
  watchdog reports; a person or the router acts.

Acceptance: a worker deliberately stuck in a loop is named within the configured
window; with the watchdog disabled the app behaves exactly as before.

### P6 — Full-duplex tools

Effort: ~1.5 sessions.

- Expose `superagent.asyncStart/List/Stop` as one tool (`TaskAsync`) in the
  kernel's tool registry, so a long command can be handed to the background and
  the turn keeps answering. Move-to-background already exists for subagents
  (`background-job-tools.ts`); this is the kernel-side equivalent, not a second
  job system.
- Completion arrives as an `internal` trigger (P3), not as a blocking result.

Acceptance: a 60-second command no longer blocks the next user message in the
same session; its completion reaches the session as an event; `Stop` cancels it
and the transcript says so.

### P7 — Deferred: external sources and delivery

Not in this plan's delivery scope. Recorded so nobody assumes it is free:

- an external source is untrusted input that starts work with no operator
  present; it needs its own threat model, a security spec under
  `docs/spec/05-security/`, and an explicit revisit of ADR 0308;
- a delivery channel (PR, IM) is a second product decision, not a phase.

## 4. Metrics and gates

| Metric | How measured | Gate |
| --- | --- | --- |
| Extra cost per turn | router input/output tokens on the `super-agent pump completed` line, summed over 20 turns | P0 records the baseline; P3 must not exceed baseline by more than the added dispatches explain |
| Router latency | pump wall time, p50/p95 over 20 turns | p95 under the turn's own p95, or the router is the new bottleneck |
| Dispatch precision | decisions minus items the user had to stop, per week of dogfooding | ≥ 80% of dispatches survive untouched |
| Visibility | items with a stage and a report / items started | 100% — an item with no visible stage is a P2 defect |
| Restart recovery | items recovered / items in flight at kill | 100%, no double dispatch |
| Removability | behaviour with the setting `off` | identical to pre-P0, proven by the P0 E2E |

## 5. Compatibility, migration, and repo rules

- SQLite is host-core's. No renderer access, no second store (AGENTS.md §4).
- Schema change ships with a migration and a version bump (§10), and a test that
  upgrades a database created by the current build.
- New RPC methods are additive; the 13 `superagent.*` methods already exist, so
  this plan adds no protocol break. Anything that would break one needs an ADR.
- Every user-visible string goes through i18n; any shortcut through the
  keybinding registry.
- Runtime temp files under `<dataDir>/tmp` (`runtime_tmp` / `runtimeTmpDir`),
  never the OS temp directory.
- Shipped behaviour changes bump the JS version and add a release note (§19);
  this document alone does not.

## 6. Test plan by phase

| Phase | Lowest level that fails on regression | Also required |
| --- | --- | --- |
| P0 | setting → bridge behaviour (unit, `super-agent-bridge.test.ts` does not exist yet — add it) | E2E: `off` produces no `superagent.*` call in a real app |
| P1 | migration + store round-trip (`cargo test -p host-core`) | RPC contract test; restart E2E |
| P2 | item stage derivation (pure function, unit) | two-item concurrency test; stop/revoke test |
| P3 | rule-first admission (unit: rules decide, model only refines) | one real scheduled-automation E2E |
| P4 | policy change does not cancel in-flight work (integration) | resume refusal after weakening |
| P5 | watchdog verdict → notice (unit) | disabled watchdog changes nothing (E2E) |
| P6 | tool contract + cancellation (contract test) | 60-second command E2E |

`pnpm build:js`, `pnpm --filter @pi-workspace/desktop typecheck`, `pnpm lint`,
`pnpm -r --if-present test`, `cargo fmt --check`, `cargo test -p host-core
--locked`, `cargo clippy -p host-core --all-targets` plus the crate touched.
`verify:ui:*` only when asked.

## 7. Decisions needed before P0 starts

1. **Shape**: A (duty robot) / **B (in-app supervisor, recommended)** / C (remove
   the bridge). Recommend B — it keeps the workbench promise and is the only shape
   whose inputs we already own.
2. **Default at P0**: **off (recommended)** / observe / active. Recommend `off`
   first: the current state is on-by-default, invisible and unpersisted, which is
   the one combination that cannot be defended to a user.
3. **Owner of persisted state**: **host-core SQLite (recommended)** /
   kernel-local file. Recommend host-core; a kernel-side file would be a second
   store and a second migration path.
4. **Name and surface of the work item**: **`WorkItem` in `TaskDock` +
   transcript (recommended)** / `Ticket` / a new sidebar region. Recommend the
   first: `Todo` is taken, `Ticket` reads as an issue tracker, and a new sidebar
   region is the shape ADR 0385 already withdrew.
5. **External intake**: **later, behind a threat model (recommended)** / now.
6. **Router model**: **keep the local small model with rule fallback
   (recommended)** / route the router to the session model. Recommend keeping it:
   ADR 0417 shipped it, and the measured first-request cost (~37.8 s with model
   load) is a startup property, not a per-decision one.

## 8. Deliberately not ported

| Upstream idea | Why not |
| --- | --- |
| Compute / state / environment separation (cloud loop + device daemon) | this process already is the compute side, its state is host-core's SQLite, and the environment is the host tool bridge; a worker here is "isolated context + own stop button", not "another machine" |
| Sharding the router into several sessions | one router session is enough for one person's desktop; sharding trades the global continuity that is the point |
| A2A between instances | no second instance exists |
| Branch + PR delivery | ADR 0308 removed the PR destination; adding it back is a product decision, not a phase |
| Feishu / mail / chat intake | no such channel in this product; `mail`/`calendar` source kinds stay unused until one is |
| Chain-of-recall over the whole history | P2/P3 cover the useful part (events and reports by id); full-history recall is a memory-layer question that ADRs 0234/0371/0426 already answer differently |
