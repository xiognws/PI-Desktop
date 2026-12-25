# ADR 0476 — the previous product line's database file is adopted on first open

- **Status:** Accepted
- **Date:** 2026-12-25
- **Related:** extends the storage-identity rule in `data-paths.ts` (storage names are not branding); amends `docs/spec/03-runtime/04-data-storage.md`

## Context

The release line that shipped under the previous product name wrote its
database as `<data>/data/nubo.sqlite`. Transcripts, attachments, plugins,
secrets and the rest of the data tree kept the same names and locations this
build already reads — only the index database differed.

A build that opens `pi.sqlite` unconditionally therefore starts from an empty
database beside a full data tree. The user sees every project without
conversations, while the history stays on disk in a file nothing opens. The
schema chain is shared (the legacy file sits at schema v43, inside the range
this build migrates from), so nothing was lost — it was simply not read.

A one-off conversion script is not an answer: an installed customer upgrades
through the app itself, without anyone to run a tool for them.

## Decision

`host-core` resolves the live database file and carries the legacy history into
it before the first connection is opened (`db/legacy_database_file.rs`, called
from `Database::open_in_dir`):

1. Only the legacy file exists → it becomes `pi.sqlite`, together with its
   `-wal`/`-shm` sidecars.
2. Both exist → the live file stays live only when it already holds every
   legacy session **and** its newest session is at least as recent. Otherwise
   the legacy file is the user's history and takes over, the superseded live
   file archived beside it as `pi.sqlite.pre-legacy-<millis>.bak` (with its
   sidecars) instead of being deleted.
3. Both exist and the live file already holds the legacy sessions → nothing is
   swapped. What the legacy file knows and the live one does not is carried
   over instead: its projects (matched to live projects by normalized path, so
   an existing project is reused and none is duplicated) and each session's
   `project_id` where the live row has none. The legacy file is then retired as
   `nubo.sqlite.imported-<millis>.bak`. This is the state a user lands in after
   starting a 0.25.3 build that predates this step: the sessions came across
   through the shared transcript store, but the project sidebar — the only way
   those sessions are reachable — was never rebuilt.
4. A legacy file this build cannot adopt — pre-v7 (a breaking-reset candidate)
   or newer than `SCHEMA_VERSION` — is left untouched. Adopting it would either
   discard the data through the reset or leave the app unable to start.

Each step is a file rename plus, in case 3, one attached-database transaction,
so it is idempotent: once the legacy file is consumed, later launches do
nothing.

The Electron storage-recovery picker accepts a directory holding either file as
an existing profile (`storage/startup-recovery.ts`); it validates the folder,
and host-core performs the adoption on the next open.

## Consequences

- An installing customer's existing history appears after the first launch,
  with its project grouping intact — no manual step, no conversion tool.
- `nubo.sqlite` is never created again; the name survives only as an adoption
  source.
- Sessions that only a superseded live file held are not merged: that file is
  archived as a `.bak` in the data directory. Merging two SQLite histories row
  by row would need conflict rules the product does not have; keeping both
  files is honest and recoverable by hand.
- Tests pin every branch — lone legacy, older live, live missing legacy
  history, live that already holds it (links restored, existing project
  reused), empty live, unreadable legacy, and idempotence — in host-core, plus
  the recovery picker's acceptance of a legacy-only root in the desktop suite.
