# Task: session restart recovery for background tasks and subagents

Status: DONE — merged into local main as 65f9adba8 (merge of
feat/session-restart-auto-resume, task commit 6c15834b4). Merged-main
validation: host-core restart_recovery 4/4, desktop restart-recovery 7/7.
Worktree and branch removed after validation. Summary mirrors
docs/adr/0477-auto-resume-background-work-after-restart.md (now on main).

## Question

When the previous app session ended with background tasks (background bash) or
subagent delegations still running, does the next client start fully restore
them? The user framed this as a problem to fix.

## Investigated current behavior (2026-12-27)

Authoritative spec: `docs/spec/03-runtime/10-session-state-machine.md`
(§3 rule 9, §4 startup recovery, acceptance 12: "restart does not replay
pending, queued, or running work").

| Object | What happens on next start |
| --- | --- |
| Running turn | `turns.status running → aborted`, unread `INTERRUPTED_TURN` notification; host `boot_maintenance()` runs on every DB open (`crates/host-core/src/db/migrations.rs`) |
| In-flight streamed reply | checkpoint recovered or dropped; never replayed (`recover_inflight_messages`, `crates/host-core/src/sessions.rs:3317`) |
| Plan queue / approvals | pending/queued/running → interrupted |
| Subagent delegation, sidecar exit while app runs | desktop synthesizes an "interrupted" delivery + failed settlement + diagnostic report (`apps/desktop/electron/main/runtime/subagent-recovery.ts`, driven by `subagent-continuations.ts exited()`) |
| Subagent delegation, whole app quit then restart | `exited()` early-returns when `isQuitting()`; after restart the coordinator starts empty, so **no synthetic interrupted delivery is appended** — only the host-side `task_runs → aborted` row remains (`crates/host-core/src/db/migrations.rs:86`) |
| Background bash task | in-memory `BackgroundTaskRegistry` (`crates/host-core/src/state.rs`); killed on shutdown, no persistence, no phantom rows; only the turn-level interrupted notification remains |

## Gaps found

- Gap A (consistency): the synthetic "interrupted" report for a delegation is
  only written in the live sidecar-exit path. Quit-then-restart leaves the
  delegation settled to `aborted` in the host DB with no closing report in the
  transcript.
- Gap B (product expectation): nothing is auto-resumed after restart. This is
  the designed behavior (never replay work), but the user may expect full
  restoration. Auto-resume would contradict acceptance 12 and require a spec
  change + ADR. Manual re-run of interrupted work is the middle ground.

## Options (pending user choice)

1. Keep no-replay; close Gap A so every interrupted delegation gets a closing
   report after restart; optionally add a manual one-click re-run for
   interrupted delegations/background tasks.
2. Auto-resume interrupted work on start (spec change + ADR; heavier, risky:
   side effects, duplicated work, user-data safety).
3. Answer-only: confirm designed behavior, no code change.

## Status

- [x] Orient on specs
- [x] Trace host boot settlement
- [x] Trace desktop subagent recovery
- [x] Trace background task lifecycle
- [ ] Clarify goal with user
- [ ] Design + approval
- [ ] Implementation
