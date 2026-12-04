# 0440 — The watchdog runs on the app's clock, and its verdicts are notices

- Status: Accepted
- Date: 2026-12-04
- Related: 0435 (the supervisor is a setting), 0437 (the work item is the unit),
  0439 (a policy change reaches the supervisor without replacing it)

## Context

The watchdog already existed and nothing called it: `superagent.watchdog` ran a
program-side scan (a worker that stopped moving, a worker that failed) and applied what
it found — a nudge to the worker, a stop for the one worker it names, a recovery
handed to the router. Two things were missing, and both are the difference between a
feature and a demo:

- **Nothing ran it.** A supervision loop that only runs when somebody calls the RPC is
  not a supervisor; the worker it is supposed to notice hangs for as long as nobody
  looks.
- **A verdict could be silent.** `Applied::Stopped` stopped a worker and
  `Applied::ReportedToRouter` returned a word — `ReportedToRouter` in particular
  reported nothing at all. A worker that stopped moving could therefore be stopped by
  the supervisor with no trace a person would ever read.

The plan's P5 states both requirements: schedule the scan from the host-side clock "so
it survives a kernel restart and is visible in the same place as other scheduled work",
and make verdicts notices rather than silent kills, because upstream's watchdog
reports and lets a person or the router act.

## Decision

1. **The clock is the app's, not the kernel's.** The scan rides the existing 30-second
   poll in `bootstrap/startup.ts` that already dispatches due schedules and runs the
   curator's pass. There is one clock in this app, and this is it: a timer inside the
   kernel would die with the kernel, would be invisible next to the scheduled work, and
   would run in a process nobody watches.

2. **"Disabled" means the tick does not happen.** The switch is a scheduler decision in
   main (`supervisorWatchdog`, default on, resolved in
   `packages/shared/src/supervisor.ts`), so the kernel has no way to scan on its own and
   an app with the setting off behaves exactly as it did before this ADR: no call, no
   scan, no notice.

3. **Every applied verdict becomes a notice in the router's inbox.** `apply_intervention`
   pushes a `WorkerReport` with `worker_id = "watchdog:<worker>"`, the worker's thread,
   and one sentence naming the worker, the kind and the reason. It goes through the same
   inbox and recall chain a worker's own report uses — the only path this module has to
   a person, because the router is the only thing that speaks to one.

4. **A notice is not a worker report's state change.** It touches the inbox and the
   recall chain only. Publishing it as a normal report would move the thread's status
   (`waiting`), claiming the thread's work is between turns when what actually happened
   was a supervision verdict.

5. **One pass at a time.** The bridge keeps a flag, so a slow pass (a large worker set,
   a slow sidecar) cannot be overlapped by the next tick; the second tick declines
   instead of stacking.

## Consequences

- A worker that ends in an error, or stops moving past the configured window, is named
  within one tick of the threshold, and the naming is readable in the next answer the
  router gives.
- The notice ages out with the router's inbox bound like any other report: it is a
  signal to the next decision, not a durable log. Durable evidence stays where it was —
  the run's own row and the transcript.
- A worker that is already gone when the notice is published leaves no notice, because
  there is no thread to attach it to; the RPC answer still names it, which is why the
  answer carries `notices` separately from `interventions`.
- The watchdog still stops a stalled worker when the semantic judgement says `stop`.
  That is now a *reported* stop: the notice precedes any reading of the panel, and
  `reportsPending` counts it.
- The judge-level model (`Judgement::OnSuspicion`) remains off by default: rules first,
  and the expensive opinion only when somebody opts in.

## Alternatives considered

- **A timer inside the kernel.** Rejected: it dies with the kernel, and the kernel is
  replaced on every mode change (ADR 0439) — a supervision loop that resets whenever a
  setting changes notices nothing over a long stall.
- **Report only, never intervene.** Rejected: the nudge is the cheapest useful action
  and stopping one worker frees a slot for work that is moving. What the plan forbids is
  a *silent* kill, not a reported one.
- **Write the verdict to a log file.** Rejected: logs are for operators debugging this
  app, not for the person whose work just stopped.
