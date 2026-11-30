# Memory Recall Quality Implementation Plan

- Status: Draft, approved direction (2026-11-30)
- Scope: recall fidelity and memory-quality signals in the durable memory store
- Reference: Hindsight is used as an **implementation reference only**. This plan
  does not adopt its service boundary, its protocol, or its export format.
- Spec: `docs/spec/03-runtime/21-memory-store.md`
- Related ADRs: `docs/adr/0371-memory-store.md`, `0393-structured-memory-is-the-store.md`

## 1. Problem statement

The store is in better shape than the retrieval that reads it. Schema, dedupe,
supersession and retention are already strict and single-database; what is weak
is how a memory gets found and how its usefulness is measured. Concretely, and
verified against current code:

**Two recall paths have drifted apart.** `crates/agent-core/src/memory_context.rs`
and `packages/agent-runtime/src/memory-context.ts` build the same
`<memory_context>` block, but they do not agree:

| Constant | Rust | TypeScript |
| --- | --- | --- |
| Query window | 200 head + tail up to 2000 (`QUERY_HEAD_CHARS`, line 114-116) | first 2000 characters only (line 74) |
| Per-hit clip | `MAX_HIT_CHARS = 900`, marked with ` …` (line 168) | none |
| Block budget | `MAX_BLOCK_CHARS = 3000` | `MAX_BLOCK_CHARS = 3000` |

A pasted-document prompt therefore recalls from its head on one runtime and from
its tail on the other, and one long note can evict every hit behind it on the
TS side while it cannot on the Rust side.

**`use_count` measures injection, not use.** `mark_used` is called from two
places in `crates/host-core/src/memory.rs`: line 576 (the pinned pre-pass) and
line 654 (the scored query pass). Both fire whenever a row is *returned* to a
recall caller. `use_count` then feeds `ORDER BY ... m.use_count DESC` (line 620)
and the overflow eviction order (line 917) and the retention rule in
`memory/tidy.rs`. The store is ranking and retaining on a number that a noisy
per-turn recall loop inflates unconditionally.

**Ranking has no time dimension.** `ORDER BY m.pinned DESC, score ASC,
m.use_count DESC, m.created_at DESC` (line 620) treats yesterday's decision and
last year's preference as equally current. Confidence is stored and shown but
never decays.

## 2. Hindsight alignment boundary

Being explicit about what this plan does and does not chase, so a later reader
does not mistake scope for capability:

| Capability | Hindsight | This plan |
| --- | --- | --- |
| Structured single store, supersession, dedupe | yes (two stores) | already present, kept |
| Recall injected into user message, not system prompt | n/a (service) | already present, kept |
| Semantic recall | yes | step 3 |
| Usefulness signal | yes | step 2 |
| Entity / relation layer | yes | **out of scope** |
| Consolidation / abstraction | yes | **out of scope** |
| Multi-hop retrieval, rerank | yes | **out of scope** |
| Cross-client portability, protocol, export | yes | **out of scope** |

The four out-of-scope rows are the structural differences that remain after this
plan lands. They are not deferred bugs; they are a different product boundary.

## 3. Step 1 — Recall parity (behavior-preserving)

Make the two paths produce the same block for the same input.

1. Extract the query window in `memory-context.ts` to match Rust: keep a
   `QUERY_HEAD_CHARS = 200` head, join with `\n…\n`, spend the remaining budget
   on the tail, and never exceed `MAX_QUERY_CHARS`.
2. Add the per-hit clip to `memory-context.ts`: `MAX_HIT_CHARS = 900` with the
   same ` …` marker, applied before the block-budget check.
3. Mark `docs/adr/0380-agent-writes-its-own-memory.md` superseded by ADR 0393 —
   it still describes the two flat lists and the 2200/1375 budgets that schema
   v31 dropped.

Acceptance: for a prompt longer than `MAX_QUERY_CHARS`, both runtimes send the
same recall query string; for a hit with a 2000-character body, both runtimes
render the same 900-character clipped line. Tests in
`packages/agent-runtime/src/memory-context.test.ts` and the Rust tests in
`crates/agent-core/src/memory_context.rs` cover the shared cases.

Risk: none to stored data; the block content changes only where it was wrong.

## 4. Step 2 — Split injection from use; decay ranking

1. Add `injected_count` beside `use_count`. Recall's two call sites increment
   `injected_count` (and `last_injected_at`); `use_count` is left to real
   signals: pinning, editing, and a hit that the model acts on.
2. Add an explicit "this memory helped" signal. The narrow first version: the
   `memory` tool's read/get path bumps `use_count`, because asking for a memory
   by id is evidence of use that a passive injection does not provide.
3. Rank on decayed confidence rather than raw confidence: replace the tiebreak
   with `confidence * exp(-λ * age_days)`, keeping `pinned DESC, score ASC`
   ahead of it. `tidy.rs` reads the same decayed value for its retention
   threshold instead of the raw column.
4. Retire the pinned pre-pass's `mark_used` call (line 576): a pinned rule being
   always present is not evidence that it helped.

Acceptance: a memory injected 50 times and never used becomes a retention
candidate; a memory used once but old does not expire while it keeps being used.
Existing databases migrate without backfilling (`injected_count` starts at 0).

Risk: ranking changes. This is a deliberate, documented behavior change and must
not be shipped inside a `refactor` commit.

## 5. Step 3 — Semantic recall (needs an ADR first)

The repository has no embedding dependency: `Cargo.lock` carries no
`fastembed`, `ort`, `tokenizers` or `sqlite-vec`, and
`crates/host-core/Cargo.toml:23` is `rusqlite` with `bundled` + `functions` only.
Adding one changes the shipped artifact, so this step stops at a proposal until
the user picks a shape.

Options, with the trade-off that decides them:

- **A. Local ONNX** (`fastembed` + `sqlite-vec`): offline, private, no per-query
  network; costs 150-300 MB in the installer and a new native DLL to package.
- **B. Remote embedding API**: no size cost, but recall has a 2 s timeout
  (`RECALL_TIMEOUT`) and no answer offline, so it degrades to keyword whenever
  the network is slow.
- **C. Hybrid**: embed on write locally, query with stored vectors.

The work itself is one function: `crates/host-core/src/memory.rs:581-621` is the
only place a score is produced, so a fusion layer (RRF over `bm25()` and cosine)
lands there without touching the RPC contract. Chinese short queries are the
concrete target — a two-character term currently falls back to an `instr()` scan
over title and body.

Acceptance: a query that shares no substring with a memory's title still
retrieves it; keyword-only results are unchanged when no vector exists.

## 6. Out of scope, recorded so the gap is not lost

Entity extraction and memory-to-memory edges, LLM consolidation of similar
memories, multi-hop retrieval, and export/import are not in this plan. If any of
them is later wanted, it needs its own ADR: the first three change what a
"memory" is, and the fourth changes the product boundary the reference is being
used for.

## 7. Order and evidence

Step 1, then step 2, then the step-3 ADR. Each step lands as its own commit with
its own checks:

```text
cargo test -p host-core memory
cargo test -p agent-core memory_context
pnpm --filter @pi/agent-runtime test
```

Step 2 changes user-visible ranking and must state that in its commit body.
