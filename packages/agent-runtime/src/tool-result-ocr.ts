/**
 * Tool results may carry image bytes (browser screenshots, MCP images, Read on
 * an image file). Local OCR is their first reader, just as it is for user
 * attachments: the model receives text and the image block is dropped.
 *
 * The OCR-versus-vision decision lives once, in `readImagesFirst`; this module
 * only adapts tool-result image blocks to it.
 */
import { readImagesFirst } from "./image-first-reading.js";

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
  return readImagesFirst(blocks, vision, (block) => block.mimeType, read);
}
