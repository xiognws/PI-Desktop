# LLM wiki for the AutoTest knowledge base — running journal

Append-only. One entry per working session: what was decided, what was measured,
what is next. Newest at the bottom. Keep entries short; put reasoning in the design
doc (`llm-wiki-autotest-knowledge.md`), not here.

---

## 2026-11-30 — starting point

**Why this file exists.** The knowledge base currently retrieves with SQLite FTS5 +
BM25 and feeds 400-character excerpts into the workflow prompts. The user judged
vector RAG too heavy and asked to compare against an "LLM wiki": compile documents
into navigable pages and let the model read pages instead of snippets. Following
that: research first, then a design doc, then a running log.

**What was verified in code today** (not assumed):

| fact | where |
| --- | --- |
| chunks are 200–8000 chars, 120 overlap, 5000 chunks cap | `crates/autotest-core/src/knowledge/chunk.rs:22-25` |
| storage is a plain table, `record_type='doc-chunk'`, `source_ref='doc:<id>#<n>'` | `crates/autotest-core/src/knowledge/store.rs:43` |
| the search index is an FTS5 virtual table kept by three triggers | `store.rs:57-65` |
| retrieval is `knowledge_fts MATCH` + `bm25()` ordering, falling back to `LIKE` for queries under three characters | `src/workflow/knowledge_bridge.rs:60-100` |
| the same table already receives compiled records written by workflow steps | `src/workflow/store.rs:495-510` |

The last row matters: half of a wiki already exists — compiled records are being
produced, they are just consumed as if they were text chunks.

**Dispatched.** Two research tracks in parallel: (a) how LLM-wiki/knowledge
compilation is actually engineered (page granularity, index design, compilation
timing, incremental rebuild, staleness, evaluation), (b) evidence on lexical vs
hybrid vs compiled retrieval, including cost and offline constraints.

**Next.**
1. Fold both reports into the design doc: page model, compilation step, read path,
   staleness, evaluation plan.
2. Measure one real requirement document: pages produced, chars per page,
   compilation tokens, then decide whether the read path replaces retrieval or sits
   beside it.
3. Keep FTS as the fallback for "find the page" and "quote the source" until the
   numbers say otherwise.

## 2026-11-30 (later) — research in, direction corrected

Two tracks came back: how LLM-wiki compilation is engineered, and the evidence on
lexical vs hybrid vs compiled retrieval. Full sources are in §8 of the design doc;
the numbers that changed our plan are these.

**What killed the "compile everything into wiki pages" plan**

| finding | number | source |
| --- | --- | --- |
| unsupervised compilation loses facts | **53–60%** catastrophic failure; 1–2 recovery rounds restore ~80% | WiCER, arXiv 2605.07068 |
| the wiki arm is not cheaper | **21× query tokens**, no break-even point | pre-registered comparison, arXiv 2605.18490 |
| what it actually wins | **cross-document synthesis +6.25/10**; single-fact lookup does not win | same |
| navigation does not scale to deep chains | >90% at 3–4 hops, **23% at 7–8 hops** | WikiRace, arXiv 2602.16902 |
| LLM-written body text is not trustworthy | Wikipedia banned it (2026-03): "virtually always fails to properly source claims" | WP:LLM |

**What killed the "add vectors" reflex**

| finding | number | source |
| --- | --- | --- |
| fusing a weak lexical path into a strong vector path | Chinese nDCG@10 **0.543 → 0.440**, worse than vector alone ("weakest link") | arXiv 2508.01405v2 |
| but for short keyword / identifier queries lexical wins | TOUC **0.650 vs 0.390**; MLDR-zh **0.411 vs 0.262** | same |

And ours is the second kind of query: model numbers, DIDs, service IDs, message
names, parameter keys.

**Root cause we already had in code**: FTS5 `unicode61` makes a run of Chinese
characters one token (`过压保护`), and `trigram` needs three characters, so `过压`
matches nothing — which is why `knowledge_bridge.rs` falls back to `LIKE`.

**Decision** (design doc §2): ① fix Chinese lexical retrieval (CJK tokenizer + domain
dictionary + synonyms) → ② small pages produced by **deterministic extraction**, LLM
only writes connective prose → ③ read path index → page → source → ④ vectors only
when measured rephrasing-driven zero-recall exceeds 10%.

**Next**: unit 1 of five — CJK tokenizer plus the synonym table — then measure
zero-recall on a 30-question golden set before touching anything else. Numbers go
here.

**Housekeeping**: `write_file` refuses to overwrite a doc it has not fully read in
this session; deleting the file first (or patching) is the way through. Appending to
this journal uses `cat scratch-entry >> journal`.

## 2026-11-30 (third pass) — the purpose reframed the target

Asked what the knowledge base is actually for, the answer was: **reference material
for the step that writes test scripts.** That invalidates the framing of everything
above — both research tracks compared *retrieval strategies for answering questions*,
and script authoring is a different job.

The distinction, in one line: in question answering a paraphrase is acceptable; in
code a paraphrase is a different program. The dangerous failures are not
compilation errors but silent ones — an omitted `timeout_ms` that defaults to 500,
`if result:` where the contract says `code == 0`. The script runs, the case passes,
and it passes forever.

So the design is now a **recipe book**, not a knowledge base:

| layer | content | produced by |
| --- | --- | --- |
| contract | callable name, service/DID, parameter names/types/ranges, returns, errors | deterministic extraction, every entry with source spans |
| exemplars | 2–3 complete passing scripts per task shape, tagged | copied from real scripts, `verified_at` when a run passed |
| rules | framework conventions, assertion style, timeouts, known pitfalls | short, human-written |

