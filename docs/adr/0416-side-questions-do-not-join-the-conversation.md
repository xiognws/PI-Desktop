# ADR 0416 — A side question is answered from the conversation, not inside it

## Status

Accepted (2026-11-30).

## Context

The two questions people ask most often while an agent works — "what did we
decide about X?" and "where are we?" — have nowhere good to go. Asked in the main
thread, they and their answers become part of the transcript the model re-reads
on every later turn: a permanent cost, paid forever, for an answer the person
read once and threw away. Asked in a new session, the answer is worthless because
the context is gone.

Every mature agent grew a side channel for exactly this. The shapes differ, but
the invariant does not: the answer is derived from the conversation and is not
appended to it.

## Decision

`/btw` and `/recap` ask the kernel for a **side answer** through
`agent.sideQuestion`.

1. **No turn, no write, no event.** The handler opens no turn row, appends
   nothing to the transcript, and emits no `agent.event`. The renderer shows the
   text once, in a panel, and drops it. This is the whole point of the feature.
2. **No tools.** The request carries an empty tool list, so a side question
   cannot edit a file, run a command, or start work. It is a question, not a
   shortcut, and it cannot be talked into acting by its own answer.
3. **Only the words that were spoken.** The request replays the last
   `SIDE_QUESTION_MAX_MESSAGES` user and assistant messages whose text is not
   empty, and drops tool rows. A `Read` result whose call sits outside the window
   is half a pair, and providers reject those more often than people notice
   missing output.
4. **Bounded.** One request, no streaming to a transcript, `max_output_tokens`
   capped at 700, and the instruction and the question travel as one user message
   so a provider that merges consecutive user turns cannot separate the rule from
   the question.
5. **The session's own provider and model.** The launch payload's provider is
   reused, so a side question costs one call at the model the user chose and can
   reach nothing else.
6. **`recap` is the same mechanism with its own question** — what was asked, what
   is done, what is open, in at most three sentences.

## Alternatives

- **A hidden subagent.** Rejected: a subagent owns a turn, a tool registry and a
  report path, and it would show up in every surface that counts workers. A side
  question is smaller than that in every dimension.
- **Ask in the main thread and delete the rows afterwards.** Rejected: deleting
  history is indistinguishable from a rewind, breaks the tool-pair invariant if
  the model used a tool in between, and the turn still paid for the context.
- **A second session.** Rejected: it has none of the conversation, which is the
  input the answer depends on.
- **Prefix the question with `/no-history` in the prompt.** Rejected: a prompt
  cannot stop a transcript write; only the kernel can.

## Consequences

- A side answer is not reproducible from history: there is no row to re-read, by
  design. The log line (`agent_core::side_question`) records the kind and the
  length, which is enough to see that it happened and not enough to rebuild it.
- The panel is a dialog, not a dock: an answer that stays on screen invites the
  reading it was meant to avoid.
- Both commands are registry entries, so the first-party command contract grows
  to nine and the spec table and its registry test both say so.
