# ADR 0424 — Debug mode is an order of work, not a second tool policy

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G15 in `docs/spec/01-product/03-capability-parity.md`, ADR mode-definitions

## Context

Debugging is the one workflow where the agent's default shape works against it.
Asked to "fix this bug", an agent reads the code, forms a plausible story, edits
the place that looks wrong, and reports success — without ever having seen the
failure. When the story was wrong the change is already in the tree, and the next
turn starts from a worse position than the first one.

The capability ledger lists three pieces of parity here: a dedicated mode, a
prompt discipline, and an instrumentation-cleanup guard. What the product already
has is the machinery: a staged-mode engine (`mode-definitions`) with artifacts,
required headings and exit gates, and the full tool set under `agent` permission.

## Decision

**A builtin `debug` mode, expressed as a mode document with three stages and three
artifacts — no new permission level, no new tools, no new engine.**

| Stage | Artifact (`requiredHeadings`) | Gate to advance |
| --- | --- | --- |
| `investigate` | `repro` — Symptom, Reproduction, Observed | the artifact exists with those sections |
| `repair` | `cause` — Hypothesis, Confirmed by, Root cause, Change, Regression test | same |
| `cleanup` | `cleanup` — Instrumentation added, Instrumentation removed, Verification | same |

The artifacts are what make the order real rather than advisory:

1. **A reproduction that must exist before a cause can be claimed.** The exit gate
   of `investigate` is the `repro` artifact, so the run cannot reach `repair`
   without one.
2. **A cause that must name its confirming observation.** `Confirmed by` is a
   required heading, and the stage prompt requires the instrumentation that
   produced it to be named by file and marker. A story that was never observed
   does not fill that section honestly.
3. **A cleanup record that has to account for every temporary change.**
   `Instrumentation added` and `Instrumentation removed` are separate headings, so
   the run cannot finish by saying nothing was instrumented. Both `Instrumentation
   removed` and `Verification` also declare `nonEmptyHeadings`: the gate refuses a
   section that holds no text, because a heading with nothing under it is a shape,
   not evidence. That check lives in host-core, which owns gate decisions, and is
   mirrored in `packages/shared` so the renderer and the parsers agree.

Permission stays `agent`: debugging needs the shell, the editor and the browser.
Only the order of work changes, plus a system prompt that states it.

The mode is reachable as `/debug-mode`, on the same path as the other mode aliases
(the active session switches; from the empty home it sets the next session's
default).

## Amendment — the cleanup guard also searches the workspace

The gate checked the record, and the record is the run's own word. A run could
write "removed the print in `src/main.rs`" and leave the print there.

The artifact now also declares `cleanOf: [PI_DEBUG]`, and the gate searches the
workspace for that marker before it passes:

- **One distinctive marker, taught in the prompt.** Every temporary print or log
  carries the exact text `PI_DEBUG`. A marker the model did not place cannot be
  found, so the prompt says plainly that a print without it is a print that ships.
- **The walk is small and predictable**: a fixed skip list (`.git`, `node_modules`,
  `target`, `dist`, `build`, `vendor`, virtualenvs, and `.pi` itself — the previous
  stage's notes legitimately mention the marker), text files only, 512 KiB per file,
  twenty thousand files visited, twenty hits listed. A gate that reads a monorepo
  hangs a turn; a gate that prints four hundred hits produces a wall the model skips.
- **A truncated walk is not a pass.** Past the file limit the scan reports that it
  stopped, and `is_clean()` is false — "none in what I looked at" must never be
  presented as "none".
- **The failure names places**: `src/main.rs:2`, capped and counted, so the next
  turn is a fix rather than a search.

## Consequences

- No architecture change: this is a mode document, so it also serves as a worked
  example of the staged-mode engine for anyone writing their own mode.
- The cleanup guard is **both artifact-enforced and scan-enforced** as of the
  amendment: the record must hold text in its evidence sections, and the workspace
  must be free of the declared marker. What remains unproven is instrumentation the
  model chose not to mark — the convention is what makes the search possible.
- `nonEmptyHeadings` is an optional field, so every existing mode document and
  every persisted snapshot keeps working unchanged; only a document that declares
  it gets the stricter gate.
- Debug runs leave three Markdown files under `.pi/debug/`, one per stage; they are
  the run's memory across a compaction and its evidence afterwards.
- The mode is not a contract mode: it does not need approval to execute, and it is
  not read-only. Switching to `plan` mid-debug stays a normal mode switch.
- `BuiltinMode` gained `debug`, so persisted modes and `normalizeMode` accept it;
  sessions created before this change are unaffected.
