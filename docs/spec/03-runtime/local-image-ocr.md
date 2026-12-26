# Local OCR first for image prompts

This supplements [the agent runtime](02-agent-runtime.md).
It changes which reader sees an image in a prompt; it does not change provider
wire formats, attachment-root permissions, storage schema, or the user's draft.

## Contract

Every `agent.prompt` carrying an image attachment is prepared in Electron main,
before the request leaves for the runtime, so the same rule applies to every
profile, session, and skill:

1. The attachment's bytes are read by the bundled local engine (Windows:
   `resources/ocr/rusto.exe` with the three PP-OCRv6 Tiny model files under
   `resources/ocr/models/`). Images up to 30 MB (`MAX_OCR_IMAGE_BYTES`) are
   read locally, independent of the provider's 10 MB inline transport bound.
   The original image is used at 1x; no upscaling.
2. Successful OCR replaces that attachment in the model prompt with a
   `[Local OCR BEGIN <name>]` … `[Local OCR END <name>]` text block (one
   line per marker; the recognized text sits between them). An inline
   `@path` token is replaced in place; otherwise the block is appended after
   the user's words. The image attachment is removed and `supportsVision` is
   set to `false` for that turn.
3. If the engine is missing, times out, or returns no text, the original
   attachment remains and the existing vision transport decides what happens.
   A local failure never drops a user's image or fails the turn.
4. Only an explicit in-session user complaint promotes that one turn back to
   the vision model: `用视觉模型重看`, `OCR 识别错了`, `图片识别错了` and their
   close variants. The phrase is removed from the model prompt and the image
   attachments are left untouched.

5. Tool result images (browser screenshots, MCP image blocks, `Read` on an
   image file) follow the same rule: the runtime sends the bytes to the host's
   `image.ocr` method and the model receives a `[Local OCR BEGIN <mimeType>]`
   … `[Local OCR END <mimeType>]` text block. If
   the engine fails, the image is kept only when that model can actually see
   images.
6. The durable user message is prepared from the same result as the provider
   request, so the transcript shows OCR text at the original `@path` position
   instead of the raw path, and the image chip is removed when its bytes were
   read locally.

Scratch files created for the engine live under `<dataDir>/tmp` and are removed
on success and failure. No image bytes are sent to a network service by this
path.

## Input-time prewarm

When the Composer imports or pastes a file, Electron main starts local OCR in
the background and stores the text in a content-addressed cache (SHA-256 of the
decoded bytes). A later `agent.prompt` with the same bytes reads the cached
text instead of running the engine, so the 2–5 s engine cost is paid while the
user is still typing. No new IPC channel is needed: both import paths already
cross `composer/importFiles` or `composer/pasteFiles`.

Exception contract:

| Condition | Behavior |
|---|---|
| Engine missing, timeout, empty text | No cache entry; send-time retries normally, keeping the image for a vision-capable model on failure |
| Same image imported twice or pasted concurrently | One engine call per byte payload; concurrent callers share the in-flight promise |
| Many images at once | At most two engine processes run; the rest wait in a bounded queue |
| File replaced at the same path | New bytes produce a new hash; stale OCR cannot be reused |
| Attachment removed before send | The cached entry expires from a 32-entry LRU; no transcript or prompt changes |
| Oversized image (>30 MB), missing path | Prewarm skips the file; send-time OCR also skips, and non-vision models keep the existing text-reference path |
| User says the OCR was wrong | The vision-retry phrase wins; cached OCR is ignored and the image block is kept |

The window shows a compact badge on each image chip while prewarming:
`working`, `ready` or `failed`, localized in every shipped locale. The events
are keyed by the same composer path and session the chip belongs to, so a
different session or a removed chip never picks up another image's status.
Restart clears the cache, so a restored draft falls back to the send-time OCR
path and shows no badge until it is imported again.

## E2E-ATTACHMENTS-local-ocr-first

- **Preconditions:** Isolated desktop profile and workspace; local mock provider
  with image input enabled; a screenshot fixture containing readable Chinese UI
  text; a second run with the OCR resources renamed away.
- **Steps:** Attach the screenshot with text before and after it, send it, then
  send `OCR 识别错了，再看一次` with the same image. Ask a tool that returns an
  image (browser screenshot or Read on an image file) and inspect the provider
  request. Repeat with the OCR resources renamed away.
- **Expected:** The first prompt reaches the provider with OCR text and no image
  block; the inline position is preserved, and the persisted user message holds
  the same OCR text instead of `@path`. Tool results contribute OCR text and no
  image block. The complaint turn reaches the provider with the original image
  block and without the control phrase. With the engine missing, the image block
  is preserved for a vision-capable model and the turn still succeeds.
- **Specs:** This document; 03-runtime/02-agent-runtime.
