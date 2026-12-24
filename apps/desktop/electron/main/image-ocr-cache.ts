/**
 * Content-addressed local OCR cache.
 *
 * Images are read when the Composer imports them, long before the user sends
 * the turn. The result is keyed by the SHA-256 of the decoded bytes, so a path
 * change, a re-paste or a session switch cannot hand the model an OCR result
 * for different pixels. A failure is never cached: send-time retries with the
 * normal path, and a model with vision still receives the image.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

import { MAX_OCR_IMAGE_BYTES } from "@pi-desktop/shared";
import { ocrImageBytes } from "./image-ocr.ts";

export type ImageOcrState = "working" | "ready" | "failed";
export type ImageOcrStatus = { sessionId: string; path: string; state: ImageOcrState };

type OcrReader = (data: string, mimeType?: string) => Promise<{ text: string }>;
type StatusSink = (event: ImageOcrStatus) => void;

let statusSink: StatusSink | null = null;

/** The window installs this sink so chips can show progress without polling. */
export function setImageOcrStatusSink(sink: StatusSink | null): void {
  statusSink = sink;
}

function publish(sessionId: string, path: string, state: ImageOcrState): void {
  if (sessionId && statusSink) statusSink({ sessionId, path, state });
}

const MAX_ENTRIES = 32;
/** A paste of many screenshots must not spawn one engine per file. */
const PREWARM_CONCURRENCY = 2;

const cache = new Map<string, string>();
const inFlight = new Map<string, Promise<string>>();
const queue: Array<() => Promise<void>> = [];
let active = 0;

function hashOf(data: string): string {
  return createHash("sha256").update(Buffer.from(data, "base64")).digest("hex");
}

function remember(hash: string, text: string): string {
  const trimmed = text.trim();
  cache.delete(hash);
  cache.set(hash, trimmed);
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return trimmed;
}

/** Read once per distinct byte payload; concurrent callers share the promise. */
export function ocrImageBytesCached(
  data: string,
  mimeType = "image/png",
  read: OcrReader = ocrImageBytes,
): Promise<{ text: string }> {
  const hash = hashOf(data);
  const hit = cache.get(hash);
  if (hit !== undefined) return Promise.resolve({ text: hit });
  const pending = inFlight.get(hash);
  if (pending) return pending.then((text) => ({ text }));

  const running = read(data, mimeType)
    .then(({ text }) => remember(hash, text))
    .finally(() => inFlight.delete(hash));
  inFlight.set(hash, running);
  return running.then((text) => ({ text }));
}

function drain(): void {
  while (active < PREWARM_CONCURRENCY && queue.length > 0) {
    const job = queue.shift();
    if (!job) break;
    active += 1;
    void job().finally(() => {
      active -= 1;
      drain();
    });
  }
}

/**
 * Best-effort background read of images that just entered the composer.
 * Invalid paths, non-files and oversized images are skipped; a failed engine
 * leaves the payload uncached so the send path can try again.
 */
export function prewarmImageOcrFiles(
  files: readonly { path?: unknown; kind?: unknown; mimeType?: unknown }[],
  read: OcrReader = ocrImageBytes,
  sessionId = "",
): void {
  for (const file of files) {
    const path = typeof file.path === "string" ? file.path : "";
    const kind = String(file.kind ?? "");
    const mime = String(file.mimeType ?? "").toLowerCase();
    if (!path || (kind !== "image" && !mime.startsWith("image/"))) continue;
    queue.push(async () => {
      try {
        const info = await stat(path);
        if (!info.isFile() || info.size > MAX_OCR_IMAGE_BYTES) return;
        publish(sessionId, path, "working");
        const bytes = await readFile(path);
        await ocrImageBytesCached(bytes.toString("base64"), mime || "image/png", read);
        publish(sessionId, path, "ready");
      } catch {
        // Prewarming is an optimization. The send path owns error reporting.
        publish(sessionId, path, "failed");
      }
    });
  }
  drain();
}
