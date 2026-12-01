# ADR 0428 — Permission profiles are named rules above the modes

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G4 in `docs/spec/01-product/03-capability-parity.md`

## Context

The product has permission **modes** (`ask`, `accept-edits`, `auto`), a contract-mode
tool allowlist above them, per-session grants, and a risk classification. Those answer
"how much should this session ask overall" and "is this call dangerous".

They cannot answer the rules a team actually writes down:

- "never write under `infra/`, whatever the mode"
- "`git push` always asks, even in auto"
- "fetching from `*.internal.example` is fine; anything else asks"
- "the base set of rules, plus two exceptions for this project"

Those are not modes — they are rules with a scope, and a second copy of them written
into every session's mode is exactly the drift this repository already forbids.

## Decision

**A named profile is a list of scoped rules; it may extend another; the active
profile is applied on top of the built-in evaluation.**

1. **The model.** `{ id, extends?, rules[] }`, each rule `{ tool | "*", decision:
   allow | ask | deny, paths[]?, domains[]? }`. A rule with neither scope applies to
   the tool wherever it runs; a rule with both needs both to match.
2. **Inheritance is parent-first, child-wins.** `resolve` walks `extends` and returns
   the chain child-first, and the first matching rule in that order decides — the
   specific defeats the general, which is what "extends" means to whoever writes it.
3. **A broken chain resolves to nothing.** A missing parent, a cycle, or a chain
   longer than eight links yields no profile rather than a partial one: half a rule
   set that silently drops the `deny` at the end is worse than no rule set.
4. **Composition is one-directional.** `apply_profile_rule` lets a profile narrow
   freely — `deny` beats any built-in allow — and widen only where the built-in path
   was not already denying. A profile that says `allow` for `Write` in Plan mode still
   gets the contract mode's deny, because the allowlist runs above every profile.
5. **`ask` means "no automatic answer".** It removes an automatic allow and hands the
   call to the existing card path; it does not create a new kind of decision.
6. **The decision names its reason.** `permissions.evaluate` now returns the profile
   id, rule index and decision that fired, so a card or a log can say *why* rather
   than "denied by policy".
7. **Matching reads the call, not the workspace.** A path rule matches the path the
   tool call names; a domain rule matches the host a URL names. Globs are matched
   with `literal_separator`, so `infra/*` never matches `infra/a/b.tf` accidentally,
   and `*.internal.example` matches both the bare domain and its subdomains.

Storage is the `app` settings object — `permissionProfiles` and
`activePermissionProfile` — because that is where `defaultPermissionMode` already
lives and where the settings page reads from.

## Consequences

- A team can express its rules once and switch between them, without inventing a mode
  per policy.
- Profiles cannot weaken a boundary the product refuses: the composition is tested for
  exactly that, including the contract-mode case.
- A malformed profile is skipped rather than fatal, so one broken entry does not cost
  the user every other rule they wrote.
- The settings **page** for editing profiles is the next slice; until it exists the
  object is edited in the settings file, which is why the shape is documented here and
  in the parity row.
- Per-session profile selection is not implemented: the active profile is app-wide,
  matching how `defaultPermissionMode` behaves today.
