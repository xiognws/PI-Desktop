# Design: the AutoTest knowledge base is a recipe book for script authoring

Status: decided (2026-11-30, revised same day — the purpose was clarified as
"reference knowledge for the step that writes test scripts", which changed the
target shape; see §6 for what that killed).

> **Measurement provenance.** Every count in this document was measured on a
> private customer requirement corpus that is not part of this repository. The
> numbers are evidence of magnitude and of the before/after direction; they are
> not a reproducible benchmark.

## 1. What the knowledge base is for

Not answering questions. Feeding `autotest_script_author`: the step that writes a
pytest script against a real DUT. That reframes the requirement:

| question answering | script authoring |
| --- | --- |
| paraphrase is fine | the exact signature, DID, unit, timing must be **copied verbatim** |
| a wrong answer is a bad answer | a wrong copy is a script that **passes when it should fail** |
| retrieval quality decides | **fidelity after retrieval** decides |

The dominant failure is not "did not find it". It is "found it and rewrote it from
memory": a renamed call, an omitted `timeout_ms`, `if result:` where the contract says
`code == 0`. The last one compiles, runs, and passes forever.

## 2. The shape: contract + exemplars + rules, all verbatim

```text
recipe book (per project)
├── contract entries      (deterministic extraction; never LLM prose)
│   ├── callable: name, service/DID, parameter names, types, ranges, returns, errors
│   └── every entry carries source spans → doc:start-end
├── exemplars             (copied from real, passing scripts)
│   └── 2–3 complete scripts per task shape, tagged: diag-read | can-periodic |
│       calibration-write | fault-injection | …
└── rules                 (short, human-written)
    ├── framework and naming conventions, assertion style, timeout/retry habits
    └── known pitfalls ("this DID needs a 2 s cooldown")
```

Read path when authoring — assembled by code, not explored by the model:

```text
task tag → 2–3 contract entries + their exemplar scripts + the rules page → prompt
```

Why this rather than a retrieved context dump: the model is asked to **copy and
minimally edit a working script**, not to synthesise one from fragments. The
smaller the edit, the smaller the chance of a silent wrong copy.

**Measured, not estimated (2026-12-01).** On the 7-file customer requirement
corpus the assembled context is **315–332 characters** for all five task tags at
a 12 000-character budget (task 153–170, contract 162 for 3 entries, no exemplars
and no rules in that project): `truncated` false, nothing dropped. The budget is
therefore ~36× larger than the book it bounds and never binds — and that is a
statement about extraction yield, not about a healthy book. The original ~9 KB /
12 000 estimate assumed 3 exemplar scripts (~2 KB each) plus 3 real entries plus a
rules page; it stays a projection until a project has passing scripts, because the
same run extracted 18 entries from those 6 documents of which **0 were callables or
DIDs** (see `docs/dev/llm-wiki-journal.md`, 2026-12-01 unit-5 entry). The limiting
factor today is extraction, not budget.

**Measured on a CAN corpus (2026-12-01, unit 5e).** This corpus has interface
data for the first time — a 872 KB diagnostic questionnaire, a 116 KB CAN matrix
(same matrix, `.xlsx`), and that matrix again as a 24 KB `.dbc` — and it splits the
problem in two. The table path reads the questionnaire into **47 entries**
(callable 8, did 29, param 8, message 2, service 0) and the matrix workbook into
**0**: the `Matrix` sheet pads every row to 351–399 cells (merged cells), so no
block ever has a header plus rows of one width, and of the 47 questionnaire
entries about 6 are usable — the 29 `did`s are single-byte *service* ids (`0x10`,
`0x22`, …) harvested from prose, and the two `message`s are the sentinels
`0x00000000` / `0xFFFFFFFF`. The same matrix as a DBC yields **106 entries**
(message 11, param 95, did/service/callable 0), every span quoting its own frame
or signal line verbatim. The limiting factor was the format, not the corpus: a
CAN matrix is a database that ships a text serialization, and reading that text
costs ~300 lines.

