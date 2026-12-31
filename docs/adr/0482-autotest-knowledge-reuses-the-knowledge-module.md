# ADR 0482: AutoTest knowledge is the knowledge module on its own database

- Status: Accepted (extends the scope set in `knowledge_rpc::open_conn`)
- Date: 2026-12-31

## Context

AutoTest keeps a knowledge base per project: upload a requirement document, get
chunks, search them, and let case design cite them. The engine
(`crates/autotest-core/src/knowledge`) implements it against the project's own
`data.db`, under `<dataDir>/AutoTest/.../projects/<id>/`.

The client has its own knowledge module (`crates/host-core/src/knowledge`) with
the same tables — `knowledge_docs`, `knowledge_records`, `knowledge_fts`,
`knowledge_terms`, `knowledge_synonyms` and the `kb_*` recipe tables — ingested
by the same code shapes and searched the same way. The two are copies of one
design.

Once the workbench began running inside the desktop shell (ADR 0413), its pages
lost the engine's HTTP routes: `/api/...` answers 410 there by design, so every
missed migration shows up as a 410 instead of a silent empty list. That is what
happened to the knowledge and pipeline pages — they were still calling
`/api/projects/<id>/knowledge/...`, and a project with documents and cases
rendered as an empty knowledge base.

Two ways out: finish a second knowledge bridge for AutoTest, or reuse the
client's. Duplicating the knowledge flow for AutoTest would mean maintaining the
chunking, the FTS index, the recipe tables and every future fix in two places.

## Decision

AutoTest knowledge **is** the host knowledge module, addressed with a third
scope.

`knowledge.*` already takes `scope` and `projectId`; it gains
`scope: "autotest"`, which resolves to the AutoTest project's own database:

| scope | database | originals | owner |
|---|---|---|---|
| `personal` | `<dataDir>/pi.sqlite` | `<dataDir>/knowledge/__personal__` | client |
| `project` | `<dataDir>/pi.sqlite` | `<dataDir>/knowledge/<projectId>` | client |
| `autotest` | `<dataDir>/AutoTest/.../projects/<id>/data.db` | that project directory | AutoTest |

The scope key written into the `project_id` column is the AutoTest project id, so
rows stay separated inside that database exactly as they are inside the client's.

Nothing else changes: `knowledge.documents.*`, `knowledge.records.*`,
`knowledge.recipe.*` and the search path run unchanged, and `importFromSpecs`
reads `<project>/specs` — which is where an AutoTest project already keeps the
documents its user uploaded. `ensure_knowledge_tables` is a no-op on a project
database the engine has already prepared.

The database choice is the whole boundary. AutoTest can never write into
`pi.sqlite`, and the client's knowledge never sees AutoTest documents, because
they are different files. The scope id is validated as a single path segment, so
it cannot address a database outside the AutoTest projects root.

Reaching this from the workbench window is a separate decision that stays with
the main process: `autotest-ipc.ts` keeps its own knowledge keep-list, so the
page (external content) can call the handful of methods it needs and nothing
else. It is deliberately not wired to `pi-desktop/knowledge/call`, whose only
gate is the `knowledge.` prefix.

## Consequences

- One knowledge implementation, one set of chunking and search semantics, one
  place to fix a citation bug.
- AutoTest documents live with the AutoTest project: copying or deleting a
  project carries its knowledge base, and the client's data root stays clean.
- The engine's own knowledge routes remain for the engine-served page (a browser
  walkthrough), but the desktop workbench no longer uses them. They and the host
  scope must not diverge in schema; both are defined by the same `CREATE TABLE`
  set today, and a schema change has to land in both crates.
- An AutoTest project created by an older engine has the same tables, so no
  migration is needed; a database without `knowledge_docs` gains it on first use.
- `scope` is required on every AutoTest read and write. A caller that forgets it
  gets the personal scope and an empty result, not another project's rows.
