# Design: concurrent sessions see each other's file occupancy through a host-owned lease registry and the collaboration projection

Status: designed (2026-11-30). Phases 1 and 2 are implementable now; phase 3 is
deferred (see §6).

## 1. The problem

Several agent sessions run concurrently in one project. Each works on a different
task, but they modify the same files. Today nothing tells a session what another
session is doing to a given file: overlap only surfaces later, as a worktree merge
conflict at settle time.

## 2. What already exists

| fact | where |
| --- | --- |
| sessions get isolated git worktrees; a `WorktreeStatus` enum with a `Conflict` variant records per-worktree state | `docs/adr/0329-session-worktree-isolation.md`, `crates/host-core/src/session_worktrees/registry.rs:17` (variant at `:20`) |
| merge / remove / orphan cleanup, and startup reconciliation | `crates/host-core/src/session_worktrees/lifecycle.rs` (`cleanup_orphans` at `:871`, `reconcile` at `:893`) |
| mutating git operations are serialised per repository | `crates/host-core/src/session_worktrees/repo_lock.rs:13` |
| sessions can send each other messages | `docs/adr/0239-session-collaboration-messages.md` |
| independent session discovery and the navigable collaboration projection | `docs/adr/0240-independent-session-discovery-and-navigable-projections.md`, code at `crates/host-core/src/session_collaboration/projections.rs`, shared types at `packages/shared/src/session-collaboration.ts` (e.g. `SessionCollaborationSummary` at `:38`) |
| the renderer's hover card **polls** the projection, and a separate `IPC.event.sessionsChanged` push refreshes the session list (the card itself is not wired to it) | `apps/desktop/src/features/sessions/session-collaboration-reader.ts` (`observeSessionCollaboration` at `:15`; serial re-read loop with `REFRESH_MS = 4_000` visible / `IDLE_MS = 10_000` hidden at `:4-5`), `apps/desktop/src/features/sessions/SessionHoverCard.tsx` (`:20`); the push arrives over `IPC.event.sessionsChanged` and is consumed by the app shell for a full session-list refresh (`apps/desktop/src/lib/api.ts:2497`, `apps/desktop/src/features/app/useAppShellRuntime.tsx:851`) |
| per-repo file budget already detects cross-session overlap per turn, in memory | `crates/host-core/src/tool_budget.rs` (`begin_file_call` at `:496`, `abandon_file_call` at `:489`, `snapshot` at `:668`), called from `crates/host-core/src/rpc/mod.rs:4453`, covered by `crates/host-core/src/tool_budget/file_tests.rs:367` (`cross_session_aliases_conflict_but_independent_read_and_write_overlap`) |
| host-owned file identity: aliases and symlinks resolve to one identity | `crates/host-core/src/file_resources.rs` (`FileResources::resolve` at `:54`) |

## 3. The gap

The overlap detection in `tool_budget` is per-turn and in-memory. Nothing persists
"session A is writing file F" across turns, nothing broadcasts it to the other
sessions, and no session is ever told that the file it is about to touch is
contended.

## 4. Phase 1 — occupancy registry in host-core (persisted lease)

A new host-core table records `(file identity, session id, state, lease expiry)`.
A session claims a row on write intent and releases it on completion or abort.
The lease is short and carries an expiry so a crashed session self-heals.

**Migration.** The highest schema version currently handled in the migration
`match` is `35` (`crates/host-core/src/db.rs:10`, `SCHEMA_VERSION: i64 = 35`; the
`match` arm `SCHEMA_VERSION => {}` is at
`crates/host-core/src/db/repositories.rs:256`). This work adds **schema v36**:
bump the constant to `35 + 1 = 36` and add a new migration arm in that `match`
that calls `migrate_v35_to_v36(&conn, path)?` (plus the usual catch-up arms for
lower live versions), following the `migrate_v34_to_v35` naming used at
`crates/host-core/src/db.rs:60`. The migration body lives in a
new file **`crates/host-core/src/db/session_file_occupancy_migration.rs`**,
mirroring the existing **`crates/host-core/src/db/worktree_migration.rs`**
(same `use super::{create_migration_backup, Connection, Context, Path, Result};`
+ `rusqlite::Transaction` shape, same `create_migration_backup` + commit pattern).
Add `mod session_file_occupancy_migration;` to `crates/host-core/src/db.rs:35`
(declared alongside `worktree_migration`) and a `pub(crate) use` re-export next
to the existing `migrate_v34_to_v35` re-export at `:60`. **Integration note:** a sibling session has an uncommitted change to
the migration *entry point* in `repositories.rs` (a lock acquire) plus a new
`mod` declaration in `db.rs`. Our work overlaps **only** in adding one new file
under `crates/host-core/src/db/` and one new `match` arm; insert the new arm
without disturbing the in-flight lock work.

**Sweeper hook.** The expired-lease sweeper is invoked from host startup, right
where worktree orphan cleanup already runs: `tokio::spawn(session_worktrees::lifecycle::reconcile(...))`
at `crates/host-core/src/main.rs:123`, where `reconcile` (`:893`) calls
`cleanup_orphans` (`:928`, fn at `:871`). Add the occupancy sweep as a parallel
startup step beside that spawn, reusing the same "delete rows past their expiry"
semantics.

**Table schema (v36).**

