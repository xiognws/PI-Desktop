# ADR 0425 — Concurrent sessions see file occupancy through a host-owned lease registry

- **Status:** Accepted
- **Date:** 2026-11-30
- **Supersedes:** —
- **Related:** ADR 0329 (worktree isolation), ADR 0240 (independent session discovery and navigable projections)

## Context

Several sessions of one project run concurrently and modify the same files.
Nothing persists who is touching a file across turns: the per-repo file budget
(`crates/host-core/src/tool_budget.rs`) already detects cross-session overlap,
but it is per-turn and in-memory, so a claim made in one turn is gone by the next,
and no other session is ever told that a file it is about to touch is contended.
Overlap surfaces only later, as a worktree merge conflict at settle time.

## Decision

host-core keeps a persisted, self-expiring claim/lease registry
(`session_file_occupancy`, schema v36). A row is
`(file identity, session, state, lease expiry)` with state `editing` or
`reading`. A session claims a row on write intent and releases it on
completion or abort; a startup sweep removes expired rows beside the worktree
reconcile.

The row keys on the host-owned opaque file identity — `FileId(u64, u128)`,
device id plus inode from `crates/host-core/src/file_resources.rs` — plus a
`display_path` that is a UI label only, never an identity.

The registry is surfaced read-only. A claim never blocks a write and never
fails: it reports which other sessions contend for the same file, and that is
all it does.

## Rejected alternatives

- **A blocking advisory lock.** Rejected — a deadlock source: a crashed or
  paused session would hold the lock and every other session on that file would
  stall. A session must never be unable to write.
- **Keying on path strings.** Rejected — aliases and symlinks would split one
  file into several rows; the host-owned file identity collapses them.
- **CRDT/OT live co-editing of one file.** Rejected — wrong tool for coding
  agents: the model writes whole files through tools, not character streams,
  and there is no merge basis worth merging.
- **A shared cross-session scratchpad.** Out of scope of this ADR.
- **Git worktree isolation as the primary safety.** Kept — ADR 0329 stays
  authoritative; merge-conflict detection remains the actual correctness
  guard. This ADR adds observability only.

## Consequences

- Sessions (and their models) can be told which other sessions hold a file,
  which stays true across turns and across a restart.
- What stays deliberately out of reach: the registry never decides whether a
  write happens. Worktree isolation and merge-conflict detection are unchanged
  and remain the correctness guards; the rows are read by humans and models,
  never enforced by the write path.
- Operationally the registry is advisory: a stale row is harmless within its
  lease window, and the startup sweep removes it once the lease expires. A
  crashed session self-heals without any operator action.
- Phases 1 and 2 landed: schema v36 migration, the `session_file_occupancy`
  module (`claim` / `release_session` / `list_for_session` / `sweep_expired`),
  the startup sweep, the `fileOccupancy` projection on the ADR 0240
  collaboration summary, and 7 passing registry tests. Phase 3 landed as a
  write-time advisory: when a write lands on a file another live session
  holds, the tool result carries a short note naming that session
  (`session_file_occupancy::advisory_note`). The note is never a gate — the
  write still happens, and reads are unaffected.

## Related

- ADR 0329 — Isolate parallel sessions of one project in git worktrees
- ADR 0240 — Independent session discovery and navigable collaboration projections
