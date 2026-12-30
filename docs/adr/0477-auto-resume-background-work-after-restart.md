# ADR 0477 — auto-resume background work interrupted by a host restart

- Status: Accepted
- Date: 2026-12-27
- Related: [Session state machine §4](../spec/03-runtime/10-session-state-machine.md), [Data storage](../spec/03-runtime/04-data-storage.md), [Background tasks](../spec/03-runtime/07-process-model.md)

## Context

The restart contract was "never replay work": every startup sweep settled
running turns as interrupted, and nothing else survived a host stop. That
contract produced a blind spot the session-state-machine spec's own rules
require us to close: background tasks and subagent delegations died with the
host process without any closing evidence.

- A background task (dev server, build, watcher) left its session with no
  report at all — the launching turn had completed, and the in-memory
  registry vanished with the process.
- A subagent delegation left its Task tool row in the transcript with
  `status: "running"` forever, because the desktop's live sidecar-exit
  recovery (`subagent-recovery.ts`) only runs while the desktop process is up;
  a full app quit skipped it (`isQuitting()`), and the next start began with
  an empty delegation registry.

Users read this as silent data loss. Two intents conflict: not replaying
model work automatically (a user-data safety rule worth keeping), and not
losing the record of work that was in flight (an observability rule). Full
auto-replay of model turns stays out of scope — a replayed turn duplicates
agent work with no way to bound it.

## Decision

Restart settlement is split by work type.

- **Never replayed:** model turns and plan approvals. A restarted model turn
  settles as interrupted; plan approvals are user consent and are never
  auto-approved. Unchanged from the existing boot sweeps.
- **Settled durably, resumed opt-out:** background tasks and subagent
  delegations.

For the second group, host-core performs a restart recovery sweep on every
start, after the regular boot maintenance:

1. `background_task_resume` records the launch spec of every background task
   at spawn and drops it at terminal state, so surviving rows are exactly the
   tasks still running at shutdown. Each one gets an unread notification.
2. Task tool rows still `running` in any session transcript are repaired to a
   terminal state (`status: "failed"`, `SUBAGENT_RUNTIME_INTERRUPTED`), the
   same shape the live sidecar-exit recovery produces, plus an unread
   notification. The row is recorded in `subagent_task_restart`.
3. The desktop consumes both pending lists after the backends are ready. With
   `backgroundJobAutoResumeEnabled` (default **on**):
   - background tasks are re-spawned by the host from the recorded launch
     spec; a continuation against the original turn re-attaches when the
     permission ceiling and session mode allow;
   - one continuation turn per session re-runs the interrupted delegations
     through the Task tool with the original brief.

Every repaired row and every re-spawn is visible: unread notifications, a
repaired transcript, the resumed task in the running-tasks bar, and a report
when it finishes. `settings.get("app")` is the single authority for the
toggle; the desktop also consults it to skip the resume turns.

### Ownership and failure behavior

- Host-core owns settlement and the pending tables (it owns transcripts,
  notifications, and the task registry). The desktop owns the resume turn
  orchestration.
- Both sweeps are idempotent: notifications dedupe on synthetic turn ids
  (`restart:<task-id>` / `restart:<tool-call-id>`), and the transcript repair
  only touches rows that are still `running`. A crash during recovery re-runs
  it on the next boot.
- Restart candidates live in tables, not memory: a resume refused by a busy
  session retries on the next boot instead of dropping the work. Candidates
  for deleted sessions are dropped.
- The re-spawned task is a new task (new id, new row): a crash between
  clearing an old intent and spawning the replacement loses that one resume
  but never duplicates a command run.

## Consequences

- The "restart does not replay work" acceptance in the session-state-machine
  spec narrows to model turns and plan approvals; background work gains a
  documented settle-and-resume path.
- Arbitrary commands recorded in `background_task_resume` re-run unattended
  after a restart when the setting is on. This is the user's choice, surfaced
  by the toggle and by per-item notifications; the setting defaults to on
  because silent loss was the reported defect.
- The delegation resume re-enters the session through normal turn admission,
  so permission modes, circuit breakers, and per-session turn limits apply
  unchanged.
