# ADR 0479: Project memory reads and writes the durable memory store

- Status: Accepted
- Date: 2026-12-26
- Supersedes: ADR 0234

## Context

ADR 0234 gave each canonical project path one user-authored memory collection in
the `kv` table under the `projectMemory` namespace. The durable memory store
(`memories` table, ADR 0382-era builtin memory) then grew its own scope model:
`global`, `project` (keyed by `project_path`), and `session` (keyed by
`session_id`), plus keyword recall, pinning, and supersede semantics.

Two memory systems for the same concept is the problem. The project memory
dialog wrote `kv`, while agent-written project memories went to `memories`, so a
project could hold memory in two places, only one of which keyword recall could
find. Users also could not see one place where all memory for a project lives.

## Decision

The `kv/projectMemory` entry point stays; its backend moves to `memories`.

- `project.memory.get` and `project.memory.set` keep their names and parameter
  shapes, and `ProjectMemoryDialog` is unchanged. Only the storage changes.
- Rows written through this entry point use `scope = 'project'`,
  `project_path = <normalized path>`, `source = 'user'`, `kind = 'fact'`,
  `layer = 'raw'`, and `pinned = 0`.
- Reads and whole-table reconciliation touch only `source = 'user'` rows for
  that path. Agent-written project memories (`source = 'agent'`) in the same
  project are never read, rewritten, or deleted by this entry point.
- The panel submits the whole entry table, so reconciliation is: known id →
  update, new id → insert, absent id → delete. Each change keeps the keyword
  index (`memories_fts`) in sync by hand, because `memories` has no FTS
  trigger.
- Entry rows stay `pinned = 0`. Pinning is a global 32-row budget enforced by
  `enforce_pinned_budget`, which silently unpins the least-used oldest row, so
  project memory could evict a user's pinned global fact.
- The session prompt injection path in Electron main is preserved and now reads
  the rendered `project.memory.get` result, so project memory still reaches the
  system prompt as before and does not consume pin budget.
- A versioned migration imports existing `kv/projectMemory` rows (both the
  `entries-v1` shape and the legacy `content`-only shape) into `memories` as
  `source = 'user'` rows. A project that already has owned rows is skipped, so
  the migration is idempotent. The old `kv` row is left in place rather than
  deleted.

`projectGroups` and its `projectGroupMemory` records are unchanged.

## Consequences

- A project has one memory store. Agent recall can surface user-authored project
  memory, and the panel shows what the host actually holds.
- Memory survives renderer restarts and stays isolated by canonical project path.
- Data directory relocation must rewrite `memories.project_path` together with
  `projects.path`; the relocation table list covers both.
- Abandoning the `kv` backend requires a schema version bump (50 → 51) and a
  migration that must not assume the `kv` namespace is empty or populated.
- Two competing storage models no longer exist, so there is no second source of
  truth for project memory.
- Because entry rows are `source = 'user'` and agent rows are `source = 'agent'`,
  the panel's whole-table save cannot delete agent-written project memories.
- The `memories` schema requires a non-empty, 200-character-max `title`, but a
  panel entry may only carry text. Such a row stores a title derived from the
  body's first line, and the read path hides that derived value again so the
  rendered content does not repeat the first line under a heading the entry
  never had.

## Alternatives

- Write through `remember()` — rejected: its dedupe key ignores `source`, so a
  panel entry with the same title would refresh or hijack an agent row, and it
  would run the pinned-budget enforcement.
- Pin entry rows so builtin recall injects them — rejected: recall injects into
  the user message, capped by `RECALL_CHAR_BUDGET` and `pinned_limit`, which
  truncates long project memory and drops entries.
- Keep `kv` and have the panel merge both stores — rejected: two sources of truth
  for one concept, and only one of them is keyword-searchable.
