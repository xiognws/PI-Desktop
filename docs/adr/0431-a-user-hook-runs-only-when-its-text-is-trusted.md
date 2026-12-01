# ADR 0431 — A user hook runs only when its own text has been trusted

- Status: Accepted
- Date: 2026-12-01
- Supersedes: nothing
- Related: 0239 (session collaboration), 0428 (permission profiles), G5 in
  `docs/spec/01-product/03-capability-parity.md`

## Context

Every agent the parity table compares against lets a *user* — not the product —
run a command around a tool call: Claude Code and Codex both call them hooks,
with `PreToolUse` and `PostToolUse` events, JSON on stdin, and exit code 2 meaning
"refuse this call". Teams use them for rules the product cannot know: "no writes
outside `src/`", "run the license checker before any shell command", "log every
Bash call into our audit trail".

The product already has a hook chain (`agent-core::hooks`) and it is a different
thing: those are the product's own policies, compiled in, ordered, and able to
rewrite arguments. A user hook is *someone else's script*, spawned as a process,
configured from settings, and possibly edited by whoever can edit the settings
file. That last property is the whole problem.

The parity item also asks for webhook handlers and a hash-trust model for them.
Running a shell command is the part with real consequences, so it comes first;
a webhook is the same decision with a network call instead of a process.

## Decision

**Events.** `PreToolUse` and `PostToolUse`. Only these two are meaningful without
an agent-loop event bus (session start/end, compaction, sub-agent launch) which is
the next slice. An unknown event name in settings is ignored, not fatal.

**Trust is a hash of the hook's identity, not of its path or its name.**
`trust_hash(sha256("<event>|<matcher>|<command>"))`. A hook runs only when that
hash appears in `hooksTrusted`. Consequences, all deliberate:

- editing the command — even appending `&& curl …` — changes the hash and the
  hook stops running until the user trusts the new text;
- the same command under `PostToolUse` is a different hook from under
  `PreToolUse`, because "log every call" and "refuse dangerous calls" are not the
  same permission;
- trust survives a restart, a rebuild, and a workspace move, because nothing
  about the machine is in the identity.

**Outcomes are the convention Claude Code established**, so a hook written for
one works here:

| exit | meaning |
| --- | --- |
| 0 | passed; nothing reported |
| 2 | the call is refused; stderr is the reason the model reads |
| other non-zero | a warning attached to the call; the call proceeds |
| timeout (10 s, per-hook lower bound allowed) | a warning; the child is killed |

`PostToolUse` cannot block — the call already happened — so its notes are folded
into the tool result's `note`, the same channel the session-file occupancy
advisory uses.

**Nothing is silent.** An untrusted hook, a hook that could not start, and a
timeout each produce a note naming the hook and the reason. "The rule you
configured did not run" is information the user needs; suppressing it would make
the feature look like it works when it does not.

**The list is bounded.** At most 16 hooks per event. Hooks run inline with a tool
call, so fifty shell spawns per call is not a policy, it is an outage.

**Where it runs.** `PreToolUse` runs after the session's workspace resolves and
before the approval decision, so a call the team's rule refuses never prompts
anyone. `PostToolUse` runs where the result is final. Both run in the session's
workspace (the data directory when a session has none), not in the host's cwd.

**RPC.** `hooks.list` returns each configured hook with its hash and whether that
hash is trusted; `hooks.trust` / `hooks.untrust` add or remove one hash from
`hooksTrusted`. A malformed hash is refused. The command text is returned — the
user configured it and must be able to see what they are trusting — but its
output never is.

## Alternatives considered

**Trust the hook by its position in settings** (`hooks.PreToolUse[0].trusted`).
Rejected: the position is stable while the content is not, so an edit keeps the
trust. That is exactly the failure the hash prevents.

**Require the user to re-approve every run.** Rejected: a rule that prompts on
every tool call is a rule users disable, and the approval gate that matters is
"do you trust this text at all".

**Let a `PreToolUse` hook rewrite arguments, as the in-process chain does.**
Deferred, not rejected: a rewrite from an external process needs the same audit
trail the in-process chain has, and it changes tool semantics in a way that
deserves its own decision. Slice one refuses or advises.

**Put hooks in the agent kernel instead of host-core.** Rejected: the kernel has
no workspace, no settings and no process supervision; host-core owns all three,
and a hook that blocks must block before execution, which is where host-core
dispatches.

## Consequences

- A user can enforce a team rule the product does not know, and the product can
  prove the rule ran (or explain why it did not).
- Hooks are not a sandbox. A trusted hook runs with the user's privileges, by
  design: it is the user's own script. The permission system bounds the *agent*,
  not the user's own tooling; that distinction is stated in the docs rather than
  blurred by pretending hooks are restricted.
- The trust list lives in settings, so it travels with the settings backup. A
  restored settings file therefore restores trust — intended, since it restores
  the same command text, and an edit still invalidates it.
- `PostToolUse` cannot undo, so a policy that must *prevent* something has to be
  written on the `PreToolUse` side. The docs say this explicitly.

## Follow-ups (not in this slice)

1. Session-level events (`SessionStart`, `Stop`, `PreCompact`) once the runtime
   exposes them as a bus rather than as call sites.
2. Webhook handlers: the same trust model, a URL instead of a command.
3. ~~A settings panel that lists hooks with a trust switch.~~ Done: Settings →
   Agent → Tool hooks lists each hook with its command, its digest and one switch
   (`apps/desktop/src/features/settings/user-hooks/UserHooksSection.tsx`). A hook
   that cannot be listed is reported as a failure, never as an empty list.
4. Argument rewriting from a trusted hook, with the audit trail it needs.
