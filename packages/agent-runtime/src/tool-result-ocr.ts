/**
 * Tool results may carry image bytes (browser screenshots, MCP images, Read on
 * an image file). Local OCR is their first reader, just as it is for user
 * attachments: the model receives text and the image block is dropped.
 *
 * Pure so the policy can be tested without a runtime, a provider, or an engine.
 */
export type ToolResultImageBlock = {
  type: "image";
  data: string;
  mimeType: string;
};

export type OcrToolImageReader = (input: {
  data: string;
  mimeType: string;
}) => Promise<{ text?: string }>;

export async function ocrToolResultImages(
  blocks: ToolResultImageBlock[],
  vision: boolean,
  read: OcrToolImageReader,
): Promise<Array<ToolResultImageBlock | { type: "text"; text: string }>> {
  const out: Array<ToolResultImageBlock | { type: "text"; text: string }> = [];
  for (const block of blocks) {
    try {
      const result = await read({ data: block.data, mimeType: block.mimeType });
      const text = typeof result?.text === "string" ? result.text.trim() : "";
      if (text) {
        out.push({ type: "text", text: `[Local OCR: ${block.mimeType}]\n${text}` });
        continue;
      }
    } catch {
      // A failed engine is not a failed turn: see the vision fallback below.
    }
    if (vision) out.push(block);
  }
  return out;
}
