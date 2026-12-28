# ADR 0478: Knowledge base lives in the host database, scoped by a column

- Status: Accepted
- Date: 2026-12-27

## Context

The knowledge base (documents, extracted text, chunks, search index, recipes)
was ported from the PiPiAgent autotest service. In that fork every autotest
project owned its own SQLite file
(`autotest-data/projects/<id>/data.db`), and the knowledge tables were created
lazily the first time a project's knowledge page was opened. A separate
"personal" scope used the host's main database.

PI-Desktop has one database per install, owned exclusively by the Rust host
core, and no autotest engine. Carrying the per-project file model across would
have introduced several things this repository does not want:

- a second migration path outside `crates/host-core/src/db/`, so a user's
  knowledge schema version could silently diverge from the app's;
- tables created on a read path, so a first `documents.list` would perform DDL
  and could fail under a read-only backup or a lock;
- a filesystem-layout dependency (`autotest-data/projects/...`) that does not
  exist here, making project scope unresolvable.

## Decision

Keep **one database**. A scope is a value, not a file:

- `knowledge_*` tables live in the host database and are created by schema
  migration v50, both on the fresh-install path and on the v49 → v50 upgrade
  path, so no read path performs DDL;
- every knowledge row carries `project_id`; the reserved key `__personal__`
  marks personal knowledge and a project scope writes the project's own id;
- `open_conn` is the single place that turns a scope into a connection plus a
  scope key, and returns both together so a caller cannot pair one scope's rows
  with another scope's filter.

Uploaded originals live under `<dataDir>/knowledge/<projectId>/`, keyed by the
same id, so files and rows stay consistent.

### Agent write path

The page is the human entry point; sessions needed a machine one. A built-in
`knowledge` tool (`packages/agent-runtime/src/knowledge-agent-tool.ts`) wraps
`knowledge.records.save`, with two restrictions that keep it from widening the
surface beyond "record what you learned":

- writing stays separate from reading: this tool still only creates records,
  and retrieval is a second, read-only tool (`knowledge_search`) described
  below.
- the scope is resolved from the session's own project path via
  `projects.list`, not chosen freely by the model, so a session cannot write
  into another project's knowledge base by guessing an id.

An explicit `scope: "personal"` stays available because personal knowledge is
not tied to a project. The tool is registered in agent mode only, and is skipped
when a plugin already declares a tool named `knowledge`.

### Agent read path

A write-only channel lets a session record what it learned but never benefit
from what earlier sessions recorded, which is the wrong half of the bargain.
`knowledge_search` (`packages/agent-runtime/src/knowledge-search-tool.ts`) wraps
the same `knowledge.records.search` the page uses, and resolves scope from the
session's own project path the same way, so:

- results carry their id, module, tags and `source_ref`, so a hit can be traced
  and corrected instead of being silently trusted — provenance is what keeps
  this from becoming the invisible channel the write-only rule was guarding
  against;
- retired records stay filtered out exactly as in the page, so the read path
  inherits the correction semantics instead of inventing its own;
- it is read-only and agent-mode only, and is skipped when a plugin already
  declares `knowledge_search`.

When to call either tool is deliberately not in the tool descriptions. That
policy is one paragraph of the system prompt
(`packages/agent-runtime/src/knowledge-prompt.ts`), injected under the same
conditions as the tools themselves: search before trusting a convention you did
not read from the source, search before recording, prefer the source when a hit
is stale, and correct through `supersedes` rather than duplicating.

### A correction is a new record

Because the database is the authority, a record is never edited in place.
Rewriting `content` would destroy the only copy of what this codebase believed
before, and a later reader could no longer tell that a rule changed rather than
always having read that way.

`knowledge.records.save` accepts an optional `supersedes: [id, ...]`. The new row
is inserted first, then each listed row of the same project is retired with
`status = 'superseded'` and `superseded_by = <new id>`.

What that shape buys:

- all three retrieval paths (the `LIKE` tier, the record FTS tier, and the
  segmented index) carry `COALESCE(superseded_by, 0) = 0`, so a retired record
  stops surfacing in results without being deleted;
- history stays inspectable, and restoring an earlier answer means clearing
  `superseded_by`, not reconstructing text;
- retiring is idempotent and project-bounded, so a guessed id cannot retire
  another project's knowledge;
- the columns are added by `ensure_knowledge_tables` on open, the same
  idempotent path `sha256` already uses, so existing databases upgrade in place
  with no manual step and no schema-version bump.

## Consequences

- One backup, one migration chain, one schema version. Knowledge data inherits
  the host's existing durability and upgrade guarantees.
- Cross-scope isolation is an ordinary `WHERE project_id = ?` filter, covered by
  a test that asserts two scopes resolve to the same file while remaining
  invisible to each other.
- A project-scoped knowledge base cannot outlive a deleted project's row scope
  without cleanup; deleting a project should remove its knowledge rows and its
  `<dataDir>/knowledge/<projectId>/` directory together. That cleanup is not part
  of this change.
- The original per-project database could be copied or handed to another machine
  independently. That is lost; sharing knowledge between installs now requires
  exporting rows. Acceptable: nothing in the product used that property.

### Exemplar harvesting reads the run history across databases

`knowledge.recipe.harvest` fills the exemplar tab from script runs that already
passed. Those runs are not knowledge rows: `scripts`, `executions` and
`execution_cases` belong to the project's autotest database
(`autotest-data/projects/<id>/data.db`), while `kb_exemplars` lives here.

The one-database decision is kept. Harvest attaches the project's run database
as `knowledge_runs` for the length of a single pass, calls
`recipe_ingest::harvest_exemplars`, then detaches. Unqualified table names in
`passing_scripts` and `prune_harvested` resolve against the attached database
without either query learning about the split, so the ingestion rules stay in
one place and remain covered by their existing tests.

A personal scope, or a project with no run database, reports
`{harvested: 0, pruned: 0}` rather than failing: "nothing has passed yet" is a
normal state for the exemplar tab, not an error. Every write still goes through
`insert_exemplar`, so provenance (`source = 'harvested'`, `verified_at` taken
from the run's finish time) and the project-scoped upsert on
`(project_id, title)` are unchanged.

## Alternatives

- **Per-project database files, as in PiPiAgent.** Rejected: a second migration
  path, DDL on reads, and a filesystem layout this repository does not have.
- **A separate `knowledge.sqlite` next to the host database.** Rejected: still a
  second migration path, and it would need its own backup and version story for
  no isolation benefit over a column.
- **Reusing the `axc00.project-knowledge` plugin's `.workflow/knowhow` store.**
  Rejected as the storage model: it is a per-project markdown tree with no
  chunking, no full-text index, and no personal scope. `knowledge.import.knowhow`
  imports those notes once so the plugin's content is not lost.
- **Exposing the `knowledge.*` RPCs to the agent verbatim.** Rejected: the scope
  is a caller-supplied string, so a session could write into any project's
  knowledge base by guessing an id. The tool resolves scope on the model's
  behalf instead.
