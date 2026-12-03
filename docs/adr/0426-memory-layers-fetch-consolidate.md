# ADR 0426: Memory has three layers; recall fetches them in order and stops early

- Status: Accepted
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

A consolidation pass groups live rows and drafts higher-layer rows. It runs on
a background thread with **two independent passes**, each on its own clock:

1. **Raw → Observation** (every 6 h, `RAW_OBSERVATION_INTERVAL`): when a
   `(kind, scope, project_path)` group accumulates **≥ 3** live raw facts
   (`injected_count >= 3`), the pass writes one `observation` row
   summarising the group. A rewrite of the same title supersedes the earlier
   raw rows, keeping the observation current; the observation's
   `evidence_ids` track the raw rows it was built from and `proof_count`
   tracks how many distinct raw facts back it.
2. **Observation → Mental model** (every 24 h, `MENTAL_MODEL_INTERVAL`): when
   a `(scope, project_path)` group accumulates **≥ 5** live observations
   (across *all* kinds), the pass writes one `mental_model` row. The model is
   a cross-kind generalisation — it summarises what the user has repeatedly
   demonstrated about their work in that context, not a re-rollup of a single
   kind. Its `evidence_ids` reference the observation rows and
   `proof_count` tracks how many distinct observations back it.

The grouping key for the model pass is deliberately `(scope, project_path)`
**without** `kind`: the point of a mental model is to generalise across
categories (e.g. "this user works iteratively, hits auth wall on first
connect, and prefers concise answers" is one model drawn from facts,
preferences, and pitfalls about the same project). The raw→observation pass
keeps the finer `(kind, scope, project_path)` key because observation-level
rows are still per-category and are consumed by the model pass, not directly
by the model.

Both passes are idempotent: if the existing row's evidence set is unchanged
it is left alone; if evidence changed the row is rewritten in place (same
`id`), which also clears `stale`. A failed group is logged and skipped; the
pass continues.

The pass runs on a background thread started at boot
(`start_background_pass`), each on its own KV timestamp so the two passes
tick independently. It is **not** wired into `recall` and **not** into the
turn loop: a turn must never wait on consolidation.

Stale propagation: when a raw fact is edited, the raw→observation pass
rebuilds its observation from current evidence. When an observation is marked
stale (via `mark_stale` or a content change to its source fact), the
`mark_dependents_stale` cascade uses `INSTR(evidence_ids, id)` to flag every
higher-layer row that cites it — so an observation becoming stale
automatically marks the mental model that depends on it. The flag is cleared
only by the next successful consolidation pass.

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
