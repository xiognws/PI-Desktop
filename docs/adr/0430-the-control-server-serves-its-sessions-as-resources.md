# ADR 0430 — Pi's control server serves its own sessions as MCP resources

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G12 in `docs/spec/01-product/03-capability-parity.md`

## Context

Pi exposes itself as a local MCP server so an external client — a phone app, another
agent, a script — can drive it. That server answered `resources/list` with an empty
array. It declared no `resources` capability either, so the honest reading was "this
server has no resources", and every client that looked got nothing.

But the thing this installation has, and no other server can offer, is **its
sessions**: what was asked, what was decided, what the transcripts say. A client that
had to reconstruct that from `pi_session_get` was paging a transcript one bounded
chunk at a time.

## Decision

**Two resource kinds, both read-only, both bounded.**

| URI | Content | MIME |
| --- | --- | --- |
| `pi://session/<id>` | The session as one Markdown document: title, id, updated time, then each message under its role | `text/markdown` |
| `pi://project/<path-or-id>` | The project record as JSON | `application/json` |

1. **The capability is declared.** `initialize` now announces
   `resources: { listChanged: false }`, because a client only asks for what the
   server says it has.
2. **Ids are percent-encoded in the URI** and decoded on read, so a session id
   containing `/` or a space is not a parsing accident.
3. **A malformed URI is refused**, not guessed: anything that is not
   `pi://session|project/<id>` is an invalid-params error. Guessing a target from a
   URI a client got wrong is how the wrong session gets read.
4. **Reads are bounded like every other MCP result.** The list holds at most fifty
   sessions, a session body at most 64 KiB, and an over-long transcript is trimmed
   **from the front** with a line saying how much was dropped — the newest message is
   the one a client needs.
5. **A listing that cannot be built is empty, not an error.** Failing
   `resources/list` would hide the tools behind one broken listing; the client still
   has everything it had before.
6. **Resources are read-only.** There is no `resources/write`: the tools are the
   write path, and they already carry risk grading and confirmation.

## Consequences

- A client can now pull a session as one document instead of paging, and can list
  what is available before asking.
- Nothing new is exposed that the tools did not already expose: the same
  `session/list` and `session/get` operations back both surfaces.
- **Not done, and named**: MCP *prompts* (server-defined prompt templates),
  *sampling* (the server asking the client's model to generate), *elicitation* (the
  server asking the user a question through the client), and per-tool approval
  granularity for MCP tools. Each is its own decision, and two of them change who is
  allowed to ask whom for what.
