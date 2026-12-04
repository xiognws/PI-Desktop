# ADR 0441: A newer database is opened, not refused

- Status: Accepted
- Date: 2026-12-04

## Context

`Database::open` refused any file whose `PRAGMA user_version` was greater than
the build's `SCHEMA_VERSION`, with `database schema version N is newer than
supported M`. The desktop turned that line into a `DB_SCHEMA_TOO_NEW` banner
telling the user to install the build that last opened the data.

The refusal assumed a machine has exactly one installed Pi-Workspace. It does
not. Two copies share one data directory (`PI_HOME`, `D:\PiWorkspace` on
Windows): a packaged install plus an unpacked build, two channels, or one user's
two versions side by side. Whichever copy starts first migrates the file, and
every other copy is then locked out of the same session history — the data is
intact and readable, but the app the user is actually running cannot open it.

The refusal also charged the wrong side. Every step in the migration chain is
additive (tables, columns, indexes, backfills), and
`db::migrations::converge_current_shape` already re-asserts the current build's
own shape on every open, precisely because "a stamp is not proof of shape". A
newer file therefore differs from an older build's expectations only by objects
that build never names.

## Decision

A database stamped newer than `SCHEMA_VERSION` is opened read/write, not
migrated, and not stamped down.

- `user_version` is left exactly where the newer build wrote it, so that build
  still finds its own migrations applied on its next launch.
- The build re-asserts its own shape through `converge_current_shape` as it does
  for every open, so its queries resolve against the newer file.
- The event is logged at `warn` with both versions. It is not a user-facing
  banner: nothing failed.
- Only negative or otherwise impossible version stamps remain an open error.
- The desktop's `DB_SCHEMA_TOO_NEW` diagnostic, its parse of the refusal line,
  its error class, its renderer branch and its translations are removed. They
  named a state that can no longer occur.

This holds only while migrations stay additive. A migration that drops or
reinterprets a column an older build still reads is a compatibility break, and
must be handled explicitly: either keep the old column populated and stop
reading it, or bump the JS major version and document the break as a reset.

## Consequences

- Two installed copies of different versions can share one data directory; the
  older one keeps working after the newer one migrates.
- An older build silently ignores the newer build's new tables. It also writes
  rows under its own (older) semantics, which the newer build must tolerate —
  the same forward-compatibility the migration chain already provides.
- The additive-only rule is now load-bearing rather than incidental, and is
  enforced by review plus the `future_schema_is_opened_and_left_at_its_own_version`
  test that opens a `SCHEMA_VERSION + 1` file, reads a row from it, and asserts
  the stamp survived.
- Rolling back to an older build no longer requires the `pi.sqlite.v<N>.bak`
  copies; they remain as a safety net.

## Alternatives

- **Keep refusing.** Rejected: it protects nothing — the file is readable — and
  it turns "a second copy was updated" into "my transcript is gone".
- **Migrate down on open.** Rejected: a downgrade path is a second migration
  chain to keep correct, and it destroys columns the newer build needs.
- **Give every install its own data directory.** Rejected as the default: it
  splits one user's projects, sessions and settings by installer, which is worse
  than the problem. It remains available as a deliberate choice (`PI_HOME`).
