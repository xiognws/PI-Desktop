# ADR 0439 — A policy change reaches the supervisor without replacing it

- Status: Accepted
- Date: 2026-12-04
- Related: 0435 (the supervisor is a setting), 0436 (its state is one document),
  0437 (the work item is the unit), 0438 (proactive work names its rule)

## Context

P0 made the supervisor a setting with three modes. Everything the modes *mean* was
hardcoded in main: the rule list was the single string `desktop:*`, nobody could name
the people whose requests count, and the worker ceiling was whatever the kernel
defaulted to. The plan's P4 asks for those to be a person's settings — and adds one
behavioural requirement that decides the whole design:

> A policy change does not kill in-flight items.

The obvious implementation fails that requirement. The kernel's policy lived in
`SuperAgentConfig`, which is read-only after construction, so the only way to change it
was `superagent.configure` — and that builds a **fresh instance**, restoring the
previous state from the snapshot document (ADR 0436). A restore keeps threads, queues,
workers and reports, but not in-flight turns: every worker comes back `Waiting` and the
turn it was running is gone. Changing a rule would therefore interrupt whatever was
running, which is exactly the "half-finished state on disk" the plan refuses.

A second gap came from the same place. A worker that owns a thread takes later events
**directly**, without a policy decision (the fast path that makes P2's item worth
having). If a person tightened the rules while an item was idle, the next event nobody
asked for would still be delivered to that worker, so the new rules would not take
effect until the worker was released — the opposite of "revalidation on resume".

## Decision

1. **The policy is live state.** `SuperAgent` keeps `policy: Mutex<RoutePolicy>`,
   initialised from the config, and `submit` / `take_batch` read the current value.
   `set_policy` swaps it and returns the previous one. Nothing about the instance —
   workers, queue, threads, items — is touched by the swap.

2. **One additive RPC updates it in place.** `superagent.policy` takes
   `{ sessionId, policy, maxWorkers? }` and answers
   `{ policy, previous, maxWorkers, liveWorkers }`. The reply is what a settings panel
   echoes back, and `previous` is what makes a change explainable later.

3. **The ceiling is capacity, not authority.** `WorkerRegistry::set_max_workers` is
   clamped like the RPC's own input, and lowering it stops nobody: it only means no new
   worker starts until the live count drops under it. A settings change that cannot be
   applied without stopping work is a trap, and this avoids it.

4. **Revalidation on resume.** Before an idle owner takes an event, the policy is
   consulted: an **unaddressed environment event** is refused (`RULE_REVOKED`) when no
   written rule covers the thread any more. Addressed events always pass — a person
   asking is never blocked by policy — and so does the kernel's own `internal` traffic,
   which continues work somebody already started. This is the only new place policy is
   consulted, and it is the one that makes a tightened rule take effect at the next
   event rather than at the next restart.

5. **Settings own the inputs; the kernel owns the effect.** `supervisorRules`,
   `supervisorActors` and `supervisorMaxWorkers` are stored settings, resolved once in
   `packages/shared/src/supervisor.ts` (`DEFAULT_SUPERVISOR_RULE = "desktop:*"`,
   clamp 1–64, trimmed and de-duplicated lists). An absent rule list means the default
   rule; an explicitly emptied list means no rule may act — narrowing authority one rule
   at a time is the point of the setting.

6. **Main picks the path.** A mode change still reconfigures (there is no supervisor to
   update when it was `off`, and the next mode above `off` configures from the same
   settings). A settings change on a live supervisor takes the in-place path.

## Consequences

- Changing rules, actors or the ceiling while work is running leaves the work running.
  The new policy applies to the next event, which is precisely what "revalidation on
  resume" means.
- The policy is **not** part of the snapshot document: it is configuration, it comes
  from settings on every boot, and a restored snapshot must not be able to resurrect an
  authority a person has since removed.
- An in-place update that fails keeps the previous policy and logs. The supervisor
  keeps working under the rules it had; the next configure carries the new ones.
- `RULE_REVOKED` is a new drop reason alongside the existing ones, counted in the
  status map, so "why did my event vanish" has an answer.
- The rule list is text, not a schema (upstream's choice, kept): a typo produces a rule
  that matches nothing, which is visible in the recorded decisions rather than rejected
  by a validator.

## Alternatives considered

- **Reconfigure on every settings change.** Rejected: it interrupts in-flight turns, and
  the interruption is invisible — the worker simply stops and reads as `Waiting`.
- **Keep the ceiling at construction and require a restart to change it.** Rejected: the
  setting would exist and silently not apply.
- **Consult the policy only at intake (no revalidation).** Rejected: a tightened rule
  would not bind the worker that already owns the thread, so "the rule no longer covers
  it" would be true in code and false in behaviour.
