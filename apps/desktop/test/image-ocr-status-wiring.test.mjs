/**
 * Source contract for the per-image OCR badge. The event can compile and still
 * be invisible if any one of these places is missing, so assert the whole path
 * from the protocol channel down to the chip's CSS.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const read = (relative) => readFileSync(resolve(root, relative), "utf8");

test("the protocol owns the event channel and the preload whitelist derives from it", () => {
  const protocol = read("packages/shared/src/protocol.ts");
  assert.match(protocol, /imageOcrStatus:\s*"pi-desktop\/event\/imageOcrStatus"/);
  assert.match(protocol, /export const IPC_WHITELIST[\s\S]*?Object\.values\(IPC\.event\)/);
});

test("main publishes status for both composer import paths", () => {
  const source = read("apps/desktop/electron/main/ipc/workspace-ipc.ts");
  assert.match(source, /setImageOcrStatusSink\(/);
  assert.match(source, /webContents\.send\(IPC\.event\.imageOcrStatus, status\)/);
  assert.equal((source.match(/prewarmImageOcrFiles\([^;]*sessionId\)/g) ?? []).length, 4);
});

test("the cache emits working, ready and failed", () => {
  const source = read("apps/desktop/electron/main/image-ocr-cache.ts");
  for (const state of ["working", "ready", "failed"]) {
    assert.match(source, new RegExp(`publish\\(sessionId, path, "${state}"\\)`));
  }
});

test("renderer listens, stores and paints the badge on each image chip", () => {
  const api = read("apps/desktop/src/lib/api.ts");
  assert.match(api, /onImageOcrStatus:/);
  assert.match(api, /IPC\.event\.imageOcrStatus/);

  const hook = read("apps/desktop/src/features/chat/composer/hooks/useComposerImagePreview.ts");
  assert.match(hook, /api\.onImageOcrStatus/);
  assert.match(hook, /ocrStates,/);

  const input = read("apps/desktop/src/features/chat/composer/ComposerInput.tsx");
  assert.match(input, /applyImageOcrBadges\(editor,/);
  for (const key of ["working", "ready", "failed"]) {
    assert.match(input, new RegExp(`chat\\.imageOcr\\.${key}`));
  }
  const helper = read("apps/desktop/src/features/chat/composer/image-ocr-badge.ts");
  assert.match(helper, /dataset\.ocrStatus\s*=/);
  assert.match(helper, /states\.get\(reference\.path\)/);
});

test("every locale and the chip stylesheet have the badge copy", () => {
  for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "pt-BR", "tr"]) {
    const source = read(`packages/i18n/src/locales/${locale}/index.ts`);
    assert.match(source, /imageOcr:\s*\{[\s\S]*?working:[\s\S]*?ready:[\s\S]*?failed:/);
  }
  const css = read("apps/desktop/src/styles/composer.css");
  assert.match(css, /\.composer-chip\[data-ocr-status\]::after\s*\{[\s\S]*?content: attr\(data-ocr-label\)/);
  assert.match(css, /\[data-ocr-status="failed"\]::after/);
});
