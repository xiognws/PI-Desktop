# LLM wiki for the AutoTest knowledge base — running journal

Append-only. One entry per working session: what was decided, what was measured,
what is next. Newest at the bottom. Keep entries short; put reasoning in the design
doc (`llm-wiki-autotest-knowledge.md`), not here.

> **Measurement provenance.** Every count in this journal was measured on a private
> customer requirement corpus that is not part of this repository. The numbers are
> evidence of magnitude and of the before/after direction; they are not a
> reproducible benchmark.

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

## 2026-12-01 (unit 5) — the loop is wired end to end, and the extractor meets real documents

Two gaps closed first, because they made everything downstream untestable: nothing called
`rebuild_document` (import filled the chunks and left the recipe book empty), and nothing
outside the crate could read what had been extracted.

| what | where |
| --- | --- |
| import → entries | `store_text` rebuilds the document it just wrote; the "same bytes, skip" branches rebuild too, so a document imported before this wiring heals on retry |
| read routes | `GET /recipe/{contract,exemplars,rules,context}` — `contract` takes `kind`/`q`, `context` takes `tag`/`budget` and returns each section's chars/items/dropped/truncated plus the rendered prompt |
| rebuild route | `POST /recipe/rebuild`, per-document deleted/inserted counts, idempotent (18/18 on the second pass) |

Tests 103 → **108**; clippy unchanged at 21 warnings, none in the new code.

**Measured on the real corpus** (`<corpus>`, 7 files, 5 `.docx` /
1 `.xlsx` / 1 `.pdf`, engine on 127.0.0.1, fresh data dir):

| | |
| --- | --- |
| imported | 6 of 7 (`PDF 需要 PDF 解析器：本次安装里没有随包解释器`) |
| text | 30 718 chars, 115 chunks |
| contract entries | **18** — callable 0, did 0, service 0, message 0, param 6, model 12 |
| distinct / duplicates | 15 / 3 (`KL15` ×3, `KL30` ×2 across files) |
| spans | 18 of 18 in range, median span **4** chars |
| `kb_exemplars` | 0 — no passing run exists, and only a passing run creates one |
| context per tag | 315–332 chars at `budget=12000`, nothing dropped, `truncated` false |

**The budget is no longer an estimate.** 315–332 chars for all five tags means the
12 000-char budget is ~36× larger than the book and never binds; the per-tag numbers are
task 153–170 + contract 162 (3 entries) + 0 exemplars + 0 rules. The earlier "12000 is
still an estimate" line above is superseded by this measurement. The original ~9 KB
projection assumed 3 exemplar scripts at ~2 KB each; it stays a projection until a project
has passing scripts.

**The finding that matters more than the budget.** Those 18 entries are not contract
entries: `KL15`/`KL30`/`KL31` (terminal clamps), `IP67` (ingress rating), `TSR015–019`
(test reports) are filed as `model`, and `0x00`/`0x01`/`0xFF`/`0x0000`/`0xFFFF` are byte
values filed as `param`. Zero callables, zero DIDs. For `diag-read` the prompt's contract
section is three of those hex bytes — worse than an empty section, because it reads as
knowledge.

Root cause, counted: `.docx`/`.xlsx` extraction emits one paragraph per table row, so
**every row is separated by a blank line** (`| 版本号 | … |`, blank, `| V1.0 | … |`).
`table_header` needs the header's next line to be a separator or a same-width data row, so
no table ever opens. The corpus holds 399 pipe rows, 281 of them in multi-row blocks, and
0 became entries. Second cause: `06-techreq…xlsx` produces clean Markdown pipes but its
headers (`序号`, `功能项`) are not `Column::Name` synonyms, so it would be rejected even
after the blank-line fix. With tables closed, only the identifier harvester ran — which is
why the book is terminal names and hex bytes.

Recorded as unit 5c in the design doc; it is a 1–2 day fix in the extractor, and until it
lands the author step should be given an honestly empty contract rather than this.

## 2026-12-01 (unit 5c) — the tables open, and the noise is gone

