/**
 * Input-time OCR is only a latency optimization. These tests pin the rules
 * that keep it from changing what the model sees: one read per byte payload,
 * no cached failures, and no stale text after the file changes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const {
  ocrImageBytesCached,
  prewarmImageOcrFiles,
} = await import("../main/image-ocr-cache.ts");

const pngA = Buffer.from("image-alpha").toString("base64");
const pngB = Buffer.from("image-bravo").toString("base64");

test("identical bytes are read once and reused", async () => {
  let calls = 0;
  const read = async () => {
    calls += 1;
    return { text: "智能模式" };
  };
  assert.deepEqual(await ocrImageBytesCached(pngA, "image/png", read), {
    text: "智能模式",
  });
  assert.deepEqual(await ocrImageBytesCached(pngA, "image/png", read), {
    text: "智能模式",
  });
  assert.equal(calls, 1);
});

test("concurrent callers share the in-flight read", async () => {
  let calls = 0;
  const read = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { text: "允许编辑" };
  };
  const results = await Promise.all([
    ocrImageBytesCached(pngB, "image/png", read),
    ocrImageBytesCached(pngB, "image/png", read),
  ]);
  assert.deepEqual(results, [{ text: "允许编辑" }, { text: "允许编辑" }]);
  assert.equal(calls, 1);
});

test("a failed read is never cached", async () => {
  let calls = 0;
  const read = async () => {
    calls += 1;
    if (calls === 1) throw new Error("engine missing");
    return { text: "PI-Desktop-main" };
  };
  await assert.rejects(ocrImageBytesCached("ZmFpbA==", "image/png", read));
  assert.deepEqual(await ocrImageBytesCached("ZmFpbA==", "image/png", read), {
    text: "PI-Desktop-main",
  });
  assert.equal(calls, 2);
});

test("prewarm reads a composer image so the send path hits the cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ocr-cache-"));
  const file = join(dir, "shot.png");
  const bytes = Buffer.from("prewarmed-image");
  writeFileSync(file, bytes);
  let resolveRead;
  const seen = new Promise((resolve) => {
    resolveRead = resolve;
  });
  let calls = 0;
  const read = async (data) => {
    calls += 1;
    assert.equal(data, bytes.toString("base64"));
    resolveRead();
    return { text: "预读完成" };
  };
  try {
    prewarmImageOcrFiles(
      [{ path: file, kind: "image", mimeType: "image/png" }],
      read,
    );
    await seen;
    assert.deepEqual(
      await ocrImageBytesCached(bytes.toString("base64"), "image/png", read),
      { text: "预读完成" },
    );
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-images are ignored by prewarm", async () => {
  let calls = 0;
  prewarmImageOcrFiles(
    [{ path: "C:/does/not/exist.txt", kind: "file", mimeType: "text/plain" }],
    async () => {
      calls += 1;
      return { text: "should not happen" };
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, 0);
});

test("prewarm skips images above the 30 MB OCR bound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ocr-large-"));
  const file = join(dir, "huge.png");
  writeFileSync(file, "");
  truncateSync(file, 30_000_001);
  let calls = 0;
  try {
    prewarmImageOcrFiles(
      [{ path: file, kind: "image", mimeType: "image/png" }],
      async () => {
        calls += 1;
        return { text: "should not happen" };
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a prewarm failure leaves the send path free to retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ocr-fail-"));
  const file = join(dir, "shot.png");
  const bytes = Buffer.from("prewarm-failed-image");
  writeFileSync(file, bytes);
  let resolveRead;
  const seen = new Promise((resolve) => {
    resolveRead = resolve;
  });
  const failing = async () => {
    resolveRead();
    throw new Error("engine missing");
  };
  try {
    prewarmImageOcrFiles(
      [{ path: file, kind: "image", mimeType: "image/png" }],
      failing,
    );
    await seen;
    await new Promise((resolve) => setTimeout(resolve, 10));
    let calls = 0;
    const result = await ocrImageBytesCached(bytes.toString("base64"), "image/png", async () => {
      calls += 1;
      return { text: "发送时成功" };
    });
    assert.deepEqual(result, { text: "发送时成功" });
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("different bytes never share an OCR result", async () => {
  let calls = 0;
  const read = async () => {
    calls += 1;
    return { text: `读取 ${calls}` };
  };
  const first = await ocrImageBytesCached("Y2hhbmdlLWE=", "image/png", read);
  const second = await ocrImageBytesCached("Y2hhbmdlLWI=", "image/png", read);
  assert.notEqual(first.text, second.text);
  assert.equal(calls, 2);
});

test("prewarm runs at most two engines at a time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-ocr-queue-"));
  let inFlight = 0;
  let peak = 0;
  let finished = 0;
  let resolveAll;
  const allDone = new Promise((resolve) => {
    resolveAll = resolve;
  });
  const read = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inFlight -= 1;
    finished += 1;
    if (finished === 5) resolveAll();
    return { text: "queued" };
  };
  try {
    const files = Array.from({ length: 5 }, (_, index) => {
      const file = join(dir, `shot-${index}.png`);
      writeFileSync(file, Buffer.from(`queue-image-${index}`));
      return { path: file, kind: "image", mimeType: "image/png" };
    });
    prewarmImageOcrFiles(files, read);
    await allDone;
    assert.equal(peak, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
