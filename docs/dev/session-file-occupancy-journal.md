# Session file occupancy — running journal

Append-only. One entry per working session: what was decided, what was measured,
what is next. Newest at the bottom. Keep entries short; put reasoning in the
design doc (`session-file-occupancy-design.md`), not here.

---

## 2026-11-30 — design written: claim/lease registry, then presence on the projection

**Why this file exists.** Several sessions edit the same files in one project and
nothing tells a session what another is doing to a file. This is the running log
for that change; the decisions live in `docs/dev/session-file-occupancy-design.md`.

**What was verified in code today** (not assumed):

| fact | where |
| --- | --- |
| `WorktreeStatus` enum has a `Conflict` variant | `crates/host-core/src/session_worktrees/registry.rs:17,20` |
| orphan cleanup and startup reconciliation already exist to mirror | `crates/host-core/src/session_worktrees/lifecycle.rs:871,893` |
| mutating git is serialised per repo | `crates/host-core/src/session_worktrees/repo_lock.rs:13` |
| cross-session file overlap is already detected, per turn, in memory | `crates/host-core/src/tool_budget.rs:496,489,668`; called from `crates/host-core/src/rpc/mod.rs:4453`; test at `crates/host-core/src/tool_budget/file_tests.rs:367` |
| host-owned file identity resolves aliases/symlinks | `crates/host-core/src/file_resources.rs:54` |
| the projection summary accessor, the `sessionsChanged` push, and the hover-card poll loop all exist | `crates/host-core/src/session_collaboration/projections.rs:168` (`summary` accessor); `apps/desktop/src/lib/api.ts:2497`; `apps/desktop/src/features/sessions/session-collaboration-reader.ts:15` |

**Corrections from the 2026-11-30 entry (reviewer findings):**
- **Renderer push → poll.** The original text claimed the hover card re-reads on a
  `sessionsChanged` push. Wrong: `observeSessionCollaboration`
  (`session-collaboration-reader.ts:15`) is a **poll** — `REFRESH_MS = 4_000`
  visible / `IDLE_MS = 10_000` hidden (`:4-5`). `IPC.event.sessionsChanged` is
  consumed by the app shell (`useAppShellRuntime.tsx:851`) for a session-*list*
  refresh, not by the card. Phase 2 therefore **extends the polled payload**
  (adds `fileOccupancy` to `sessionCollaborationSummary`); it does **not** add a
  new push channel.
- **File identity is opaque, not a canonical path.** `FileResources::resolve`
  (`file_resources.rs:54`) returns `Arc<FileResources>` — an opaque handle. The
  internal identity is the private, non-`Serialize` `FileId(u64, u128)`
  (`:12,146,171`). The phase-1 table keys on the opaque identity as
  `(file_dev, file_ino)` **and** stores a `display_path` for the UI.
- **Schema version / sweeper hook were unspecified.** Highest schema version is
  **35** (`crates/host-core/src/db.rs:10`; match arm at
  `repositories.rs:256`); this work is **v36** in a new file
  `crates/host-core/src/db/session_file_occupancy_migration.rs` (mirrors
  `worktree_migration.rs`). The expired-lease sweeper is hooked in from host
  startup at `crates/host-core/src/main.rs:123` (alongside the worktree
  `reconcile` spawn).
- **`projections.rs` summary accessor** is at `:168`, not `:142` (which is the
  `result` accessor).
- **Integration note (parallel work).** A sibling session has an uncommitted
  change to the migration entry point in `repositories.rs` (a lock acquire) plus
  a `mod` declaration in `db.rs`. The occupancy table adds only one new file
  under `crates/host-core/src/db/` and one new `match` arm — insert the new arm
  without disturbing the in-flight lock work.

**Decisions:**
1. Phase 1: a host-core occupancy table `(repo, canonical path, session, state,
   lease expiry)`; claim on write intent, release on completion/abort, startup
   sweeper for expired rows. Claim/lease registry, **not** a lock — occupancy must
   never make a write fail.
2. Phase 2: claimed files join the ADR 0240 collaboration projection by
   extending the polled `sessionCollaborationSummary` payload with a
   `fileOccupancy` field (the card polls, it does not subscribe); worktree
   `Conflict` state also surfaced as a cross-session signal, no second conflict
   notion.
3. Phase 3 (write-time advisory note in the tool result) is deferred; it must
   never become a hard block.

**Next:** implement phase 1 with the two acceptance tests (alias collapse to one
row; expired lease reclaimed). Then phase 2, with the two-session hover-card check.
The ADR for this change is a separate later step and is not filed yet.

---

## 2026-11-30 — ADR accepted

Phase 1 landed with 7 passing tests (schema v36 migration, the
`session_file_occupancy` module, and the startup sweep; see the entry above).
The decision is recorded in ADR 0425
(`docs/adr/0425-session-file-occupancy-lease.md`) and registered in the ADR
index. The intended "0416" number was already taken by the side-questions ADR,
so the next free number on disk was used. Phases 2 and 3 remain unbuilt.