```sql
CREATE TABLE session_file_occupancy (
  id            TEXT PRIMARY KEY,                 -- new_id(), like other db.rs ids
  file_dev      INTEGER NOT NULL,                 -- FileId.0: device id
  file_ino      INTEGER NOT NULL,                 -- FileId.1: inode / file id
  display_path  TEXT    NOT NULL,                 -- UI label only; never an identity
  project_path  TEXT    NOT NULL,                 -- workspace root, like other tables
  session_id    TEXT,                             -- ON DELETE SET NULL (owner may vanish)
  state         TEXT    NOT NULL,                 -- 'editing' | 'reading'
  claimed_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_occupancy_identity
  ON session_file_occupancy (file_dev, file_ino);
CREATE INDEX idx_occupancy_session
  ON session_file_occupancy (session_id);
CREATE INDEX idx_occupancy_expiry
  ON session_file_occupancy (expires_at_ms);
```

The two-column `(file_dev, file_ino)` pair is the occupancy identity;
`display_path` is denormalised purely for rendering.

- Layer: host-core. On disk: one new table next to the session-collaboration
  schema; on the wire: nothing yet.
- The row key uses the host-owned file identity from
  `crates/host-core/src/file_resources.rs`. `FileResources::resolve` (`:54`)
  returns an **opaque handle** `Arc<FileResources>` — not a canonical `PathBuf`.
  Its internal identity is the private `FileId(u64, u128)` (device id + inode
  on Unix, volume serial + file id on Windows, `:12,146,171`), which is
  `#[derive(PartialEq, Eq)]` and not `Serialize`. The table therefore stores
  **both**: the opaque identity as a two-column key (`file_dev` + `file_ino`,
  `INTEGER NOT NULL`) for collision correctness, and a `display_path`
  (`TEXT NOT NULL`) for the UI to render "session B is editing `x.rs`". The
  display path is never used for equality; it is a label only.
- **It is a claim/lease registry, not a lock.** Non-goal stated up front:
  occupancy must never make a session fail to write. It informs; the existing
  worktree isolation and merge conflict detection remain the things that actually
  protect correctness. An occupancy registry that can block is a deadlock source —
  a session holding its lease while waiting on another's is exactly the failure the
  lease was supposed to prevent.
- Acceptance: a unit test where two sessions claim the same canonical path through
  a symlink alias and land on one row; and a test where an expired lease is
  reclaimed by the sweeper.

## 5. Phase 2 — presence on the collaboration projection

Extend the ADR 0240 projection with each session's currently-claimed files, so the
sidebar and the hover card can show "session B is editing `x.rs`".

- Layer: the projection in `crates/host-core/src/session_collaboration/projections.rs`
  plus a field on the shared types in `packages/shared/src/session-collaboration.ts`.
  **Delivery: extend the existing poll, not a new push.** The hover card does not
  subscribe to anything — `observeSessionCollaboration`
  (`apps/desktop/src/features/sessions/session-collaboration-reader.ts:15`) polls
  `api.getSessionCollaboration` (`apps/desktop/src/lib/api.ts:966`) on a timer
  (`REFRESH_MS = 4_000` visible /
  `IDLE_MS = 10_000` hidden, `:4-5`). `IPC.event.sessionsChanged` is consumed by
  the app shell (`apps/desktop/src/features/app/useAppShellRuntime.tsx:851`) to
  refresh the session *list*, not to refresh the card. **Decision: add the
  `fileOccupancy` field to the polled summary and let the card render it on its
  existing refresh cadence.** We deliberately do not add a push channel: the
  occupancy detail is low-frequency status already served by a 4s poll, and a new
  event would duplicate a delivery path the card never reads today.
- Worktree merge conflicts also surface as a cross-session signal: when a settle
  leaves a worktree in the `Conflict` state (`WorktreeStatus::Conflict`,
  `crates/host-core/src/session_worktrees/registry.rs:20`; set at
  `crates/host-core/src/session_worktrees/lifecycle.rs:592`), the other session
  that touched those paths should see it in the projection. Reuse the existing
  conflict state; do not add a second conflict notion.
- Acceptance: with two sessions, the second session's hover card lists the first
  session's claimed files; killing the first session mid-write removes its claims
  within the lease window.

## 6. Phase 3 (deferred) — write-time advice

When a session is about to edit a file another live session holds, the tool path
returns an advisory note ("session B is editing this file") rather than a refusal.

Deferred, not dropped: it changes the tool result shape and needs its own decision
about where the note is attached and how the model is expected to react to it.
Whatever it becomes, it must never turn into a hard block — a refusal here is the
deadlock source §4 rules out, repackaged.

## 7. Prior art — what we are NOT copying

- **git worktree isolation** is the primary safety mechanism and we already have it
  (ADR 0329). Occupancy adds awareness on top; it does not replace it.
- **Blocking advisory locks** are wrong here: a crashed or paused session would
  hold the lock and every other session on that file would stall. The lease/expiry
  shape avoids this precisely so nothing can be held indefinitely.
- **CRDT/OT merge** is wrong for this product: the model writes whole files and
  whole edits through tools, not character streams; there is no merge basis worth
  merging, and the worktree conflict path already handles what lands in git.

## 8. Non-goals

- No cross-session shared scratchpad in this change.
- No CRDT or operational transform.
- No blocking locks of any kind.
- No change to worktree isolation semantics: ADR 0329 stays as-is; occupancy rows
  are read by humans and models, never enforced by the write path.
