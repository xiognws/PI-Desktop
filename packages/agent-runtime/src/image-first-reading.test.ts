import { describe, expect, it, vi } from "vitest";

import {
  localOcrBlock,
  readImageFirst,
  readImagesFirst,
  type ImageFirstReadingReader,
} from "./image-first-reading.js";

const shot = { data: "aGVsbG8=", mimeType: "image/png" };

describe("readImageFirst", () => {
  it("returns the local OCR text block and suppresses the raw image", async () => {
    const read = vi.fn<ImageFirstReadingReader>(async () => ({ text: "  允许编辑  " }));
    const reading = await readImageFirst(shot, true, "shot.png", read);

    expect(read).toHaveBeenCalledWith(shot);
    expect(reading.kind).toBe("text");
    // The block is what the caller hands to the model in place of the image.
    if (reading.kind !== "text") throw new Error("expected text reading");
    expect(reading.text).toBe(localOcrBlock("shot.png", "允许编辑"));
    expect(reading.text).toBe("[Local OCR BEGIN shot.png]\n允许编辑\n[Local OCR END shot.png]");
  });

  it("defaults a missing MIME type to image/png", async () => {
    const read = vi.fn<ImageFirstReadingReader>(async () => ({ text: "ok" }));
    const reading = await readImageFirst({ data: shot.data }, true, "shot.png", read);

    expect(read).toHaveBeenCalledWith({ data: shot.data, mimeType: "image/png" });
    expect(reading).toEqual({
      kind: "text",
      text: "[Local OCR BEGIN shot.png]\nok\n[Local OCR END shot.png]",
    });
  });

  it("falls back to the image when the reader throws", async () => {
    const reading = await readImageFirst(shot, true, "shot.png", async () => {
      throw new Error("engine missing");
    });
    expect(reading).toEqual({ kind: "image" });
  });

  it.each([
    ["undefined", async () => undefined],
    ["empty result", async () => ({})],
    ["empty text", async () => ({ text: "" })],
    ["whitespace-only text", async () => ({ text: "  \n\t " })],
    ["non-string text", async () => ({ text: 42 })],
  ])("falls back to the image on %s", async (_name, read) => {
    expect(await readImageFirst(shot, true, "shot.png", read as ImageFirstReadingReader)).toEqual({
      kind: "image",
    });
  });

  // `vision` is the model's capability, not an OCR-opt-out: a successful local
  // reading wins even for a vision-capable model. It only decides whether an
  // unsuccessful reading can pass the picture through (true) or must be dropped
  // (false, no vision fallback).
  it("successful OCR suppresses the image regardless of the vision flag", async () => {
    const read: ImageFirstReadingReader = async () => ({ text: "按钮文字" });
    const withVision = await readImageFirst(shot, true, "shot.png", read);
    const withoutVision = await readImageFirst(shot, false, "shot.png", read);
    expect(withVision).toEqual({ kind: "text", text: localOcrBlock("shot.png", "按钮文字") });
    expect(withoutVision).toEqual(withVision);
  });

  it("uses vision only when OCR produced nothing usable", async () => {
    const failing: ImageFirstReadingReader = async () => {
      throw new Error("engine missing");
    };
    const empty: ImageFirstReadingReader = async () => ({ text: "   " });
    expect(await readImageFirst(shot, true, "shot.png", failing)).toEqual({ kind: "image" });
    expect(await readImageFirst(shot, true, "shot.png", empty)).toEqual({ kind: "image" });
    expect(await readImageFirst(shot, false, "shot.png", failing)).toEqual({ kind: "none" });
    expect(await readImageFirst(shot, false, "shot.png", empty)).toEqual({ kind: "none" });
  });

  it("calls the reader even when the model cannot see", async () => {
    const read = vi.fn<ImageFirstReadingReader>(async () => ({ text: "读到了" }));
    expect(await readImageFirst(shot, false, "shot.png", read)).toEqual({
      kind: "text",
      text: "[Local OCR BEGIN shot.png]\n读到了\n[Local OCR END shot.png]",
    });
    expect(read).toHaveBeenCalledOnce();
  });
});

describe("readImagesFirst", () => {
  it("replaces successful readings with text and preserves order across mixed outcomes", async () => {
    const good = { type: "image" as const, data: "Z29vZA==", mimeType: "image/png" };
    const failed = { type: "image" as const, data: "ZmFpbA==", mimeType: "image/jpeg" };
    const empty = { type: "image" as const, data: "ZW1wdHk=", mimeType: "image/webp" };
    const text = { type: "text" as const, text: "already text" };
    const blocks = [text, good, failed, empty];
    // `readImagesFirst` accepts image blocks only; callers pass non-image
    // blocks through unchanged around the returned image readings.
    const isImageBlock = (
      block: (typeof blocks)[number],
    ): block is Extract<(typeof blocks)[number], { type: "image" }> => block.type === "image";
    const images = blocks.filter(isImageBlock);
    const read: ImageFirstReadingReader = async ({ data }) => {
      if (data === good.data) return { text: "  first  " };
      if (data === failed.data) throw new Error("engine missing");
      return { text: "  " };
    };

    const readings = await readImagesFirst(
      images,
      true,
      (block) => `label-${block.data}`,
      read,
    );
    let index = 0;
    const out = blocks.map((block) =>
      isImageBlock(block) ? (readings[index++] ?? block) : block,
    );

    expect(out).toEqual([
      text,
      { type: "text", text: localOcrBlock("label-Z29vZA==", "first") },
      failed,
      empty,
    ]);
  });

  it("drops unusable images when the model cannot see, keeping order", async () => {
    const good = { type: "image" as const, data: "Z29vZA==", mimeType: "image/png" };
    const failed = { type: "image" as const, data: "ZmFpbA==", mimeType: "image/jpeg" };
    const out = await readImagesFirst(
      [failed, good],
      false,
      () => "shot.png",
      async ({ data }) => (data === good.data ? { text: "ok" } : Promise.reject(new Error("down"))),
    );
    expect(out).toEqual([
      { type: "text", text: "[Local OCR BEGIN shot.png]\nok\n[Local OCR END shot.png]" },
    ]);
  });

  it("passes the block MIME type as the label when labelOf returns empty", async () => {
    const block = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/jpeg" };
    const out = await readImagesFirst([block], true, () => "", async () => ({ text: "ok" }));
    expect(out).toEqual([
      { type: "text", text: "[Local OCR BEGIN image/jpeg]\nok\n[Local OCR END image/jpeg]" },
    ]);
  });
});
