# ADR 0420 — The checklist carries a graph, not just an order

## Status

Accepted (2026-11-30).

## Context

`session_todo` has been a list since it was written: `(position, content, status,
priority)`. That is enough to show a user what the agent is doing, and it is not
enough to be a plan. A ten-step task has an order that is not the display order —
"write the parser" cannot start before "read the grammar" — and the list had no
place to record it. Worse, the model that wrote the list worked out the
dependencies, then threw that reasoning away in the submission, and the next turn
started from a flat list again.

Three mature agents answer this with a graph: Claude's `TaskCreate`/`TaskUpdate`
carry dependencies, Copilot's shared todos coordinate work between agents, and
Factory's milestones carry acceptance criteria. The parity ledger recorded the gap
as "no id, dependency or acceptance criterion — migration, tool surface and dock
UI".

## Decision

**Give a checklist item an identity, a set of dependencies and an acceptance
criterion, in the same table and the same replace-everything write path.**

1. **Identity is derived when it is not given.** `id` is optional in the
   submission; absent, it becomes `t1`, `t2`, … by position. A model that never
   hears about ids still produces a list a later write can point at, and the
   v37→v38 migration backfills existing rows with exactly this rule, so an
   upgraded database and a fresh one describe the same checklist. Ids are restricted
   to 1–32 characters of `[A-Za-z0-9._-]`: they are names in a refusal message and
   on a dock row, not free text.
2. **Dependencies are validated as a graph, not as a list of strings.** A
   `dependsOn` entry must name an item in the same submission; self-reference is
   refused; a cycle is refused and the error names the loop (`a -> b -> a`) because
   the model is the one who can fix it. At most eight dependencies per item: a
   wider fan-in means the item should be split.
3. **A completion that contradicts the graph is refused.** An item marked
   `completed` while one of its dependencies is unfinished is an error, not a
   warning. The alternative is a checklist that says "done" while the work it was
   waiting for never happened — the exact failure the list exists to prevent. Being
   `in_progress` while blocked stays allowed: a model may legitimately be reading
   the dependency's output.
4. **`acceptance` is a sentence, not a field of booleans.** It says what would
   prove the item done — the check, the command, the observation. It is truncated
   at 300 characters with a warning rather than refused, the same policy `content`
   already follows.
5. **The result tells the model what it can start.** The `TodoWrite` result gained
   `ready` and `blocked` counts and names the first startable item. A dependency
   that only exists in SQLite is bookkeeping; a dependency that shapes the next step
   is a plan.

## Alternatives

- **A separate `session_todo_dependency` table.** Rejected: the checklist is
  replaced wholesale on every write, so a child table would be deleted and rebuilt
  inside the same transaction on every call — more rows, more code, no new
  capability. A JSON array in the row is the same information with one writer.
- **`TaskCreate` / `TaskUpdate` per-item mutations (Claude's shape).** Rejected for
  now: the whole-list replace is the contract the kernel, the transcript and the
  dock already consume, and a per-item API needs a stable id that survives partial
  writes — which is the identity this ADR introduces. It is a coherent next step,
  not a prerequisite.
- **Refusing `in_progress` on a blocked item too.** Rejected: a model legitimately
  starts reading a dependency's output before that dependency is marked complete,
  and a hard refusal there deadlocks work that is actually progressing.
- **Enforcing the graph only in the dock.** Rejected: the dock is one reader. The
  invariant has to hold for every writer, and there is exactly one.

## Consequences

- A model that plans in order can now record the order, and the next turn reads it
  back instead of reconstructing it.
- The dock can show *why* an item is waiting — the data exists from this ADR on;
  rendering it is a separate change (parity row G16 stays open for that).
- A refusal is a wasted round trip for the model. The rules are stated in the tool
  declaration, and each refusal names the item and the offending id, so the retry
  is a one-line fix rather than a guess.
- `completed` can be reached only through a consistent graph, so a checklist's
  completed count is a claim the data supports.
