/**
 * First-choice image reading: local OCR, no network, no vision model.
 *
 * The engine and models ship beside the app (Windows), so a turn never has to
 * send an image to a provider just to read its text. The runtime asks for this
 * through `image.ocr` before it builds a provider image block; the vision model
 * is reserved for the user saying the OCR result was wrong.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { getModuleDirectory } from "./module-path.ts";
import { mkRuntimeTempDir } from "./runtime-tmp.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 30_000;

export type ImageOcrLine = {
  text: string;
  score: number;
  x: number;
  y: number;
};

export type ImageOcrResult = {
  engine: "rusto/ppocrv6-tiny";
  text: string;
  lines: ImageOcrLine[];
};

type OcrBox = {
  text?: unknown;
  score?: unknown;
  box_points?: unknown;
};

function engineDir(): string {
  // Dev source and compiled Main both sit two levels under apps/desktop; a
  // packaged build keeps the assets in Electron's resources directory. Probe
  // the checkout path first so a dev run never picks up a stale packaged copy.
  const fromCheckout = join(
    getModuleDirectory(import.meta.url),
    "..",
    "..",
    "resources",
    "ocr",
  );
  if (existsSync(fromCheckout)) return fromCheckout;
  return join(process.resourcesPath || "", "ocr");
}

/**
 * OCR one base64 image. The caller owns the bytes; the scratch file is created
 * under `<dataDir>/tmp` and removed on every path, including a failed spawn.
 */
export async function ocrImageBytes(
  base64: string,
  mimeType = "image/png",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  engineRoot?: string,
): Promise<ImageOcrResult> {
  if (typeof base64 !== "string" || !base64.trim()) {
    throw new Error("image.ocr: empty image data");
  }
  const root = engineRoot ?? engineDir();
  const binary = process.env.PI_IMAGE_OCR_BIN || join(root, process.platform === "win32" ? "rusto.exe" : "rusto");
  const models = join(root, "models");
  const det = join(models, "det.rten");
  const rec = join(models, "rec.rten");
  const dict = join(models, "dict.txt");

  const scratch = mkRuntimeTempDir("pi-image-ocr-");
  const extension = mimeType.toLowerCase().includes("jpeg") ? "jpg" : "png";
  const imagePath = join(scratch, `input.${extension}`);
  try {
    await writeFile(imagePath, Buffer.from(base64, "base64"));
    const { stdout } = await execFileAsync(
      binary,
      [imagePath, "--det-model", det, "--rec-model", rec, "--dict", dict],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    const parsed: unknown = JSON.parse(stdout);
    if (!Array.isArray(parsed)) throw new Error("image.ocr: engine returned no box list");
    const lines: ImageOcrLine[] = parsed.flatMap((value: OcrBox) => {
      const text = typeof value?.text === "string" ? value.text.trim() : "";
      if (!text) return [];
      const points = Array.isArray(value?.box_points) ? value.box_points : [];
      const first = Array.isArray(points[0]) ? points[0] : [];
      return [{
        text,
        score: typeof value?.score === "number" ? value.score : 0,
        x: typeof first[0] === "number" ? Math.round(first[0]) : 0,
        y: typeof first[1] === "number" ? Math.round(first[1]) : 0,
      }];
    });
    return {
      engine: "rusto/ppocrv6-tiny",
      text: lines.map((line) => line.text).join("\n"),
      lines,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
