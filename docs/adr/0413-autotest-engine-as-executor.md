# ADR 0413 — The AutoTest engine becomes an executor, and host-core owns its data

## Status

Accepted (2026-11-30).

## Context

0411 replaced the Python platform service with `crates/autotest-core` (`pi-autotest`),
keeping its shape: one process the host spawns on first use and leaves running, 73
loopback routes, a Vue bundle served from the same process, and a SQLite database of
its own (`<dataDir>/autotest/platform.db`). That shape was inherited, not chosen.

Three responsibilities ended up in one resident process:

| responsibility | needs to be resident? |
| --- | --- |
| hosting the workbench bundle (the Vue app needs an HTTP origin, and its own `fetch('/api/…')` is same-origin there) | no — the pages are being drawn by the client instead (ADR 0410, and the native-page migration in progress) |
| owning `platform.db` and keeping its connections warm | no — persistence belongs to host-core, which already owns the user's database |
| running the user's pytest scripts, streaming progress, honouring cancellation | only while a run is in flight |

Measured idle cost of the resident process on the reference machine: **14.9 MB
working set** (the Python process it replaced was 51.1 MB), one listening port
chosen at random per start, plus a `runtime.json` the host and the renderer both
read to find that port. Cold start to first healthy answer is 134–190 ms to listen
and 610–650 ms to `/api/health`, of which roughly 470 ms is the first-inbound-
connection cost on this host.

The shape also forces a boundary no other part of the app has: the renderer cannot
read the engine directly, because the renderer's origin is not the loopback one and
the service sends no CORS headers. That is why a channel had to be added for the
first native page to read `/api/…` at all. Every further native page would pay the
same tax, for a service that only needs to exist while a test runs.

## Decision

Split the two responsibilities, and let the one that needs a process keep it.

1. **host-core owns AutoTest persistence.** `platform.db` is opened and written by
   host-core, like the rest of the user's data. The schema moves to a host-core
   migration; the file is the same path, so existing data is kept.
2. **The engine becomes an executor with no listener.** `pi-autotest` gains a
   stdio mode: the host spawns it per run, it receives what to execute, streams
   progress and results back as JSON lines, and exits. There is no port, no
   `runtime.json`, no health poll, no idle process.
3. **The host mediates every call**, as it does for everything else: the renderer
   asks for a project's pipelines, cases or runs over IPC; host-core answers from
   SQLite. Execution is a host-core operation that spawns the executor and persists
   what it reports.
4. **The bundle stops being served.** With no HTTP origin, the workbench bundle and
   the `WebContentsView` are removed once the last page is native. Until then, the
   static-file routes stay exactly as they are, because the mixed period still needs
   them.

Order matters, and the second half is not optional for the first to pay off:

```text
native pages finished  →  bundle route + WebContentsView removed
                       →  schema and reads move to host-core
                       →  executor mode lands, resident HTTP mode deleted
```

## Consequences

- **One less process, port and file to reason about.** No idle engine, no
  random port to discover, no boot-time health race, no CORS-shaped hole between
  the renderer and a service.
- **The executor keeps crash isolation.** A pytest run that exhausts memory or
  wedges kills a child, not the window. This is the reason the engine is not simply
  linked into host-core: the thing that runs untrusted test code must not be the
  process holding the user's database.
- **host-core grows**, and it is already a hotspot in `AGENTS.md`. The AutoTest
  tables, their migrations and the read side are a bounded addition with its own
  module; the execution and pytest-parsing code stays in `autotest-core`, which
  shrinks to an executor.
- **Two writers become one.** Today the engine writes `platform.db` and nothing else
  does; afterwards host-core writes it and the executor writes nothing, so the
  concurrent-writer question disappears instead of being managed.
- **Cost per run rises** by the executor's start-up (tens of milliseconds, against a
  pytest run measured in hundreds). Interactive reads become cheaper: they no longer
  leave the process.
- **Reversible until the schema moves.** Steps 1 and 4 are data and routing; the
  stdio executor can keep an HTTP mode behind a flag for one release if field
  diagnostics need it.

## Rejected alternatives

- **Link `autotest-core` into host-core** (no child at all): smallest process count,
  but it puts untrusted test execution in the process that owns user data, and it
  makes host-core — already the largest Rust crate — grow by a whole product.
- **Keep the resident service, drop only HTTP** (stdio JSON-RPC): cheapest migration,
  but it does not answer the question that started this: nothing needs to be resident.
- **Give the service CORS headers so the renderer can read it directly**: works, and
  was the quickest fix for the first native page, but it widens the renderer's reach
  to a loopback port and keeps the resident process. It was rejected for exactly that.
