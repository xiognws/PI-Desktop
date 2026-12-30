# Autotest Workflow (agent-native shell plugin)

The agent-native test workbench tools. They are registered inside the Agent
sidecar through `contributes.agentExtensions`; there is no MCP server, no tool
gateway, and no separate protocol layer. Each `execute` is one host-core RPC
call over the desktop host's loopback NDJSON channel (ADR 0413 step D4); the
host answers from its own storage and forwards the steps the engine still owns
(`--stdio-call`).

## What is wired today

| Tool | Host RPC | Notes |
| --- | --- | --- |
| `autotest_prd_parse` | `autotest.workflow.prdParse` | deterministic section split, opens a run |
| `autotest_case_design` | `autotest.workflow.caseDesign` | function point × type matrix |
| `autotest_case_review` | `autotest.workflow.caseReview` | untestable / duplicate detection |
| `autotest_script_author` | `autotest.workflow.scriptAuthor` | pytest skeleton files under the project `scripts/` dir; the step's `author_context` is read back through `autotest.runs.get` |
| `autotest_run` | `autotest.runs.execute` | the host dispatches the batch to a background task and returns immediately |
| `autotest_run_status` | `autotest.runs.status` | summary view: steps, pending, execution stats, failures |
| `autotest_log_analyze` | `autotest.workflow.logAnalyze` | error type, suspect frames, suggestions |
| `autotest_report` | `autotest.runs.report` | Markdown report into `reports/` + reports table; also maps failures to bug rows |
| `autotest_request_confirmation` | `autotest.pending.create` | human checkpoint; ends the turn with `WAITING_HUMAN` |
| `autotest_decide` | `autotest.pending.decide` | records the human answer |
| `autotest_knowledge_search` | `knowledge.records.search` | read-only: BM25 over imported docs + archived run reports |
| `autotest_repo_merge_prepare` / `autotest_repo_merge_apply` | `autotest.repo.conflicts` / `autotest.repo.merge` | fork-merge of the framework repository |

Two tools (`request_confirmation`, `decide`) exist on top of the eight in the
design table because a human checkpoint has to be a real row, not a sentence
in the transcript. `knowledge_search` is an extra read-only tool: it lets the
agent look up project history before designing cases (returns title + excerpt +
`source_ref`, never the full document). Everything else follows the
"summary + handle" rule: full function points, cases and scripts stay in
SQLite, so the model context does not grow with the document.

Knowledge base ingestion is UI/service side, not an agent tool:
`POST .../knowledge/documents` (single), `.../documents/batch` (many files,
mixed formats), `.../documents/text`, `.../documents/from-specs`, and
`GET .../documents/{doc_id}/chunks` for a split preview. In the packaged app
those calls are host RPC methods on the `knowledge.documents.*` family. Imported
files are split by Markdown headings and length, stored per project, and
indexed in FTS5 (`trigram`) so BM25 ranking works without embeddings.
`autotest_report` archives each finished report into the same table
(`record_type='run-report'`, idempotent by `source_ref=run:<id>`).

State lives in six tables created per project database
(`workflow_runs`, `workflow_steps`, `workflow_decisions`,
`knowledge_records`, `bugs`, `bug_occurrences`). `bugs` is filled by the
backend when a report is built: one `bug-xxxxxxxx` row per failing case,
merged across runs by a `script_name + case_id` signature (`occurrences`
counts repeats, `last_run_id` points at the newest sighting). Re-emitting a
report for the same run never duplicates defects or bumps the counter.
`PATCH .../workflow/runs/{id}/bugs/{bug_id}` moves a defect through
`open → fixed → verified` (or `wontfix`), scoped to the run where it occurred.
A later run where the same signature passes flips it to `verified`
automatically (`verified_bug_ids` in the report response).

Generated scripts run twice-compatible on purpose: `pytest <file>` collects
them as test cases and skips the skeleton, `python <file>` prints a note and
exits 0 — the executor judges by exit code, so a skeleton must not be counted
as a failure.

## The standalone window

