# ADR 0429 — A notebook is edited by cell, not by JSON

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G8 in `docs/spec/01-product/03-capability-parity.md`

## Context

A `.ipynb` file is JSON: an array of cells, each with a type, a `source` that is a
list of lines, and — for code — `outputs` and `execution_count`. Editing it with
`Edit` means matching escaped JSON text, and one mis-escaped quote produces a file
Jupyter refuses to open. Editing it with `Write` means the model retyping outputs it
never ran.

Both are the wrong tool. The user's intent is always about a *cell*: replace this
cell's code, insert a cell after it, delete that one.

## Decision

**A `NotebookEdit` tool addresses a cell and applies one of three operations.**

1. **Addressing is explicit**: `cell_id` (nbformat 4.5) takes precedence over
   `cell_number` (zero-based). A `cell_id` that matches nothing is a refusal, not a
   guess — silently editing the wrong cell is the worst outcome available here.
2. **Three operations**: `replace` (default), `insert` (after the addressed cell),
   `delete`. `cell_type` may change a cell's type on replace; insert takes it from
   the request, defaulting to `code`.
3. **Replacing a code cell's source clears its outputs and execution count.** Outputs
   describe the code that produced them; keeping them next to new code renders a
   result that never happened.
4. **Everything the edit does not name is preserved**: cell ids, per-cell metadata,
   attachments, notebook metadata, `nbformat`/`nbformat_minor`.
5. **A new cell gets an id.** nbformat 4.5 requires one and Jupyter warns for every
   cell without it.
6. **The file is parsed before anything is written.** Invalid JSON is refused with
   the parse error, so a corrupt notebook is never rewritten into a worse one.
7. **The document is written back in nbformat's canonical shape** (one-space indent),
   which is the form Jupyter itself writes when it saves. A whole-file rewrite is what
   any real notebook tool does; the alternative — patching the raw text around one
   cell — is the fragile path this ADR exists to avoid.
8. **The path rules are exactly `Write`'s**: workspace or a contained root, no
   sensitive paths, no escape through a symlink, and the same post-write tag bookkeeping
   so the next `Read`/`Edit` sees a live tag.

The tool is declared in Agent mode only, beside `Write` and `Edit`, and grades as
mutating in `exec_policy` (which already knew the name).

## Consequences

- A model edits notebooks the way a person does, and a notebook corrupted by an
  escape sequence is no longer a possible failure of this product.
- The declaration set grew by 386 bytes, which is what the budget's own rule allows:
  adding a tool may raise the ceiling, trimming another tool's hints to pay for it may
  not.
- **Not done, and named rather than implied:** rendering cell outputs in the
  transcript, and remote workspaces (whose file-tool routing is an explicit allowlist
  that does not include `NotebookEdit` yet). Until they land, a notebook on a remote
  host is edited through the ordinary `Edit` tool.
