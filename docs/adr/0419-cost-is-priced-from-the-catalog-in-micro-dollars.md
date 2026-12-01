# ADR 0419 — Cost is priced by the kernel from the catalog, in micro-dollars

## Status

Accepted (2026-11-30).

## Context

The usage ledger was already complete: every turn persists `usage_json` with the
four provider counters, the inspector rings them, and `session.usageCost` exists to
roll a session up. What was missing was money. The `models` table has no price
column, so the panel showed tokens and an empty cost row — and once the Rust kernel
became the agent runtime, even that stopped: the kernel reports four counters and
prices nothing, while the Node path it replaced had pi-ai computing cost per
request.

The parity ledger recorded this as "price table + catalog sync + one panel row,
3–4 days", on the assumption that prices had to be stored in SQLite and joined at
read time. That assumption is the part worth re-examining.

## Decision

**The kernel prices each request from the model's catalog price, and the cost rides
on the usage event.**

1. **No new table and no migration.** The catalog cost (`cost.input`,
   `cost.output`, `cost.cacheRead`, `cost.cacheWrite`, per million tokens) is
   already on every model record the host hands the kernel in
   `provider.modelConfig`. The kernel reads it per turn (`pricing::ModelPrice`) and
   multiplies. Storing a second copy in SQLite would create two prices that can
   disagree after a catalog update, with no reconciliation rule.
2. **Integer micro-dollars.** `Usage` is `Copy + Eq` and its tests compare by value;
   `f64` would take both away and turn equality into a tolerance question. Prices
   arrive as decimal dollars per million tokens, are converted once, and every
   cost after that is integer arithmetic. The host converts to dollars exactly once
   at the adapter (`adaptKernelCost`), which is where the wire vocabulary is already
   translated.
3. **The cost travels on the event, not inside `Usage`.** `Usage` has 28 struct
   literals across the crate for a number only the event and the panel read; the
   usage event is the boundary that already crosses to the host, so the cost rides
   there and `Usage` keeps its shape.
4. **Unpriced is not free.** A model without a catalog price reports no cost at
   all (`Option::None` → absent field → the panel says unavailable), which is a
   different fact from a request that cost `$0.00`. Conflating them would make a
   missing catalog entry look like a free model.
5. **Reasoning tokens are not priced twice.** They are billed inside output
   tokens, the same rule the token totals already follow.

## Alternatives

- **A price column on `models` plus a catalog sync job.** Rejected as the primary
  mechanism: a second source of truth for a number the launch payload already
  carries. If a future feature needs historical prices (a receipt that must not
  change when a catalog updates), that is a *ledger* concern and belongs in
  `usage_json` — which is exactly where the priced amount now lands.
- **Pricing in the host adapter instead of the kernel.** Rejected: the adapter sees
  one event at a time and has no turn context, and the same pricing would then have
  to be duplicated in the Node runtime, which already prices via pi-ai.
- **Pricing in the renderer.** Rejected: the renderer does not see the model
  catalog for every turn a session ever ran, and a cost that only exists while a
  window is open cannot be rolled up or exported.

## Amendment — delegated turns are priced too

A worker turn delegated by `Task` runs the same provider at the same catalog price,
and it was built with a fresh `TurnConfig` whose `price` was left empty. That made
the subagent report tokens and no cost — the honest answer for an unpriced model and
the wrong one here, on exactly the turns a session spends most on. The worker config
is now derived from the same launch payload the main-line turn uses
(`worker_turn_config`), and a model the catalog does not price still reports no cost
rather than `$0.00`.

## Consequences

- A session on the kernel shows money in the inspector and the session rollup, and
  a priced turn is durable because the cost is inside `usage_json`.
- A delegated worker's own turns still report tokens without cost: its spend is
  accounted when the `Task` result settles, and pricing that path needs the
  worker's own price rather than the parent's. That is a known gap, recorded in the
  parity page, not a silent zero.
- A catalog change re-prices future turns and leaves past turns alone, because the
  amount was computed when the request happened. That is the desired property for a
  receipt.
- Prices are per model, not per provider account: a discounted enterprise rate will
  need a per-account override, which is a settings change on top of this, not a
  change to it.
