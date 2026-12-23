/**
 * Turn-local image policy: every image is read by local OCR first, and the model
 * only sees the extracted text. A vision model is used when the user says in
 * this session that the reading was wrong.
 *
 * The transformation lives here, above the runtime request in AgentSidecar.call,
 * so a profile, session or skill cannot bypass it.
 */
export type ImagePromptParams = Record<string, unknown>;

export type OcrReader = (data: string, mimeType: string) => Promise<{ text: string }>;

export type PreparedImagePrompt = {
  params: ImagePromptParams;
  ocrCount: number;
  failedCount: number;
  visionRetry: boolean;
};

/** In-session phrases that promote this one turn to the model's vision path. */
const VISION_RETRY_PATTERNS = [
  /用视觉(模型)?(重看|重读|再看|重新识别|识别)/i,
  /OCR\s*(识别)?(错|有误|不对|不准)了?/i,
  /(图片|截图|图).{0,8}(识别错|看错|看不清|读错)了?/i,
];

export function wantsVisionRetry(content: string): boolean {
  return VISION_RETRY_PATTERNS.some((pattern) => pattern.test(content));
}

/** Remove the control phrase; it is an instruction to this app, not model text. */
export function stripVisionRetry(content: string): string {
  return VISION_RETRY_PATTERNS.reduce(
    (text, pattern) => text.replace(pattern, ""),
    content,
  ).replace(/[ \t]{2,}/g, " ").trim();
}

function isRecord(value: unknown): value is ImagePromptParams {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isImageAttachment(value: unknown): value is ImagePromptParams & { data: string } {
  if (!isRecord(value)) return false;
  const kind = String(value.kind ?? "");
  const mime = String(value.mimeType ?? "").toLowerCase();
  return (
    (kind === "image" || mime.startsWith("image/")) &&
    typeof value.data === "string" &&
    value.data.length > 0
  );
}

export async function prepareImagePrompt(
  params: unknown,
  read: OcrReader,
): Promise<PreparedImagePrompt> {
  const raw = isRecord(params) ? params : {};
  const content = typeof raw.content === "string" ? raw.content : "";

  if (wantsVisionRetry(content)) {
    return {
      params: { ...raw, content: stripVisionRetry(content) },
      ocrCount: 0,
      failedCount: 0,
      visionRetry: true,
    };
  }

  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const images = attachments.filter(isImageAttachment);
  if (images.length === 0) {
    return { params: raw, ocrCount: 0, failedCount: 0, visionRetry: false };
  }

  let nextContent = content;
  const trailing: string[] = [];
  const ocred = new Set<unknown>();
  let failedCount = 0;

  for (const image of images) {
    const label = typeof image.name === "string" && image.name.trim()
      ? image.name.trim()
      : "image";
    try {
      const mime = typeof image.mimeType === "string" ? image.mimeType : "image/png";
      const result = await read(image.data, mime);
      const text = result.text.trim();
      if (!text) throw new Error("empty OCR result");
      const block = `[Local OCR: ${label}]\n${text}`;
      // An inline attachment names the `@path` text it was placed at; replace
      // that token in place instead of appending a second copy after the words.
      const token = typeof image.token === "string" && image.token
        ? image.token
        : typeof image.inlinePath === "string"
          ? image.inlinePath
          : "";
      if (token && nextContent.includes(token)) {
        nextContent = nextContent.replace(token, block);
      } else {
        trailing.push(block);
      }
      ocred.add(image);
    } catch {
      // OCR is best-effort: keep the original attachment so the model can still
      // read the image. Losing a turn to a local engine failure is worse than
      // an occasional vision fallback.
      failedCount += 1;
    }
  }

  if (trailing.length) {
    nextContent = `${nextContent}\n\n${trailing.join("\n\n")}`.trim();
  }
  const nextAttachments = ocred.size
    ? attachments.filter((item) => !ocred.has(item))
    : attachments;
  return {
    params: {
      ...raw,
      content: nextContent,
      ...(ocred.size ? { attachments: nextAttachments, supportsVision: false } : {}),
    },
    ocrCount: ocred.size,
    failedCount,
    visionRetry: false,
  };
}