The workbench is its own `BrowserWindow` (not a plugin panel: panels are
`sandbox: true` with a fixed 46px drag strip, and their page network goes
through `net.domains`). `electron/autotest/window.ts` builds it, the
application menu opens it under **View → Autotest Workbench**, and the page is
served by the host itself on the privileged `autotest://app/` origin
(`electron/autotest/ui-protocol.ts` reads `ui/dist` straight from the install).
The window has a narrow preload (`electron/preload/autotest.ts`) exposing the
`autotestCall` / `knowledgeCall` bridges; every read and write goes through
host-core, and `/api/…` on that origin answers 410. There is no listener, no
port and no `runtime.json`: the engine starts only per request
(`--stdio-call`) or per execution (`--stdio-exec`).

`services/autotest/ui-shell/index.html` is the zero-build fallback page the
engine's own dev server (`--host --port`) serves when `ui/dist` is absent; the
packaged workbench always uses the built Vue bundle.

## Not wired yet

- `bug_organizer` / `knowledge_save` as separate tools (backend-side
  deterministic steps, not model calls)
- Runtime Python wheels live in `services/autotest/.deps` (gitignored) and are
  installed from `services/autotest/requirements-runtime.txt`; packaging copies
  that tree as-is, so a machine that never installed them ships an empty
  `.deps` and the pytest channel reports `unavailable`

## Running locally

The engine is Rust (`crates/autotest-core`, binary `pi-autotest`); the Python
tree it replaced is gone. Two things still want an interpreter, and they are
the whole reason `services/autotest/.deps` exists: running the user's pytest
scripts (the executor) and pulling text out of PDF specs. Build that tree once
from `services/autotest/requirements-runtime.txt` with the Python that ships
with Nubo (`apps/desktop/resources/python`, CPython 3.12):

```powershell
$py = "apps/desktop/resources/python/runtime/python.exe"
& $py -m pip install --target services/autotest/.deps -r services/autotest/requirements-runtime.txt
```

Never install into the bundled `site-packages` — its `MANIFEST.json` is
verified by sha256 on every build.

1. Build the engine (dev target directory, no lock contention with artifact
   builds):

   ```powershell
   node scripts\cargo-dev.mjs build -p autotest-core --locked
   ```

   The binary lands under `C:\Pi\build\target-dev\debug\pi-autotest.exe`.

2. Serve the workbench for a walkthrough or UI work. Either run the
   click-through check, which starts the engine itself on a scratch data
   directory and a free port:

   ```powershell
   node scripts\autotest-ui-check.mjs
   ```

   or start the engine's dev HTTP mode by hand and point Vite at it (the UI
   dev server proxies `/api` to `http://localhost:4000`):

   ```powershell
   $env:AUTOTEST_DATA_DIR = "<scratch>\data"
   C:\Pi\build\target-dev\debug\pi-autotest.exe --host 127.0.0.1 --port 4000
   npm --prefix services\autotest\ui run dev
   ```

   Give it `AUTOTEST_WORKSPACE` too if you want project data somewhere other
   than the default under `AUTOTEST_DATA_DIR`.

3. In the Desktop app the tools talk to host-core, not to the engine: host-core
   publishes its loopback RPC port in
   `<dataDir>/runtime/knowledge-rpc.json` (`{port, pid, started_at_ms}`), and the
   listener there accepts `knowledge.*` plus the fixed `autotest.*` set these
   tools call (`autotest.runs.{list,get,status,execute,report}`,
   `autotest.pending.{create,decide}`, `autotest.workflow.{prdParse,caseDesign,
   caseReview,scriptAuthor,logAnalyze}`, `autotest.repo.{conflicts,merge}`,
   `knowledge.records.search`). Tools never dial the engine's HTTP port and do
   not read `runtime.json`.

4. Port override: `PI_AUTOTEST_HOST_RPC` (a port number or the port file's JSON)
   wins; otherwise the file under `NUBO_DATA_DIR` is read. A missing file
   means the host is not running and the tool reports that instead of dialling a
   stale fixed port.

## Tests

The engine's own tests are Rust:

```powershell
node scripts\cargo-dev.mjs test -p autotest-core --locked
```

The plugin's own TypeScript has no package of its own (it is loaded straight into
the agent sidecar), so its tests are plain `node --test` and need no build. They
cover the author step's message: the engine's `author_context.prompt` goes in
front of the tool result, and a run without one keeps the previous answer
character for character.

```powershell
node --test plugins\autotest-shell\test\author-context.test.mjs
```
