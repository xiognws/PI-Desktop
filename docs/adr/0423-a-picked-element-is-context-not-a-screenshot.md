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
6. **Arming lasts until the user ends it.** A pick does not disarm; Escape in the
   page, or the command again, does. See the amendment below.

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

## Amendment — several elements in one message

The first version disarmed after one pick, on the theory that a second click would
be an accident. In use the opposite is true: three broken rows in one table are
one instruction, and `/pick` three times is three round trips that each move the
caret. A pick now keeps the picker armed, and each one appends a block to the
draft:

- **The draft accumulates.** `appendAnnotationBlock()` puts the new block under
  the user's text and leaves the caret where the user was, so the instruction
  stays on top and stays the thing being read.
- **The same element twice is one fact.** Same page and same selector means the
  block is already there; nothing is added.
- **Eight elements is the cap.** Past that the context crowds out the instruction
  the context was meant to clarify, so the ninth pick changes nothing.
- **The host owns "is it armed?"** A renderer-side flag would drift from the page
  it describes, so arming is a toggle in `BrowserHost` keyed by session and tab,
  and Escape in the page clears it through the same path as the command.

## Amendment — the session keeps what it pointed at

Sending the message used to take the annotation with it. The element usually comes
back — fixed, then checked, then asked about again — and by the second question the
user was re-picking the same button. Each pick is now also recorded for its session:

- **A strip above the input** lists the elements that session has pointed at, most
  recent first. Clicking one puts its block back into the draft; `×` forgets that
  one; the strip's own control clears the list.
- **It lives in the composer's own store**, not the central app store: this is one
  feature's scratch state, keyed by session, capped at twenty elements per session.
- **It does not survive a restart.** A selector that outlives the document it was
  generated from addresses nothing, and a stale entry in a fresh session would be a
  trap rather than a convenience. The list is offered while the page it describes is
  plausibly still open.
- **Sending does not clear it**, which is the point of the amendment.