Unit 5's finding was two extractor defects, not a data problem: table rows arrive
separated by blank lines (one paragraph per row from `.docx`/`.xlsx`), and the
requirement tables name their row with `功能项`/`序号`, which no synonym covered. Both
are fixed, and the identifier harvester stopped treating values as names.

| what | where |
| --- | --- |
| blank lines inside a table | `table_header`/`collect_rows` skip up to two blank lines between the header and the row that proves it is a table, and between rows; three blanks are a section break and end the block |
| repeated header rows | a row that is itself a header ends the block and opens the next one — Word repeats the header after every page break |
| header synonyms | `功能项`/`功能名称`/`信号名`/`信号名称`/`项目` → name; `功能说明`/`功能描述` → description; `备注` → a *note*, read only when there is no description column; `序号` → its own role, never a name |
| value columns | a name column whose values are all bare literals (`0x00`, `12`) is not a name column, and such a row is skipped inside a mixed column |
| `model` | a part number needs `型号`/`料号`/`part number`/`P/N`/`model` within 40 characters; `KL15`, `IP67`, `TSR015` are none of those |
| bare hex | a `0x…` literal in prose is a value: `did`/`service` still come from the prefix, a 29-bit id is still a `message`, everything else is dropped instead of becoming a `param` |

Tests 108 → **117** (9 new: blank-line tolerance, the blank-line bound, a wrong-width row
ending the block, requirement headers, 序号-only tables, value columns, model context,
terminal-name rejection, hex-as-value). Clippy unchanged at 21 warnings, none in the
changed files. No old assertion was rewritten: the one fixture whose name column was a
bare `0x22` also carried `timeout_ms`, so the span test still asserts what it did.

**Re-measured** (`<corpus>`, release build, fresh data dir,
`POST /recipe/rebuild` twice → 49/49, idempotent):

| | before | after |
| --- | --- | --- |
| contract entries | 18 | **49** |
| by kind | model 12, param 6 | **callable 7, param 42**; did/service/message 0 |
| distinct / duplicates | 15 / 3 | 45 / 4 (`signal_buck_en` ×3, `signal_int1` ×3) |
| noise rows present | `KL15`×3, `KL30`×2, `KL31`, `IP67`, `TSR015–019`, `0x00`, `0x01`, `0x02`, `0xFF`, `0x0000`, `0xFFFF` | **none** |
| spans that quote text | 18/18 | 49/49 |
| context per tag | 315–332 chars (contract 162) | 405–422 chars (contract 252) |

Per document: `06-techreq…xlsx` 1 → **30**, `01-cpm-0312` 1 → **8**, `07-redundant-unlock`
0 → **7**, `02-cpm-0409` 1 → **2**, `03-cpm-v11` 6 → **2**, `04-sysfunc` 9 → **0**.
`04-sysfunc` dropping to zero is correct: its nine old entries were `KL30`/`KL31`/hex
bytes, and its 182 pipe rows are hardware pin tables (`引脚 | 引脚缩写 | 功能说明 | …`,
9-column header, 13-column body) and an NVM map (`NVMIndex | Byte | 信号 | 值定义 | 大小`)
— neither has a column this extractor is willing to call a parameter name.

