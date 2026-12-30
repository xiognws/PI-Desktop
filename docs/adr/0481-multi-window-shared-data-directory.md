# ADR 0481: Several windows may share one data directory

- Status: Accepted (amends the per-directory leader lock in `instance-guard.ts`)
- Date: 2026-12-30

## Context

`runtime/leader.lock` made a data directory exclusive: a launch that found a
live owner showed a dialog and exited. That protected the single-writer SQLite
database `host-core` keeps there, but it also made a second window impossible —
a second installation, or a launch that names `PI_DESKTOP_DATA_DIR`, could not
run beside the first. Users ask for exactly that: two windows open, change the
theme in one, and see the other follow.

Every window owns its own `host-core` process. The database is the only thing
those processes share, so nothing told a window that another one had written a
setting; it kept painting the value it booted with.

## Decision

The lock records ownership instead of excluding. The process that claims it
stays the leader and keeps the machine-wide resources (tray, global shortcuts,
updates); a launch that finds a live owner logs the owner and continues as a
follower instead of exiting.

Cross-window consistency is carried by the database alone. A settings write
stores its normalized result in the `runtime/settings.sync` `kv` row as
`{ rev, pid, patch }`, and every `host-core` polls that row every 300 ms. A
revision newer than the one a process started from, written by a different pid,
is forwarded to that window's renderer as `settings.changed`; the renderer
merges the patch into its settings store, so the appearance, font scale and
every other settings-backed control follow within one poll interval. The
baseline revision is read when the watcher is installed, not when its task is
first polled, so a write that lands in between is announced rather than adopted
as already seen.

The sync row carries no compatibility promise: it is small, rewritten in place,
and read only by this loop. A revision already on disk when a `host-core` starts
belongs to a write made before that window existed, and that window read the
same stored settings at boot, so it is not replayed. A process ignores a row it
wrote itself, because it already applied the change locally.

## Consequences

Settings stay consistent across windows within about 300 ms without a new
socket, port, pipe or protocol, and no settings write fails because another
window is holding the database.

The single-writer assumption no longer holds for the whole directory. Two
`host-core` processes can write concurrently; `journal_mode = WAL` and
`busy_timeout = 5000` serialize them, so the file stays valid, but writes
outside settings are last-writer-wins: session rows, plugin registry entries and
queued messages are not merged, and a write that lands on a row another window
just changed can drop that window's version. Anything that later needs
cross-window coordination has to say so explicitly rather than rely on the lock.

A leader that dies without releasing the lock keeps followers from becoming the
leader, which is the pre-existing takeover rule and unchanged here. The sync row
is per data directory, so two installations pointing at different directories
never see each other's settings.
