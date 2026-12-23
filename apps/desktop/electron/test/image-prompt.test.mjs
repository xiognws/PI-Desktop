/**
 * Local OCR is the first reader of every image. These tests pin the turn-level
 * policy: OCR text replaces image bytes, a failed engine keeps the image for
 * the model, and the user's in-session complaint is the only thing that
 * promotes a turn to the vision model.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const {
  prepareImagePrompt,
  stripVisionRetry,
  wantsVisionRetry,
} = await import("../main/image-prompt.ts");

const image = (extra = {}) => ({
  path: "C:/tmp/shot.png",
  name: "shot.png",
  kind: "image",
  mimeType: "image/png",
  data: "aGVsbG8=",
  ...extra,
});

test("image bytes become OCR text and the image block is removed", async () => {
  const params = {
    content: "看看这个",
    attachments: [image({ inlinePath: "@C:/tmp/shot.png" })],
    supportsVision: true,
  };
  const result = await prepareImagePrompt(params, async () => ({
    text: "智能模式\nPI-Desktop-main",
  }));
  assert.equal(result.ocrCount, 1);
  assert.equal(result.failedCount, 0);
  assert.equal(result.visionRetry, false);
  assert.equal(result.params.supportsVision, false);
  assert.deepEqual(result.params.attachments, []);
  assert.match(result.params.content, /Local OCR: shot\.png/);
  assert.match(result.params.content, /PI-Desktop-main/);
  assert.doesNotMatch(result.params.content, /@C:\/tmp\/shot\.png/);
});

test("an inline @path token is replaced in place", async () => {
  const result = await prepareImagePrompt(
    {
      content: "看 @C:/tmp/shot.png 这里",
      attachments: [image({ inlinePath: "@C:/tmp/shot.png" })],
      supportsVision: true,
    },
    async () => ({ text: "按钮文字" }),
  );
  assert.equal(result.params.content, "看 [Local OCR: shot.png]\n按钮文字 这里");
  assert.equal(result.params.supportsVision, false);
});

test("a trailing image is appended after the user's words", async () => {
  const result = await prepareImagePrompt(
    { content: "这是什么", attachments: [image()] },
    async () => ({ text: "允许编辑" }),
  );
  assert.equal(result.params.content, "这是什么\n\n[Local OCR: shot.png]\n允许编辑");
});

test("an engine failure keeps the original image attachment", async () => {
  const attachment = image();
  const result = await prepareImagePrompt(
    { content: "读图", attachments: [attachment] },
    async () => {
      throw new Error("engine missing");
    },
  );
  assert.equal(result.ocrCount, 0);
  assert.equal(result.failedCount, 1);
  assert.deepEqual(result.params.attachments, [attachment]);
  assert.equal(result.params.content, "读图");
  assert.equal("supportsVision" in result.params, false);
});

test("the user's complaint promotes this turn to the vision model", async () => {
  assert.equal(wantsVisionRetry("这张图用视觉模型重看"), true);
  assert.equal(wantsVisionRetry("OCR 识别错了"), true);
  assert.equal(wantsVisionRetry("帮我看看这张图"), false);
  const params = { content: "OCR 识别错了，再看一次", attachments: [image()] };
  const result = await prepareImagePrompt(params, async () => {
    throw new Error("must not be called");
  });
  assert.equal(result.visionRetry, true);
  assert.equal(result.ocrCount, 0);
  assert.deepEqual(result.params.attachments, params.attachments);
  assert.equal(result.params.content, "，再看一次");
  assert.equal(stripVisionRetry("OCR 识别错了"), "");
});

test("text-only prompts are untouched", async () => {
  const params = { content: "你好" };
  const result = await prepareImagePrompt(params, async () => ({ text: "x" }));
  assert.deepEqual(result.params, params);
  assert.equal(result.ocrCount, 0);
});
