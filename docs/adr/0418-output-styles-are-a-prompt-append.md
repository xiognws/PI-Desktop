# ADR 0418 — An output style is a prompt append, not a new prompt section

## Status

Accepted (2026-11-30).

## Context

"How it answers" is a per-person preference that every mature agent exposes: the
same work written concisely, or written with the reasoning shown. In this tree the
only lever was a file — `SYSTEM.md` replaces the persona and `APPEND_SYSTEM.md`
appends to it — which is the right shape for a project convention and the wrong
one for a preference someone flips in Settings.

The kernel already accepts that pair as **resolved text** from the host
(`customSystemPrompt { replace, append }`), which means the style does not need a
new prompt section, a new parameter, or a kernel change at all.

## Decision

An output style is one paragraph appended to `customSystemPrompt.append`.

1. **The catalog lives in `packages/shared/src/output-styles.ts`** with three
   styles: `default` (no text), `concise`, `explanatory`. Prompt text is English
   because the model reads it; the label the user sees comes from the locale
   catalogs.
2. **The user's own file reads first.** The style is appended after
   `APPEND_SYSTEM.md`, so someone who wrote their own instructions outranks a
   picker — the same precedence the file-based mechanism already promises.
3. **A style changes how an answer reads, never what is allowed.** The prompt text
   says so, and the unit test asserts it: no style grants a tool, relaxes
   approval, or touches the output protocol. A style that could grant capability
   would be a security surface disguised as a preference.
4. **It is an installation setting, not a session field.** Absent means
   `default`. A per-session override needs a new session column and a migration;
   that is a separate change and nothing here precludes it.
5. **Unknown values resolve to `default`** rather than to a half-configured style,
   so an older build reading a newer settings file degrades to no style.

## Alternatives

- **A new kernel prompt section (`outputStyle`).** Rejected: the kernel would need
  a catalog, the catalog would need translations, and two mechanisms
  (`APPEND_SYSTEM.md` and a style) would both claim the same slot.
- **Replace the persona (`customSystemPrompt.replace`).** Rejected: a style is not
  a persona. Replacing would drop the product's operational rules, which is the
  exact failure the custom-prompt design already avoids.
- **Per-session style in the composer.** Deferred, not rejected: it needs a
  session column, a migration and a composer control, and no current complaint
  asks for it.

## Consequences

- Switching styles costs one settings write; the next turn's prompt carries a
  different paragraph. No restart, no runtime rebuild.
- The style is invisible in the transcript — it is prompt text, not a row. The
  Settings row and the composed prompt are the only places to look.
- Adding a style is one string in the catalog plus one option in the picker; the
  translations are the only work that scales with locale count.