**What still limits the yield, counted.** Row accounting over the same chunk text (the
same rules replayed; its entry count is exactly the engine's 49): of the corpus's 399
pipe rows, **51** land in an accepted block, 11 are header rows, and **337 sit under no
accepted header at all** —

| why the row never became an entry | rows |
| --- | --- |
| `04-sysfunc.docx` pin tables and NVM map — `引脚`/`引脚缩写`/`信号` is not a name column (`引脚` table: 9-column header, 13-column body) | 182 |
| `07-redundant-unlock.docx` door-lock option matrix — no column has a role (`门锁配置，以下三选一`) | 73 |
| version / change-history tables in the three documents — correctly refused, they are not contract tables | 49 |
| `06-techreq…xlsx` rows with no accepted header above them — **corrected in unit 5d**: 17 are the `序号 / 类别 / 要求说明 / 备注` sheet, whose name column `类别` has no synonym, 3 are sheet-2 rows stranded after the chunker hard-split that sheet (the split piece starts 120 characters into the previous row and carries no header), 1 is that overlap fragment. None is an embedded newline | 21 |
| real signal rows lost because a wrapped cell made a two-cell row in a three-cell table (`| signal_buck_fb | 充电方式切换：` …) | 12 |

So the two fixes recovered everything the corpus actually expresses as a labelled row with
a name column; the remaining ceiling is the documents. The next extractor change is
continuation merging (join a short row into the row above it until the width matches),
worth those 12 signal rows plus whatever a second corpus shows; after that, the real
question is whether a hardware requirement document should feed a script-authoring
contract book at all.

## 2026-12-01 (unit 5d) — the wrapped cell no longer ends the table

Unit 5c left twelve rows behind: a Word cell that wraps arrives as several paragraphs, so the
row's first line stops before its closing pipe and the block ends one cell short. In all
three documents that is `| signal_buck_fb | 充电方式切换：` followed by two more lines
and then the rest of the signal table.

`complete_row` now rebuilds such a row from the lines below it, and refuses in every case
it cannot prove: the row must be a pipe row that does **not** end with `|` (an unclosed row
is what a wrap leaves behind; a closed short row was written short on purpose), the
incomplete cell must sit past the name column, the next line must not be a separator, a
repeated header, or a pipe line starting with a sequence number / short marker (`15`,
`1-M`), the joined width must not exceed the header's, the result must **be** the header
width, and at most two lines are absorbed. Once a block has been repaired, an unclosed
full-width line ends it: `| TSR No. | FSR-ID | TSR内容` is the next table's wrapped header,
not a row.

| what | where |
| --- | --- |
| wrapped cell completing a short row | `complete_row` in `recipe_extract.rs`, called from `collect_rows` when `row_cells` finds a width mismatch |
| name never assembled from two lines | a merge is refused when the shortfall reaches the name column, and a first line with no cell boundary at all (`| signal_data`) is not a row start: the two signals `signal_data` / `signal_clock` stay out of the book instead of becoming one entry called `signal_data signal_clock`. Forcing them in also pulls the temperature table in as parameters (`温度 / Uov_cell / Uno_cell` …) — four junk rows per document, measured |
| span covers the whole merged segment | the merged row's span starts at its first line and ends at the last line's last character, so the quote is the three-line row verbatim |
| xlsx in-cell newlines | already handled by the extraction layer: `single_line` in `extract.rs` joins a cell's lines with a space. Evidence — the workbook's `sharedStrings.xml` holds 5 runs containing `\r\n`, and all 5 land as one line in the stored chunk (`1.核心功能，… 2.两轮解锁为解锁冗余需求`); no row is split by them |

Tests 117 → **123** (6 new: a wrapped cell completed, its span covering every line, a closed
short row not joined, more than two continuation lines refused, a wrapped name cell
refused, a repaired block stopping at an unclosed line). Clippy unchanged at 21 warnings,
byte-identical to the baseline file. No old assertion changed: the 49 entries unit 5c
measured are still there, with the same quotes and the same parameters.

**Re-measured** (`<corpus>`, release build `5d655f0b…`, fresh data
dir, port 18793, `POST /recipe/rebuild` twice → 55/55):

| | unit 5c | unit 5d |
| --- | --- | --- |
| contract entries | 49 | **55** |
| by kind | callable 7, param 42 | **callable 7, param 48** |
| distinct / duplicates | 45 / 4 | 47 / 8 (`signal_buck_fb` ×3, `signal_vbuck` ×3 are the new ones) |
| rows inside an accepted block | 51 of 399 | **57 of 399** |
| noise rows present (`KL15`, `KL30`, `IP67`, `0x00`, `0xFF`, …) | none | **none** |
| names containing a space | 0 | **0** |
| spans that quote text | 49/49 | 55/55, median 39 characters |
| context per tag | 405–422 chars | 405–422 chars (no callable changed) |

Per document: `01-cpm-0312` 8 → **10**, `02-cpm-0409` 2 → **4**, `03-cpm-v11` 2 → **4**;
the other four documents are unchanged (xlsx 30, redundant-unlock 7, sysfunc 0, PDF
refused). The six recovered rows are `signal_buck_fb` and `signal_vbuck` in each of the
three documents — the row that was wrapped, and the row that used to be lost behind it.

The other six wrapped rows stay out on purpose: `signal_data` / `signal_clock` wrap inside
the *name* cell, and behind them sit the temperature table (`温度 | Uov_cell | Uno_cell`),
which a merge would then swallow as parameter rows. Recovering that pair needs a
name-splitting rule (one entry per signal in the cell), not a wider merge.

## 2026-12-02 (unit 6) — staleness, and the rebuild turns out to be an fsync

Unit 6 in the design was "`doc → entries` reverse index, rebuild only affected entries".
Three defects had to be closed before any of that could be discussed, and the measurement
then removed the reason for it.

**1. Deleting a document left its entries behind.** `store::delete_document` removed the
chunks and the document row and stopped there, so every entry kept quoting a document
nobody could open any more. It now deletes the document's `kb_contract_entries` in the same
transaction (chunks → entries → row), and the cascade is guarded by `recipe::table_exists`
because a project database created before the recipe book has no such table. The order is
what the atomicity test exercises: a `BEFORE DELETE` trigger on the entries table makes the
second statement fail, and the whole delete rolls back — chunks, entries and row all still
there.

**2. Entries whose document is gone are swept by a rebuild.** `prune_orphan_entries` is one
`DELETE … WHERE NOT EXISTS`, correlated on the `doc:<id>#` prefix its chunks carry, so the
count it returns is the number of rows it removed; `POST /recipe/rebuild` runs it first and
reports `pruned` next to the per-document `deleted`. A document that lost *one* of its
chunks keeps its entries — the chunks are what the extractor read, and one is enough to
quote.

**3. A re-imported file arrived as a second document.** Import is content-addressed
(`sha256`), so an edited file gets a new `doc_id`, and the old copy stayed. Both copies fed
the contract: two versions of one requirement, no way to tell which is current. `store_text`
now deletes documents in the same project carrying the same file name and a different
digest, entries included, before writing the new row. This is a behaviour change and the
only one in the unit — re-uploading `需求.docx` after editing it now replaces the old copy
instead of doubling it. Two files with the same content but different names are still two
documents; the rule keys on the name, because that is what a person means by "the same
document".

**The measurement that ended the incremental-rebuild plan.** Same corpus
(`<corpus>`, 6 of 7 files — the PDF still needs a parser), fresh data
dir, release build `a3973a88…`, port 18798, 6 documents / 115 chunks / **55 entries**:

| | one commit per document | one transaction per rebuild |
| --- | --- | --- |
| `POST /recipe/rebuild`, 13 / 10 samples | min 1 293, **median 1 388**, p90 1 609, max 2 007 ms | min 188, **median 232**, p90 245, max 324 ms |
| rows deleted / inserted | 55 / 55 | 55 / 55 |
| `pruned` | 0 | 0 |

6× for one `BEGIN`. The decomposition says where the first number came from: a lone
document with **7** entries still took **210 ms**, while the 1.5 MB document that yields
**0** entries took **12 ms** — a transaction that writes no page has nothing to fsync. On
this host a commit costs ~200 ms (the same write-filter driver the DDL comment in `db.rs`
already complains about), so the old rebuild paid six of them for 55 rows.

What is left is not the walk either. Re-importing one `.docx` — the path that already
rebuilds exactly one document — costs **363–445 ms**, because extracting that file costs
more than rebuilding the whole book. An incremental design would have had to beat 232 ms
while still parsing the document that changed. **Conclusion: no incremental rebuild.**
Re-measured after deleting one document (5 documents / 51 entries) the rebuild is 285 ms
median (2 of 8 samples at 748 / 1 646 ms — the machine was packaging another build in
parallel, so treat the p90 with suspicion, not the median).

The sweep costs nothing measurable: on the same project, one hand-inserted entry pointing at
`doc-deadbeef` made the next rebuild answer `pruned: 1`, remove that row, and leave the
other 51 alone. Deleting a document through `DELETE …/documents/{doc_id}` takes **217 ms**
and one commit; the corpus project's total went 55 → 51 — exactly the four entries of the
deleted document, no ghosts, 5 documents left.

Tests 138 → **147** (9 new: entries die with their document; a refused entry delete rolls
the document delete back; a project without the recipe table still deletes; prune removes
exactly the orphans and counts them; prune keeps a document that lost one of two chunks and
never touches another project; rebuild sweeps first and reports `pruned`; a rebuild that
fails mid-way restores the previous book; a same-name re-import replaces the old copy; two
names with one body stay two documents). Clippy unchanged at 21 warnings, none of them in a
file this unit touched. No HTTP route or response shape moved; the rebuild answer gained one
field, `pruned`.


## 2026-12-02 — unit 6e: 类别/信号, and a name cell that wrapped

Two gaps, both located by measurement before any code was written. The requirement workbook
`workbook.xlsx` labels its third sheet `序号 | 类别 | 要求说明 | 备注`; `类别`
was not a role synonym, so the sheet had no name column and all **16** of its rows were
unreachable — they are in the corpus, they are just invisible. And in all three documents
one signal row wraps *inside the name cell*:

```text
| signal_data
signal_clock | IIC总线，通过IIC总线下达均衡指令、单体电压、总电压、充放电电流采集等。 |  |
```

The first line has one pipe, so it has no cell boundary at all; the line below finishes the
row. Unit 5d refused it on purpose — joining the two lines gives `signal_data signal_clock`,
a name no document writes — and the refusal cost **6** entries (2 names × 3 documents).

**The two rules, and what makes them safe.**

1. `类别` and `信号` join the `Name` role words (word list only; no existing mapping moved).
   `类别` is also a word forms use for a *row* label, so a plain addition turned the
   questionnaire's 20-row legend (`| 内容类 | 类别 | 描述诊断的总体所属范围，… |`) into
   parameters named 子类/显示码/…. The guard: **a header cell is a label, not a sentence** —
   at most 24 characters and no clause punctuation (。；！？，,). Measured side effect on the
   diagnostic questionnaire, 47 → 39 entries: the eight `callable`s it dropped were legend
   rows (`○`, `Supported by ECU ECU支持`, `additional information about the status of the
   server…`), and the two it added are real EEPROM items (`系统唤醒源`, `第1次驱动信息存储`).
2. A name cell that wrapped is merged only when the row can be *proved* from the line below:
   the wrapped line carries nothing but the first fragment and it is an identifier; the next
   non-blank line is a **closed** pipe row of exactly the header width; it does not start
   with a sequence number and is not a repeated header; and every token of the reconstructed
   cell is an identifier (`^[A-Za-z_][A-Za-z0-9_.-]{2,}$`). Then the row yields **one entry
   per name**, all quoting the row verbatim. Anything else drops the row whole.

   The block then **ends at that row**. Reading past it pulled the temperature table
   (`| 温度 | Uov_cell | Uno_cell |`, same width, no header of its own) into the book: measured
   **+4 junk rows per document** (`温度`, `Tamb≤60℃`, `65℃≤Tamb≤85℃`, `Tamb≥90℃`). Stopping
   keeps `signal_wake` — the row directly behind — out as well, exactly as unit 5d's residual
   table already said; recovering it would need proof that the next table has ended, and the
   text does not carry one.

**Measured**, 7-file corpus (`<corpus>`), fresh data dir, rebuild with the
new binary over the *same stored chunks* the pre-change binary had imported, so the A/B is the
extractor and nothing else:

| | before | after |
| --- | --- | --- |
| contract entries | 55 (callable 7 / param 48) | **77** (callable 7 / param 70) |
| `workbook.xlsx` | 30 | **46** |
| `doc-a.docx` | 10 | **12** |
| `doc-b.docx` | 4 | **6** |
| `doc-c.docx` | 4 | **6** |
| `冗余解锁模块技术要求20251217.docx` / `系统功能定义文档.docx` | 7 / 0 | 7 / 0 |
| pre-existing entries whose quote, params or span changed | — | **0** (set compare) |
| entries whose name contains a space | 0 | 0 |
| `.dbc` (separate project) | 106 (11 message / 95 param) | **106**, same order, same text |
| noise tokens `KL15`/`KL30`/`IP67`/`0x00`/`0xFF`/`TSR015` as names | 0 | 0 |

The 22 new entries are exactly 16 requirement rows and 3 × (`signal_data` + `signal_clock`),
and each of those six shares the row's span:
`| signal_data\nsignal_clock | IIC总线，通过IIC总线下达均衡指令、单体电压、总电压、充放电电流采集等。 |  |`.

Tests 147 → **154** (7 new; one old test rewritten because the behaviour it pinned —
"the signal names stay out" — is the behaviour this unit fixes; its intent, *no fused name*, is
kept and asserted). Clippy unchanged at 21 warnings, same kinds and counts. No route, JSON
shape, schema or dependency change; no `unwrap()` on an external path.

## 2026-12-04 (unit 7) — the ruler learns Chinese, and the docstring keeps its silence

The citation column was empty on a real Chinese project, and the generator was not
the reason. Twenty cases, a contract of seven callables — `示例解锁驱动`,
`SIG-A`, `其他通道/备用解锁驱动` — and the index recorded **0 references in 20
scripts**, with the plan reporting `citable = 0` and every entry "not citable".
The generator had written a call for each of them; the lexer read names with
`[A-Za-z_][A-Za-z0-9_]*`, so not one of those names was a word to it.

The fix is a name-shape rule, not a wider string rule. Three shapes were on the
table and they do not have the same standing:

1. **An identifier.** `示例解锁驱动()` is a call in a Python 3 file; the class
   is now `is_alphabetic` + `_` to start, `is_alphanumeric` + `_` to continue, and
   `call_sites` scans by character instead of by an ASCII regex.
2. **One string argument of a device call.** `dut.can_send("SIG-A")`,
   `client.read_signal("单体电压")`. Read from the *original* text at the argument
   spans `mask_code` blanked — the same trick `field_accesses` already uses — and
   only when the callee is an operation verb (`send`, `read`, `query`, `call`,
   `request`, …) or the receiver is the device (`dut`, `client`, `dev`, …). The
   literal must be the whole argument: `"a" + "b"` and `f"{x}"` are not one name.
3. **Anything in prose.** A docstring, a `#` comment, `CASE_TITLE = "SIG-A"`,
   `STEPS = [...]`, `pytest.skip("…")` — still silent. Shape 3 is excluded by
   construction rather than by a rule that has to be remembered: masking removes
   the first two before any scan, and a literal in an assignment or given to a
   function that takes a sentence never becomes a call argument. On the real
   generated file below, five lines quote `SIG-B` and exactly one of them cites it.

What stays uncitable is now a reported finding rather than a zero: a name with
interior whitespace (`示例 解锁驱动`, the shape a wrapped table cell produces) is
neither an identifier nor one string literal, and `plan()` prints every such entry
with its reason, grouped by reason in the step payload.

**Measured**, one project, the 7-file corpus under `<corpus>`
imported by the service, 20 cases over its callables, `/workflow/script-author`
run before and after the change with nothing else differing:

| | before | after |
| --- | --- | --- |
| contract entries (callable / param) | 77 (7 / 70) | 77 (7 / 70) |
| citable entries | **0** | **7** |
| cases matched to an entry | 0 / 20 | **20 / 20** |
| scripts with at least one citation | **0 / 20** | **20 / 20** |
| citation rows | 0 | **20** |
| references per script (mean) | 0.0 | **1.0** |
| entries cited in the wiki's column | 0 / 77 | **7 / 77** |
| plan `skipped_reason` | `no_citable_entry` | — |
| validation vs index agreement | 0 = 0 | **20 = 20** |

The 70 uncited entries are all `kind=param`, reported with one reason each
("不是 callable 条目，文档里也没有 0x 标识") — they were never referencable from a
script and the count says so instead of implying the book is half used. All 20
generated files still compile and still exit 0 under `python <file>`.

Tests 175 → **185**, clippy unchanged at **21** warnings (same kinds, same counts).
`recipe_citations::cite_shape` is now the single predicate: the generator drafts
`client.<name>(…)` or `client.call("<name>")` from it, the validator's denominator
counts with it, and the plan reports with it, so the three cannot disagree.
