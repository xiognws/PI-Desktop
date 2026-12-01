# ADR 0426: Memory has three layers; recall fetches them in order and stops early

- Status: Proposed
- Date: 2026-12-01
- Extends: [ADR 0371](0371-memory-store.md) (the scored memory table),
  [ADR 0393](0393-structured-memory-is-the-store.md) (one structured store)
- Related: [ADR 0234](0234-project-owned-memory-context.md) (project-scoped memory)

## Context

ADR 0371 built one flat table of scored records and, at line 79, recorded what
it deliberately left out:

> Automatic extraction and decay are intentionally absent

ADR 0393 then collapsed every memory surface onto that one structured table and
told us how to grow it:

> implement the hindsight principles on SQLite

Today the store really is one dimension of `scope` (`global` / `project` /
`session`) crossed with one content dimension of `kind` (`fact` / `preference` /
`decision` / `pitfall` / `procedure`). Recall (`memory.rs::recall`) is a single
flat query: BM25-ish score, ordered by `pinned / score / use_count /
injected_count / created_at`, cut to `limit` (default 8, injector asks 5). The
runtime (`memory-context.ts`) calls it once per turn and prepends the block to
the user message.

That works while there are tens of memories. It fails in three specific ways as
the table grows:

1. **Every recalled line costs full attention.** A remembered conclusion and the
   six facts that produced it are retrieved as peers; the model re-derives the
   conclusion from the facts on every turn.
2. **Nothing is consolidated.** The same insight is stored N times with
   different wording, and `recall` spends its small limit on duplicates.
3. **A stale conclusion cannot say it is stale.** `superseded_by` /
   `valid_until` close a record when it is replaced by an equally specific one,
   but nothing tracks that *new raw facts arrived underneath an existing
   summary*. The summary silently keeps being trusted.

Hindsight (vectorize-io/hindsight) solves exactly these with a layer model plus
a consolidation worker. Its documentation
(<https://hindsight.vectorize.io/>, "Agent Memory", read 2026-12-01) states:

- Four memory types: **world facts**, **experience facts**, **observations**,
  **mental models** (plus "pages", a living document we do not need).
- Recall runs four retrieval strategies in parallel, fuses the result **by rank,
  not by score**, re-ranks, and cuts to a **token budget, not top-k**.
- Consolidation is a background worker: deduplicate, ground each observation in
  evidence (quotes plus a proof count), and **refine rather than overwrite**,
  keeping history.
- Freshness is explicit: memories that have landed but not yet been consolidated
  make the observations depending on them **stale**, and `reflect` re-checks
  those observations against raw facts before trusting them.
- `reflect` reads sources in priority order - mental models first, then
  observations, then only then raw facts.

We port the parts SQLite can carry and that our turn loop can afford. We
deliberately do not port four parallel strategies (we keep the existing scored
single query per layer), embedding-based re-ranking, or "pages".

## Decision

### 1. Three layers, expressed as a column, not a second table per layer

Add `memories.layer` with values `raw` (default, every existing row), `observation`,
and `mental_model`. Keep `memories` the only store, as ADR 0393 requires. A row
whose `layer` is `observation` or `mental_model` also carries:

- `evidence_ids` - JSON array of `memories.id` this row was consolidated from;
- `proof_count` - how many raw facts currently back it;
- `stale` - set when a member of `evidence_ids` changed after this row was
  written and the row has not been re-consolidated since.

Raw rows keep `evidence_ids` NULL. `MemoryKind` keeps its five values and stays
an orthogonal content tag; `layer` is the abstraction axis.

**Note on scope.** `scope` (global/project/session) and `layer`
(raw/observation/mental_model) are independent axes. An observation can be
project-scoped; a mental model can be global. Do not collapse them.

### 2. Recall fetches layer by layer and stops early

`recall` becomes an ordered walk with an early exit:

```
for layer in [MentalModel, Observation, Raw]:
    hits = query(layer)                     # same scored SQL, +layer filter
    append hits
    if budget_exhausted(hits): break        # early exit - do not fetch lower
```

The exit condition is a token budget, ported from Hindsight, not a fixed count:
a layer that already fills `RECALL_TOKEN_BUDGET` ends the walk. Raw facts are
the fallback, so a query that matches no high-layer row still returns facts -
which preserves today behaviour for a store that has no observations yet
(every existing database, since every current row is `layer = raw`).

Ordering inside the fused result is by **rank**: a mental model that matches
outranks any number of matching raw facts, and a mental model plus an
observation that agree outrank either alone. Scores are comparable only within
one layer and must not be summed across layers.

### 3. Stale high-layer rows are surfaced, not silently trusted

A recalled `observation` / `mental_model` with `stale = true` is injected with
an explicit marker and its raw evidence is also fetched for that same turn, so
the model can check the conclusion against the facts. This is Hindsight freshness
rule reduced to what a per-turn recall can do: we cannot run a
`reflect` pass on the recall path, so we expose the doubt instead of hiding it.

### 4. Consolidation is explicit and offline, never on the turn path

A consolidation pass groups live raw rows (by `scope`, `project_path`,
`session_id`, `kind` and title/keyword overlap - reusing `tidy.rs` grouping
style), drafts one observation per cluster, and records `evidence_ids` with
`proof_count = evidence.len()`. Re-running the pass **refines** the existing row
in place (updates body, `proof_count`, clears `stale`) - it does not insert a
duplicate row. `mental_model` rows are produced the same way from observations
that are asked for often (`injected_count` is the existing signal).

The pass runs where `tidy_memories` already runs (the boot/maintenance path, at
most once a day). It is **not** wired into `recall` and **not** into the turn
loop: a turn must never wait on consolidation.

## Consequences

**Good.** Cost per turn drops as consolidation matures, because a matching
mental model short-circuits the walk. Duplicates stop consuming the recall
budget. A summary that has been overtaken by new facts now says so.

**Costs and risks.**

- A migration adds three columns and backfills `layer = 'raw'` for every existing
  row. Old databases behave exactly as today until a consolidation pass runs.
- Early exit can starve raw facts when a broad mental model matches. Mitigated by
  the token budget (not "stop at the first layer that returns anything") and by
  always allowing the stale-evidence fetch.
- Consolidation quality is unproven in this product. If it drafts a bad
  observation it will be recalled first and trusted most. This is why the pass is
  offline, its output is reviewable in the same table (`layer`, `evidence_ids`),
  and the agent can already `update`/`forget` any row through the `memory` tool.
- `injected_count` now drives both dedup pressure and mental-model promotion; it
  was designed for neither. If it proves too blunt we add a dedicated counter
  rather than overloading it further.

## Alternatives considered

**Keep one flat layer and raise the limit.** The defect is not the limit; it is
that facts and conclusions compete for the same slots. More slots buys duplicates.

**Separate tables per layer (`observations`, `mental_models`).** Reintroduces the
two-store defect ADR 0393 exists to remove, and splits recall into a join across
three tables with three scoring functions.

**Run consolidation inside `recall` (lazy, on read).** Puts an LLM call on the
turn path behind a 2-second recall timeout. Rejected on latency alone.

**Port Hindsight four parallel strategies now.** No embedding index exists in
this store, and adding one is a larger decision than this ADR. Per-layer scored
queries give the ranking property we actually need (cross-layer order) without it.
