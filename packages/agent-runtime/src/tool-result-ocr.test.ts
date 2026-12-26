import { describe, expect, it } from "vitest";

import { ocrToolResultImages } from "./tool-result-ocr.js";

const shot = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };

describe("ocrToolResultImages", () => {
  it("replaces tool image bytes with local OCR text", async () => {
    const out = await ocrToolResultImages([shot], true, async () => ({
      text: "  允许编辑  ",
    }));
    expect(out).toEqual([
      { type: "text", text: "[Local OCR BEGIN image/png]\n允许编辑\n[Local OCR END image/png]" },
    ]);
  });

  it("keeps the image only when OCR fails and the model can see", async () => {
    const keep = await ocrToolResultImages([shot], true, async () => {
      throw new Error("engine missing");
    });
    expect(keep).toEqual([shot]);
    const drop = await ocrToolResultImages([shot], false, async () => ({}));
    expect(drop).toEqual([]);
  });

  it("does not send empty OCR text to the model", async () => {
    const out = await ocrToolResultImages([shot], false, async () => ({ text: "  " }));
    expect(out).toEqual([]);
  });
});
