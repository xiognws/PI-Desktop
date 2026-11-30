# ADR 0415 — The approval gate may consult a reviewer, and a reviewer may only narrow an ask

## Status

Accepted (2026-11-30). The reviewer, its transport and the setting are in
place; what is left is watching it in a live session.

## Context

Every leading agent has converged on the same three-part approval model: a
technical boundary (sandbox or exec policy), a statement of *when to ask*
(approval policy), and a layer that answers some of those asks without a person
— Claude's auto-mode classifier, Codex's `auto_review`, Cursor's auto-review,
Copilot's assisted permissions.

This tree already has the first two, in two places:

- `crates/agent-core/src/approval.rs` grades a call into `read_only` /
  `editable` / `dangerous` / `hardline` from the tool class, the path against the
  workspace, credential markers and self-copy, then applies a floor plus a mode
  per level. `ApprovalGate` turns an `ask` into a refusal whose text names the
  level, and the host turns that into a card.
- `crates/host-core/src/permissions.rs` does the same job for the cards the host
  creates itself: low risk runs, `auto` runs everything, `accept-edits` runs
  writes, the rest asks.

Both are rule tables, and both are blind in the same way. A rule cannot tell
`rm -rf build` (a directory the session is allowed to discard) from `rm -rf src`,
so the honest verdict for both is `dangerous`, which means a person approves a
dozen times an hour or turns the gate off. Turning it off is what `auto` does
today, and `auto` allows *everything*, hardline included.

## Decision

`crates/agent-core/src/reviewer.rs` adds the missing layer: a bounded judgement
for the calls the rules leave at `ask`.

1. **It sits in `ApprovalGate`, not beside it.** The gate already owns the
   verdict; a reviewer that ran anywhere else would either ask twice or allow
   before the rules were consulted.
2. **It may only narrow an `ask`.** A `deny` is never reviewed, and the verdict
   it replaces is the `ask` the session would have had anyway.
3. **It never reviews `hardline`.** Credentials, destructive system work,
   privilege and self-copy stay a person's decision at every setting. This is
   deliberately stricter than Claude's auto mode, where the classifier can pass
   them.
4. **It fails closed.** No judge, disabled policy, a timeout, or an answer that
   is not recognisably `allow` / `deny: …` all resolve to `Unsure`, which
   restores the refusal text unchanged. A confused reviewer asks.
5. **It is cheap and bounded.** One prompt of fixed shape (tool, level, the rule
   layer's sentence, arguments clipped to a few hundred characters), one short
   answer, one line parsed. A file body is not evidence of blast radius, and
   sending one would make the judgement the most expensive request of a turn.
6. **The judge is a trait.** The kernel does not grow a provider client for this:
   `review_judge::ProviderJudge` is the only transport, it reuses the session's
   own provider and model, and tests inject a stub instead of a socket. A session
   that never opts in builds no reviewer and spends nothing.

The decision is asynchronous (`PermissionGate::decide_with_review`) because a
judgement is a provider request; the synchronous `decide` keeps its old answer so
any caller that cannot wait is unaffected.

The prompt tells the reviewer what to allow: reversible or cheap to redo, inside
the workspace, no credentials, blast radius matching what the session was asked
to do — and to answer `deny` when unsure.

## Alternatives

- **Another rule table.** Rejected: the cases that hurt are the ones a rule
  cannot grade, which is the whole reason the rule verdict was `ask`.
- **Review in the renderer or in host-core.** Rejected: both would need their own
  provider plumbing and would run *outside* the gate, so a reviewed-instead-of-
  asked call would still race the card that was already being shown.
- **Let the reviewer pass `hardline` too** (as auto mode does). Rejected: with no
  OS sandbox in this product, the approval gate is the last boundary, and a
  judgement that can hand out credential access is not a judgement, it is a
  hole.
- **Make review the default for `auto`.** Rejected for now: `auto` means "do not
  interrupt me", and adding a request per approval to it would trade one kind of
  cost (prompts) for another (latency and tokens) without the user asking.

## Consequences

- A session that enables review still pays one small request per *ask*, and asks
  nothing when the rules already allowed the call. The spend is proportional to
  friction, not to activity.
- The reviewer's answer is logged with the call, so "why did it run this" has an
  answer that is not a guess.
- Enabling it without a judge is a no-op rather than an error: the gate keeps its
  rule verdict.
- With review on, `auto` is no longer required to get unattended runs of ordinary
  work; a session can ask for `accept-edits`-like freedom with review covering
  the commands, which is the combination the competing products settled on.
- A judge that is consistently wrong is only visible through the log and the
  refusals the model reads. If that turns out to be hard to notice, the next
  change is a per-session counter of reviewed-allowed calls, not a new policy.
