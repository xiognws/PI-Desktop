# ADR 0427 — A schema-constrained answer is validated, and says so

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G9 in `docs/spec/01-product/03-capability-parity.md`

## Context

The headless kernel, the NDJSON event stream and the host RPC are complete: a
program can drive this agent and read every step. What it cannot do is ask for an
answer it can consume mechanically. It gets prose, and it re-parses — with a
regex, usually, and a comment explaining which phrasing it expects.

Codex accepts `--output-schema`; the Claude SDK takes a schema for its structured
output. The missing piece here is not the transport — it is the post-condition on
the answer.

## Decision

**A request may carry `outputSchema`; the kernel reads the final text as JSON,
checks it, and reports the verdict on the turn's end event.**

1. **The check happens once, where the answer is final.** In `run_turn`, after the
   last exchange, against `assistant_text(transcript)` — the same bytes every
   caller sees. Validating in the host instead would mean each caller could
   disagree about the same text.
2. **A named subset is enforced**: `type`, `properties`, `required`, `items`,
   `additionalProperties` (boolean) and `enum`. Every other keyword is reported in
   `unsupported` with its path. A caller who wrote `oneOf` learns it was not
   applied; silently ignoring it would be a gap found only in production.
3. **Extraction is forgiving, validation is not.** A bare document and a fenced
   JSON block both count, and a sentence in front of the fence is tolerated,
   because models write one and the caller asked about the JSON. Inside the
   document the schema is applied exactly.
4. **Errors name a path**: `$.steps[1].id: expected string, found number`,
   `$.steps: required field is missing`. A message that says only "invalid" makes
   the next turn a search.
5. **No schema, no verdict.** A turn that asked for nothing reports nothing —
   `structured` is absent, not `{ok: true}`. Absence and success must not look the
   same to a caller that forgot to pass a schema.
6. **A schema this kernel cannot read is dropped, not guessed at.** A non-object
   `outputSchema` produces no verdict rather than a wrong one.

Subset validation is deliberate: a full JSON-Schema implementation is a dependency
this crate does not otherwise need, and the keywords left out are exactly the ones
worth naming rather than approximating.

## Amendment — one corrective request, then the verdict

A caller that received `ok: false` had to send its own follow-up. That is exactly
the work the kernel is in a position to do, and it already had the shape for it: the
verification and narration guards push a correction into the turn and continue.

So a mismatch now costs **one** more request, in the same turn:

- **The correction names the paths that failed** (`$.steps[1].id: expected string,
  found number`), says to reply with the document alone, and repeats the keywords
  that were *not* enforced so the model does not chase a rule nothing checks.
- **It is bounded at one.** A model that missed the schema twice is not going to
  reach it by spending the user's turn; the verdict reports the failure and the
  caller decides whether to try again.
- **It is visible.** The correction is an ordinary message in the transcript for the
  rest of the turn — the same rule the other harness nudges follow — so a user
  reading the session sees why a second answer arrived.
- **The verdict is about the final answer**, first or second. A caller never has to
  guess which one was checked.

## Consequences

- Callers can now branch on `structured.ok` instead of parsing prose, and the
  failures are specific enough to act on.
- Turns without a schema cost nothing: the validator is not reached.
- The desktop UI has no entry for this yet, and that is honest rather than
  accidental: the audience for a schema-constrained answer is a program driving the
  RPC, not a person typing into the composer. A visible surface would need a
  decision about *where* a schema comes from that the product does not have.
- A failing answer costs two requests rather than one. That is the honest price of
  asking for a constraint: a turn that ignores it is cheaper to correct inside the
  turn than to abandon and restart from the caller.