**Re-measured after unit 5d (2026-12-01).** The two extractor defects unit 5 found —
blank-line-separated table rows and the requirement-table headers (`序号`, `功能项`) — are
fixed, and so is the wrapped cell that used to end a block early. The same corpus on the
same path now yields **55 entries** (callable 7, param 48, did/service/message/model 0)
and a 405–422-character context (contract 252). Every entry is a labelled row with a span;
none of the 18 noise rows (`KL15`, `IP67`, `0x00`, …) survives, and no entry's name is
assembled by joining two lines. The gap that remains is the corpus, not the extractor: it
holds hardware pin tables and requirement items, no software interface or DID table —
see §5 units 5c/5d.

**Re-measured after unit 6e (2026-12-02).** Two extractor gaps close. A requirement sheet
that labels its rows `序号 | 类别 | 要求说明 | 备注` now opens — 类别 was not a synonym, so
all 16 of its rows were unreachable — and a signal row whose *name* cell wrapped onto a line
of its own (`| signal_data` / `signal_clock | IIC总线… |  |`) now yields one entry per name
instead of being refused. The same corpus yields **77 entries** (callable 7, param 70):
`workbook.xlsx` 30 → **46**, `doc-a.docx` 10 → **12**,
`doc-b.docx` 4 → **6**, `doc-c.docx` 4 → **6**, the other three documents unchanged. The 22 new
entries are exactly 16 requirement rows and 6 signal names; the pre-existing 55 are
byte-identical (compared in code, empty diff), no entry name contains a space, and the noise
tokens (`KL15`, `KL30`, `IP67`, `0x00`, `0xFF`, `TSR015`) still name nothing. The `.dbc` is
untouched: 106 entries, same order, same rendered text.

### 2.1 Two views, one source

The user-facing wiki and the machine-facing recipe book are **two renders of the same
records**, not two bodies of content:

```text
source documents ──extract──▶ knowledge records  (single source of truth)
                                   │
                    ┌──────────────┴───────────────┐
                    ▼                              ▼
             wiki view (people read)        recipe view (author step copies)
             rendered + connective prose     contract text + exemplars + rules
                    │                              │
                    └────── same source spans ─────┘
```

| | wiki view (in the client) | recipe view (author step) |
| --- | --- | --- |
| content | directory tree, page, tables, source links | one contract entry verbatim + exemplar script + rules |
| produced by | **rendered from records**; the model writes only non-factual prose | fully deterministic, no model rewriting |
| failure cost | a user reads something inaccurate | a script that fails, or passes when it should not |
| constraint | every fact on a page comes from a record | same records, so "what you read" and "what it copies" cannot diverge |

Three rules follow, and they are the reason the wiki is allowed to exist at all:

1. **Facts live in records only.** The wiki page is a projection; it must never become
   a second source of truth. A page that cannot cite a span is a bug.
2. **The model may write connective prose, never carriage-bearing text**: no table
   cells, no signatures, no parameter values, no return shapes.
3. **Every page answers "which span is this from"**, and lists the scripts that cite
   it — so a user can see exactly what the author step will copy.

This also disarms the Wikipedia objection in §6: the authoritative parts of a page are
rendered from structured records, and only non-factual framing is generated.

## 3. Retrieval: three entries, in this order

| entry | mechanism | why |
| --- | --- | --- |
| exact identifier (`0x22`, `0x18FEF100`, `GetVinPwd`, `DH1798`) | FTS5 with a CJK-capable tokenizer + domain dictionary | lexical beats dense on identifiers (TOUC 0.650 vs 0.390; MLDR-zh 0.411 vs 0.262) |
| task shape ("write a periodic CAN case") | **task-tag catalogue**, 10–20 tags, maintained by hand | stable, explainable, and it is how the author step actually receives work |
| "is there something similar?" | vector | only as fallback; enabled when measured failures of the two above exceed 10% |

Vector / hybrid retrieval stays deferred, and a bare RRF fusion must not ship: in
Chinese it made results worse than the vector path alone (nDCG@10 0.543 → 0.440,
"weakest link").

## 4. The part that actually buys correctness: a validator

Retrieval finds; the validator proves. After the author step emits a script, code —
not a model — checks it:

| check | rule |
| --- | --- |
| every callable exists | name resolves in the contract index |
| arity and types | argument count and literal types match the entry |
| required parameters present | no reliance on defaults the contract does not guarantee |
| assertions reference real fields | the field exists in the documented return shape |
| identifiers exact | DIDs/service ids appear with the documented spelling |
| it runs | execute it against the project's harness; record pass/fail |

