/**
 * Built-in local OCR is the first reader of every image that enters a model
 * context. One pure decision answers, for one image payload, whether the model
 * gets the OCR text instead of the picture or the picture itself:
 *
 *   read the image locally -> text block, image dropped
 *   engine unavailable / failed / empty / vision-only -> image reaches vision
 *
 * Callers own the bytes and the I/O: the resolver behind `image.ocr` spawns the
 * engine. This module owns only the ordering and the fallback rule, so the
 * prompt path, steer payload, restored attachments and tool results cannot
 * drift into a second ladder.
 *
 * `vision` is the model's own capability, not a caller preference: a model
 * without vision never receives an image, and a failed engine cannot resurrect
 * one.
 */
export type ImageFirstReadingReader = (input: {
  data: string;
  mimeType: string;
}) => Promise<{ text?: string } | undefined>;

export type ImageFirstReading =
  | { kind: "text"; text: string }
  | { kind: "image" }
  | { kind: "none" };

/** The `[Local OCR BEGIN <label>]` … `[Local OCR END <label>]` block every image reading carries. */
export function localOcrBlock(label: string, text: string): string {
  return `[Local OCR BEGIN ${label}]\n${text}\n[Local OCR END ${label}]`;
}

/**
 * Reduce one image payload to the content the model should receive.
 *
 * `label` names the image in the OCR text (a file name where one exists, the
 * MIME type otherwise) so the model can tell two readings apart.
 *
 * Outcomes: `text` — the model gets the local reading instead of the picture;
 * `image` — the engine produced nothing usable and the model can see, so the
 * picture goes through exactly as it did before local OCR existed; `none` —
 * nothing usable and the model cannot see, so the block is dropped.
 */
export async function readImageFirst(
  image: { data: string; mimeType?: string },
  vision: boolean,
  label: string,
  read: ImageFirstReadingReader,
): Promise<ImageFirstReading> {
  try {
    const result = await read({
      data: image.data,
      mimeType: image.mimeType || "image/png",
    });
    const text = typeof result?.text === "string" ? result.text.trim() : "";
    if (text) return { kind: "text", text: localOcrBlock(label, text) };
  } catch {
    // A failed engine is not a failed turn: the image still reaches vision
    // exactly as it did before local OCR existed.
  }
  return vision ? { kind: "image" } : { kind: "none" };
}

/**
 * Apply the same decision to a list of image blocks, replacing each image with
 * its OCR text when the reading succeeded. `labelOf` names each image in its
 * OCR text; the MIME type is the default.
 */
export async function readImagesFirst<T extends { type: "image"; data: string; mimeType: string }>(
  blocks: readonly T[],
  vision: boolean,
  labelOf: (block: T) => string,
  read: ImageFirstReadingReader,
): Promise<Array<T | { type: "text"; text: string }>> {
  const out: Array<T | { type: "text"; text: string }> = [];
  for (const block of blocks) {
    const reading = await readImageFirst(block, vision, labelOf(block) || block.mimeType, read);
    if (reading.kind === "text") out.push({ type: "text", text: reading.text });
    else if (reading.kind === "image") out.push(block);
  }
  return out;
}
