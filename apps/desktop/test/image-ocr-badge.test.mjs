/**
 * The badge is applied to imperatively painted chips. This exercises the real
 * mapping from the OCR event's path to the chip's token, including the case
 * where a stale event must not decorate a different image.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { applyImageOcrBadges } from "../src/features/chat/composer/image-ocr-badge.ts";

const chip = (token) => ({ dataset: { token } });
const images = [
  { token: "@a", path: "D:/data/tmp/shot-a.png" },
  { token: "@b", path: "D:/data/tmp/shot-b.png" },
];
const labels = {
  working: "OCR 识别中",
  ready: "OCR 已识别",
  failed: "OCR 识别失败",
};

test("each chip shows only its own image's OCR state", () => {
  const first = chip("@a");
  const second = chip("@b");
  const removed = chip("@removed");
  const root = { querySelectorAll: () => [first, second, removed] };
  const states = new Map([
    ["D:/data/tmp/shot-a.png", "working"],
    ["D:/data/tmp/shot-b.png", "failed"],
    ["D:/data/tmp/other.png", "ready"],
  ]);

  applyImageOcrBadges(root, images, states, labels);

  assert.deepEqual(first.dataset, { token: "@a", ocrStatus: "working", ocrLabel: "OCR 识别中" });
  assert.deepEqual(second.dataset, { token: "@b", ocrStatus: "failed", ocrLabel: "OCR 识别失败" });
  assert.deepEqual(removed.dataset, { token: "@removed" });
});

test("a cleared status removes the badge from a still-visible chip", () => {
  const first = chip("@a");
  const root = { querySelectorAll: () => [first] };
  applyImageOcrBadges(root, images, new Map([["D:/data/tmp/shot-a.png", "ready"]]), labels);
  assert.equal(first.dataset.ocrStatus, "ready");

  applyImageOcrBadges(root, images, new Map(), labels);
  assert.equal("ocrStatus" in first.dataset, false);
  assert.equal("ocrLabel" in first.dataset, false);
});