Failures feed back as a repair prompt that quotes the violated entry verbatim. This
is the mechanism that turns "the model read something" into "the model copied it
right".

## 5. Implementation units

| # | unit | estimate | done when |
| --- | --- | --- | --- |
| 1 | CJK tokenizer for FTS5 (or shadow column) + domain dictionary + synonym table | 1–3 d | `过压` matches `过压保护`; `0x22` matches exactly one contract entry |
| 2 | `kb_contract` + `kb_exemplar` + `kb_rules` tables and deterministic extractors (parameter tables, API lists) | 3–5 d | one real interface document becomes contract entries, each with spans |
| 3 | task-tag catalogue + fixed prompt assembly for the author step | 1–2 d | author step receives tag → entries → exemplars → rules, with no free-form searching |
| 3b | **wiki view** in the AutoTest surface, rendered from the same records (§2.1) | 1–2 d | a page shows tables from records, its source spans, and the scripts citing it; no fact typed by a model — **done 2026-12-02**: a native page (view `wiki`, beside the pipeline overview in the sidebar, `apps/desktop/src/features/surfaces/autotest/native/KnowledgePage.tsx`) reads the four read-only recipe routes: entries grouped by kind with `q` passed to the engine, one entry verbatim (`text`, `span`, `params`/`returns`/`errors` as the record carries them), and the assembled prompt with each section's `chars`/`items`/`dropped`/`truncated`. **Citing-scripts column — done 2026-12-04**: `kb_entry_citations` (`crates/autotest-core/src/knowledge/recipe_citations.rs`, one row per `entry, script, line`) is derived from each script's bytes with the validator's own lexer, refreshed delete-then-insert on every save (`POST …/scripts`, `PUT …/scripts/{id}/content`, the author step) and re-indexed by `POST …/recipe/rebuild`; `GET …/recipe/citations?entry_id=` answers one entry's rows (`{id, title, line, verified_at}`) and, without the parameter, the whole book's counts. Measured on repo material (the real interface table plus the 15 real validator-fixture scripts): 2 entries, 1 cited by 8 of the 15 scripts, 1 uncited, 8 citation rows. Measured on the engine's own leftover project (20 generated skeletons, 1 Chinese requirements doc): the document yields 0 contract entries, so the column is honestly empty — a skeleton that never calls the contract cannot cite it |
| 4 | **validator** (§4) + its unit tests | 2–3 d | a deliberately broken script is rejected with the violated entry quoted |
| 5 | acceptance: wiring + real-corpus measurement | 1 d | import fills the recipe book, read/rebuild routes answer, and one real corpus yields counted entries — **done 2026-12-01**: 6/7 files imported (PDF needs the bundled interpreter), 18 entries, 0 callables, budget measured at 315–332 chars |
| 5b | acceptance: generated-script pass rate on 20 real tasks | 1 d | first number in the journal, and a re-run procedure |
| 5c | **extraction on real Word/Excel tables** — blank-line-separated rows and requirement-table headers (`功能项`, `序号`) — found by unit 5 | 1–2 d | the 281 rows counted in the same corpus become entries with spans — **done 2026-12-01**: tables open across blank lines, the two header gaps close, and the corpus yields 49 spanned entries (was 18, all noise). 49 of 281, not 281: wrapped rows (a cell continued on the next line) end a block, the 182-row pin/NVM tables in `04-sysfunc.docx` have no name column (`引脚`, `信号`), and repeated names dedupe. Row-continuation merging is the next step |
| 5d | **continuation merging** — a row whose cell wrapped in Word ends the block one cell short of the header | 1 d | **done 2026-12-01**: the 6 rows behind the wrapped `signal_buck_fb` cell become entries (49 → 55, param 42 → 48, same 21-warning clippy, 123 tests). The other 6 wrapped rows are refused on purpose: their *name* cell is the wrapped one (`signal_data` / `signal_clock`), and a name is never built by concatenation |
| 5e | **CAN matrix (`.dbc`)** — the first corpus that contains interface data; the `.xlsx` matrix is a layout, the `.dbc` is the same data as text | 1–2 d | **done 2026-12-01**: `.dbc` is a supported format — `BO_` → `message`, `SG_` → `param` (bit layout, factor/offset, limits, unit), `CM_` → description, `VAL_` → value domain, each entry's span covering the file's own lines; GB18030 matrices (the real one is) decoded through the OS code page instead of refused. 138 tests, same 21 clippy warnings. Measured: DBC **106 entries** (11 message / 95 param), 106/106 spans verbatim; the same matrix as `.xlsx` yields 0, the questionnaire 47 of which ~6 usable. Known gap: the upload picker's `accept` list in `services/autotest/ui` does not offer `.dbc` yet (outside this crate) |
| 5f | **header synonyms and a wrapped name cell** — `类别`/`信号` as role words, and a name cell that wrapped onto its own line | 1 d | **done 2026-12-02**: `类别` names the row of a requirement sheet (16 rows recovered) and `信号` names the row of a signal table; a name column whose cell wrapped across two lines yields **one entry per name** (`3 × signal_data` + `3 × signal_clock`) instead of being refused, each quoting the row verbatim. 55 → **77** entries (callable 7, param 70), the old 55 byte-identical, noise tokens still 0, `.dbc` still 106 identical entries, **154 tests**, same 21 clippy warnings. A header cell must be a label, not a sentence — without that rule `类别` turns a 20-row diagnostic legend into parameters |
| 6 | staleness: `doc → entries` reverse index, rebuild only affected entries | 1–2 d | editing a document rebuilds exactly its entries — **done 2026-12-02**: deleting a document deletes its entries in the same transaction, a rebuild sweeps entries whose document has no chunk left (`pruned` in the answer), and re-importing a file under its old name removes the copy it replaces instead of sitting beside it. Incremental rebuild **rejected on measurement**: 6 documents / 55 entries rebuild in **232 ms** (was 1.39 s at one commit per document), and re-importing one 400 ms document costs 363–445 ms on its own — the walk is not the cost, the fsync and the extraction are. 147 tests, same 21 clippy warnings |

