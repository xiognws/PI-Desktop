# ADR 0414 — Rewind is a host-owned truncation, not a kernel state swap

## Status

Accepted (2026-11-30).

## Context

The kernel already kept a checkpoint at the start of every turn: a snapshot of
the transcript, labelled `turn start`, capped at 32 entries, with `agent.checkpoints`
and `agent.rewind` listening behind them. Nothing reached the renderer — no IPC
channel, no proxy allowlist entry, no UI — so the capability existed only as code
that tests exercised.

Wiring it up raised the question that decides the design: which side owns the
history a rewind produces. The kernel holds one in memory (`Transcript`) and
host-core holds the durable one (`session.get` rows, the session journal). They
agree because `restore` keeps the host's row ids when it rebuilds a kernel
transcript, but they are two copies, and a rewind can only be correct for both
sides if one of them is derived from the other.

Two shapes were available, and they differ in what happens after the first
rewind:

- Kernel-first (`agent.rewind` installs the snapshot, host truncates to match)
  keeps the remaining checkpoint list, so a second rewind still works. It also
  leaves two independently edited copies, and a compaction or an ageing pass
  between the two writes is enough to make them disagree.
- Host-first (host truncates, kernel drops its session and re-reads) makes the
  durable record the only source. It loses the in-memory checkpoint list with
  the session, so the user gets one rewind per kernel lifetime.

The regenerate path (`truncateFrom` + `agent.disposeSession` in the prompt
handler) already establishes the second shape for "the history changed": any
mutation of the past disposes the kernel session so the next prompt restores
what host-core actually has. A rewind is that same operation with a snapshot
chosen by the user instead of a message they clicked.

## Decision

A rewind is a host-owned truncation.

1. The kernel answers `agent.checkpoints` with what a picker needs: id, label,
   time, message count, and **the id of the snapshot's last message**. The id is
   the one thing that still names the same message after a restore; a count
   would assume the two lists never drift, and the drift is what compaction and
   ageing create.
2. `pi-desktop/agent/rewind` resolves the checkpoint through the sidecar, cuts
   the durable record with `session.truncateFrom({ truncateBefore })`, then
   disposes the kernel session so the next prompt restores the cut prefix.
3. The cut itself is a pure function (`electron/main/rewind-cut.ts`). A
   checkpoint whose last row is gone is refused with `NOT_FOUND` instead of
   being rounded to a nearby index; a snapshot of an empty transcript keeps
   nothing, which is the first turn of a conversation.
4. A running turn is refused (`AGENT_BUSY`). The kernel refuses the same case,
   and the renderer disables the confirm button while a turn is live.
5. Rewinding restores the **conversation**. Files are not reverted: `review`
   rollback stays the way to undo code, and the picker says so.

## Alternatives

- **Keep the kernel-first path and the checkpoint list.** Rejected: two copies
  that must be edited in one step, with a compaction able to land between them,
  and no way to tell afterwards which one the next prompt will use.
- **Persist checkpoints in host-core so they survive a restart.** Rejected for
  this change: it is a schema migration and a new durable table for a feature
  whose first version must first prove it is used. It stays available later
  without changing the contract the renderer sees — the picker reads a list and
  posts an id.
- **Implement rewind as "delete messages from the transcript UI".** Rejected:
  it would leave the kernel's in-memory transcript untouched, so the next prompt
  would still carry the rewound turns — the failure mode this ADR exists to
  avoid.

## Consequences

- A rewind is a kernel-lifetime operation: after a restart the list is empty and
  the picker says so. Persisting the points is a follow-up, not a shape change.
- `agent.rewind` stays in the kernel for clients that hold their own transcript
  (the remote host path); it now forgets the points it made unreachable, so a
  second rewind cannot install rows the host has dropped.
- One rewind action costs one `session.truncateFrom` and one session disposal.
  The next prompt pays the restore it would have paid after any restart.
- The command registry grows to seven first-party entries, which is the contract
  `04-ux/04-builtin-commands.md` states and `test/builtin-commands.test.mjs`
  pins.