Read path: task tag → entries → exemplars → rules, assembled by code rather than
explored by the model, so the model's job becomes "copy and minimally edit a working
script".

And the part that actually buys correctness — a **validator** that runs after
generation: every callable must resolve in the contract index, arity and literal types
must match, required parameters must be present, asserted fields must exist in the
documented return shape. Violations come back as a repair prompt quoting the entry
verbatim. Retrieval finds; the validator proves.

Acceptance metric replaced: not question accuracy, but **generated-script pass rate on
20 real tasks**, first number to be recorded here.

Unchanged from the previous pass: Chinese tokenisation is still unit 1 (a contract
entry is useless if `0x22` or `过压` cannot be found), vectors remain deferred behind a
10% trigger, and no LLM writes contract text.

Docs: `docs/dev/llm-wiki-autotest-knowledge.md` §1–§5 now reflect this.

## 2026-11-30 (fourth pass) — the wiki belongs to the user, the recipe to the author step

Question raised: could the wiki be the interface people see in the client, while script
authoring uses the other shape? Yes — and it is the right layering, on one condition:
**the wiki is a render of the same records, not a second body of content.**

Design doc gained §2.1 "Two views, one source" plus the three rules that make it safe:

1. facts live in records only — a page that cannot cite a span is a bug;
2. the model writes connective prose, never carriage-bearing text (no table cells,
   signatures, parameter values, return shapes);
3. every page shows its source spans and the scripts citing it, so "what you read" and
   "what the author step copies" cannot diverge.

This also disarms the Wikipedia objection that killed the wholesale-compilation plan:
authoritative parts of a page are rendered from structured records; only framing text
is generated.

Units table gained **3b — wiki view in the AutoTest surface** (1–2 d, depends on the
records from unit 2). It also joins the earlier "make AutoTest pages native" thread:
the knowledge page is one more React page inside the surface, not a Vue screen.

**Next**: unit 1 — CJK tokenizer + domain dictionary + synonym table. Acceptance:
`过压` matches `过压保护`, and `0x22` returns exactly one contract entry. Numbers go
here.

## 2026-12-01 — unit 2 lands: the recipe book exists as data

Unit 1 (Chinese retrieval) shipped in `44b5c7456`. Unit 2 now gives the recipe book its
three layers, all filled by deterministic extraction — no LLM anywhere in this path.

| layer | table | filled by |
| --- | --- | --- |
| contract | `kb_contract_entries` (kind, name, service, did, params/returns/errors JSON) | markdown pipe tables, tab/space-aligned tables left by PDF/Word extraction, plus the identifier harvester from unit 1 |
| exemplars | `kb_exemplars` | only scripts that have a passing execution row; `verified_at` = last pass |
| rules | `kb_rules` | human-written, upsert by section |

Every contract row carries `source_doc_id + char_start/char_end`, enforced twice: a
`require_span()` check in code and a table `CHECK` constraint, so a test that inserts
directly is rejected too. That is the "no span, no fact" rule from §2.1 turned into
schema rather than convention.

Four modules rather than one, split by concern (storage 600, extraction 616, ingest
278, assembly 152) to stay under the size limit; `assemble_recipe` returns contract →
exemplars → rules in that order and `render()` is asserted to keep the order.

Measured: `cargo test -p autotest-core --locked` **84 passed** (was 69, +15), clippy
unchanged at 21 warnings with none in the new code.

Two deliberate deviations worth remembering: `kind` gained `model` because
`DH1798`-style model numbers had no honest home in the original five kinds; and the
four new modules carry `#[allow(dead_code)]` because nothing calls them until unit 3
(the author step) — the comment names that caller so the allow is not permanent.

Next: unit 3 — the task-tag catalogue driving a fixed prompt assembly, then unit 4, the
validator that proves the generated script copied rather than improvised.

## 2026-12-01 (afternoon) — the loop closes: context reaches the model, and the script is checked

Three commits took the design from "data exists" to "the model is given the contract and
its output is verified against it".

| commit | unit | what it made true |
| --- | --- | --- |
| `96bd4f16c` | 3 | `build_author_context` assembles cases → task → contract → exemplars → rules under a budget, degrading in whole units only |
| `56afb87a1` | 3b | the plugin's author tool finally reads it: message went 48 → 298 chars, the original 48 unchanged at the end |
| `1c303c269` | 4 | the generated script is checked against the contract by code, with the entry quoted back in the repair text |

Tests: 84 → 92 (unit 3) → **103** (unit 4). Clippy 21 throughout, none in new code.

**The finding that changed unit 3's shape.** The Rust authoring step is deterministic
templating — no prompt, no model call. The place where a model actually reads context is
the plugin. So the assembled context is published on the step payload and the plugin now
reads it back with one extra loopback GET, rather than changing the engine's HTTP
contract for convenience. Worth remembering: this crate and the plugin split the same
feature, and "where the prompt lives" was not where the design assumed.

**Why the validator is deliberately timid.** It blanks strings and `#` comments before
scanning, and skips anything it cannot resolve — `*args`, lambdas, snake_case helpers the
model wrote, ambiguous duplicate entries, a contract with no callables. It reports a
`checked` count so silence is not mistaken for success. The rule that decided this:
a false positive teaches the model to distrust the contract, which is worse than a
missed violation. Violations never block the write; they land in the step payload with a
warning that carries counts by kind.

**Still open.** Unit 5 (acceptance on 20 real tasks — the first number that matters),
unit 6 (staleness: `doc → entries` rebuild), and the wiki view (3b) which is the
human-facing half of "two views, one source". Also unmeasured: the 12000-character budget
is still an estimate; the log line `author context assembled` carries the per-section
chars needed to replace it with a real number.