Unit 5 before unit 6. Unit 4 can start in parallel with 2 using seeded fixtures.

## 6. What the research changed

The first two drafts of this document proposed (a) compiling all documents into
LLM-written wiki pages and reading them as a navigable wiki, then (b) a smaller
deterministic page layer with index → page → source navigation. Evidence killed (a)
and demoted (b) to the exemplar/rules layer only:

- **Unsupervised compilation loses facts** — 53–60% catastrophic failure on blind
  compilation; 1–2 recovery rounds restore ~80%. No reviewer here, one maintainer.
- **It is not cheaper** — 21× query tokens in the only pre-registered comparison,
  with no break-even point; per-document compilation is ~35k tokens, repaid on every
  edit.
- **Its win was cross-document synthesis**, not the single-fact exactness that script
  authoring depends on.
- **LLM-written body text is not trustworthy**: Wikipedia banned it in 2026-03 for
  "virtually always" failing to source claims correctly. A wrong page becomes a
  wrong test case here.

What survived from that research and is used above: two-level index and
metadata-first search (page/index design), "read at least one page before answering"
discipline, the 3–4 hop navigation limit (so multi-hop knowledge is pre-compiled into
entries rather than left to the model), and span-level provenance on every fact.

## 7. Open questions

- Exemplar sourcing: reuse the project's existing passing scripts, or curate by hand
  first? Leaning: harvest from `scripts` table where a run has passed, mark
  `verified_at`.
- How granular is a contract entry — one callable, or one callable × one DID? The
  DID enumeration suggests the latter for diagnostic services.
- Validator strictness for free-form helpers the model writes (e.g. its own retry
  wrapper): whitelist by convention, or reject anything not in the contract?

## 8. Sources

- Lexical vs dense, weakest-link fusion: arXiv 2508.01405v2 (MCCN-zh 0.543→0.440,
  TOUC 0.650 vs 0.390, MLDR-zh 0.411 vs 0.262); CRUD-RAG arXiv 2401.17043v3; BEIR
  arXiv 2104.08663.
- FTS5 tokenizer limits: sqlite.org/fts5.html §4.3.1 / §4.3.4; CJK tokenizer
  `wangfenjin/simple`.
- Compilation cost/quality, navigation depth: arXiv 2605.18490, 2605.07068,
  2605.25480, 2602.16902.
- Anthropic contextual retrieval (−49%/−67% retrieval failure) and context
  engineering (lightweight identifiers + tools over pre-indexing).
- Wikipedia WP:LLM (2026-03) — no LLM-written body text.
