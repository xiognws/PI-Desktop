# ADR 0432 — Session events, webhooks and rewrites stay inside one trust model

- Status: Accepted
- Date: 2026-12-01
- Related: 0431 (a user hook runs only when its own text has been trusted), G5 in
  `docs/spec/01-product/03-capability-parity.md`

## Context

ADR 0431 shipped two tool events (`PreToolUse`, `PostToolUse`) with a command
handler, a hash-trust model, and exit-code semantics borrowed from Claude Code. G5
asks for three more things: session-level events, a second handler kind (a webhook),
and a hook that can *rewrite* what the agent is about to do rather than only refuse
it.

The risk in adding them is that each one, done separately, invents its own trust
rule: a webhook that fires without the hash check, a rewrite that applies after the
permission gate has already approved something else, a `Stop` hook that "refuses" a
turn that has already run. Any of those would make the whole feature untrustworthy
in a way the user cannot see.

## Decision

### One handler kind is "the text", the other is "the URL"

A hook entry carries either `command` or `url`. The identity that gets hashed is the
same in both cases — event, matcher, action — so a webhook is trusted exactly as
strictly as a command, and swapping a trusted command for a URL changes the hash.
An entry with neither is not a hook and is dropped at parse time.

### Five events, and only three of them can refuse

| Event | When host-core fires it | Can refuse |
| --- | --- | --- |
| `PreToolUse` | after the workspace resolves, before the permission decision | exit 2, or a webhook's 403 / `{"decision":"block"}` |
| `PostToolUse` | when the tool result is final | no — the call already happened |
| `SessionStart` | the session's **first** turn begins | no |
| `Stop` | a turn ends | no |
| `PreCompact` | before a compaction record is stored | exit 2, or a webhook block |

`can_block()` is a property of the event, not a rule each call site remembers. A
`Stop` hook that exits 2 produces a warning, because there is nothing left to
refuse; pretending otherwise would give the caller an answer it cannot honour.

`SessionStart` fires once per session, on the first turn, not on every turn: a hook
that posts "we started work" five times per conversation is a hook people uninstall.

### A rewrite lands before the gate, not after

A trusted `PreToolUse` command hook may print `{"args": {...}}` on stdout. That
object replaces the tool call's arguments, and it does so **in the hook's own seam**
— before the permission evaluation and before the path checks. The approval card and
the containment checks therefore see the arguments that will actually run. Applying a
rewrite after approval would let a hook turn an approved `Read README.md` into a read
of something else, which is the exact bypass the permission system exists to prevent.

Only the first rewrite is applied, and only before a call. A second rewrite, or one
offered at `PostToolUse`, is reported and discarded: two hooks that both rewrite is a
configuration that needs a human, not a merge rule. Output that is not an argument
object — silence, a log line, malformed JSON — is not a rewrite.

### Webhooks are policy servers with the same three outcomes

`POST` the observation as JSON; 2xx passes unless the body says
`{"decision":"block","reason":…}`, 403 blocks with its body as the reason, anything
else warns. The 5 s default timeout keeps a slow endpoint from turning into a slow
tool call, and an untrusted URL is never called.

### Where the events come from

Host-core has the seams: `session.beginTurn`, `session.endTurn` and
`session.appendCompaction`. Firing from them needs no event bus in the agent kernel,
and it keeps the hook's payload a fact the host owns rather than a report the runtime
sends. The state lock is released before any hook runs — a hook is a child process or
an HTTP call, and holding the lock across one would stall every other request for its
duration.

## Alternatives considered

**A general event bus in the agent kernel, with hooks subscribing.** Rejected for
this slice: the kernel's events are model-facing (text deltas, tool blocks) and
hosting them would need a subscription protocol, backpressure and a lifecycle. The
three session events host-core already knows about do not justify that, and inventing
a bus for three call sites is the architecture-ratchet failure. Revisit when the
hooks need per-token or per-stream events.

**Let `Stop` refuse a turn.** Rejected: a finished turn cannot be un-run. A hook that
wants to prevent something belongs at `PreToolUse` or `PreCompact`.

**Merge two rewrites.** Rejected: silently composing two argument objects has no
defensible semantics, and reporting the conflict is what a person can act on.

**Fire webhooks asynchronously, off the critical path.** Not yet: an untrusted
webhook cannot matter, and a trusted one is a policy server whose answer the call
depends on. A fire-and-forget kind ("notify") can be added later without changing
this semantics.

## Consequences

- G5's original three leftovers are delivered, and all of them share one trust rule.
- A rewrite is visible to the permission gate, so the feature cannot be used to
  approve one thing and run another.
- `PreCompact` can now refuse a compaction, so a team that must keep a transcript
  intact has a way to say no; the refusal is an RPC error, not a silent skip.
- The hook module now has a synchronous command path and an asynchronous webhook
  path; callers that do not care use `observe`, which runs both and merges the
  verdict.
- Hooks still are not a sandbox: they run with the user's privileges, which is why
  the trust list — not a permission mode — is what gates them.

## Follow-ups

1. A "notify" handler kind (fire and forget) for webhooks nobody waits on.
2. Per-event payload documentation in the user handbook, once the payload shape
   stops moving.
3. Session-level events from the runtime's own stream (`PreCompact` fires when the
   host records a compaction, which is after the runtime produced the summary but
   before it is stored).
