import { readImageFirst } from "@pi-desktop/agent-runtime";
import type { PreparedPromptAttachment } from "@pi-desktop/host-runtime";

/**
 * Turn-local image policy: every image is read by local OCR first, and the model
 * only sees the extracted text. A vision model is used when the user says in
 * this session that the reading was wrong.
 *
 * The OCR-versus-vision decision itself lives once, in
 * `readImageFirst` (@pi-desktop/agent-runtime); this module applies it to the
 * prompt payload and owns the complaint-phrase stage and the attachment swap.
 * It lives above the runtime request in AgentSidecar.call, so a profile,
 * session or skill cannot bypass it.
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
    // The prompt ladder never promotes to vision here: a failed reading keeps
    // the attachment below so the model can still see the picture.
    const reading = await readImageFirst(
      {
        data: image.data,
        ...(typeof image.mimeType === "string" ? { mimeType: image.mimeType } : {}),
      },
      false,
      label,
      (input) => read(input.data, input.mimeType),
    );
    if (reading.kind !== "text") {
      // OCR is best-effort: keep the original attachment so the model can still
      // read the image. Losing a turn to a local engine failure is worse than
      // an occasional vision fallback.
      failedCount += 1;
      continue;
    }
    const block = reading.text;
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

export type PreparedPromptImages = {
  content: string;
  visibleAttachments: PreparedPromptAttachment[];
  ocrCount: number;
  failedCount: number;
  visionRetry: boolean;
};

/**
 * Apply the image policy to prepared prompt attachments. Every image carrying
 * bytes for OCR is read locally, whether or not the provider supports vision;
 * the image chip is dropped only when its OCR text replaced it.
 */
export async function preparePromptImageAttachments(
  content: string,
  attachments: readonly PreparedPromptAttachment[],
  read: OcrReader,
): Promise<PreparedPromptImages> {
  const candidates = attachments.flatMap((attachment) => {
    const data = attachment.inlineData ?? attachment.ocrData;
    if (typeof data !== "string") return [];
    return [{
      path: attachment.message.ref,
      name: attachment.message.name,
      kind: attachment.message.kind,
      mimeType: attachment.message.mimeType,
      size: attachment.message.size,
      data,
      ...(attachment.message.inlinePath
        ? { inlinePath: attachment.message.inlinePath }
        : {}),
    }];
  });
  const prepared = await prepareImagePrompt(
    { content, attachments: candidates },
    read,
  );
  const kept = new Set(
    (Array.isArray(prepared.params.attachments)
      ? prepared.params.attachments as typeof candidates
      : candidates)
      .map((item) => (item && typeof item === "object" && "path" in item ? String(item.path) : ""))
      .filter(Boolean),
  );
  return {
    content: typeof prepared.params.content === "string"
      ? prepared.params.content
      : content,
    visibleAttachments: attachments.filter(
      (attachment) =>
        (attachment.inlineData === undefined && attachment.ocrData === undefined) ||
        kept.has(attachment.message.ref),
    ),
    ocrCount: prepared.ocrCount,
    failedCount: prepared.failedCount,
    visionRetry: prepared.visionRetry,
  };
}
