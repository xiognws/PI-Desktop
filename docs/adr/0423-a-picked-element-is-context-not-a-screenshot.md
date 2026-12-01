# ADR 0423 — A picked element is context, not a screenshot

- **Status:** Accepted
- **Date:** 2026-12-01
- **Supersedes:** —
- **Related:** G14 in `docs/spec/01-product/03-capability-parity.md`

## Context

The embedded browser is a `WebContentsView` owned by the main process. It shows
whatever the user is building — a local dev server, a docs page, a preview. When
they want a change, the only way to name the thing they are looking at is to
describe it in words ("the blue Save button in the header"), and the agent reads
the files and guesses which element that is.

Cursor's design mode and Amp's portals solve this by letting the user point at an
element and attaching what they pointed at to the next message. That is the whole
feature: precise addressing, and no guessing on either side.

The page is arbitrary third-party HTML. It may have its own globals, its own
framework, its own event handlers, and it is not ours to modify.

## Decision

**The picker is injected while armed, and it reports through the console channel.**

1. **Injection, not a preload.** A preload would run in every page the user
   browses, for the lifetime of the view. Injection runs only between the moment
   picking is armed and the moment a pick lands (or Escape), and it disappears
   with the next navigation because the document it lived in is gone.
2. **The return path is `console-message`.** The pane already forwards that
   channel; one reserved prefix (`__PI_PICK__`) turns an existing pipe into the
   return path. No polling timer, no preload, no extra IPC channel for the page
   itself.
3. **The payload is data.** A pick carries a CSS selector, a tag, a readable
   label, bounded visible text, the border box, and eight computed styles. The
   agent can find the element and see how it looks; nothing in it executes when
   read again.
4. **A pick that cannot be resolved is refused.** If the reported payload has no
   selector, parsing returns `null` and the user stays in picking mode. Handing
   the agent a half-filled annotation is worse than handing it nothing.
5. **The annotation is inserted as composer context, and the user still writes
   the sentence.** `annotationPrompt()` produces a `<selected-element>` block that
   goes into the draft; the user's instruction is unaffected. The pick is not a
   message on its own and does not send anything.
6. **One pick per arming.** The console listener is removed as soon as a pick or
   a cancel arrives, so the mode cannot silently keep swallowing clicks on a page
   the user has moved on from.

The definitions live in `packages/shared/src/browser-annotation.ts` because both
sides of the IPC boundary need the same bounds and the same prompt block: the main
process parses, the renderer formats.

## Consequences

- The feature needs no Plugin SDK change and no new page-side capability; it is
  the existing view plus a script it can remove.
- Picking is only meaningful while the browser view is showing. Arming it with no
  page open returns `ok: false` and changes nothing.
- Bounded fields (selector 400 chars, text 240, eight styles) mean an annotation
  can never dominate a prompt.
- The annotation carries no image. A screenshot would be larger, less precise,
  and would put a picture in a text turn; the selector and box say more, and the
  agent can ask for a screenshot if it needs one.
- A page that blocks `console.log` output, or a view that is mid-navigation, ends
  the mode without a pick. The renderer treats a cancel as "mode over" and tells
  the user, rather than waiting.
