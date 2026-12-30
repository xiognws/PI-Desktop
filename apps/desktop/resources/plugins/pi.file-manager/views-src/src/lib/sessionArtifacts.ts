import { invoke } from "./bridge";

export type Artifact = {
  versionId: string;
  revision: number;
  turnNumber: number;
  source: "native" | "managed-output" | "declared";
  path: string;
  outcome: "completed" | "failed" | "stopped";
  createdAt: number;
  size: number;
  unavailable: "tooLarge" | "quotaExceeded" | "captureLimit" | null;
};

export type ArtifactPage = { items: Artifact[]; turnCount: number; nextBeforeRevision: number | null };
export type Preview =
  | { text: string }
  | { dataUri: string; mime: string; kind: "image" | "media" | "pdf" }
  | { unavailable: string };

export function fileKey(item: Artifact) {
  return `${item.source === "managed-output" ? "output" : "file"}:${item.path}`;
}

function rank(item: Artifact) {
  return item.outcome !== "completed" ? 2 : item.source === "native" ? 1 : 0;
}

/** Refresh the entire loaded range atomically, including a selection on an older page.
 * Never splice stale, possibly evicted snapshots into a fresh result. */
export async function loadArtifactPage(
  old: ArtifactPage | undefined, beforeRevision: number | undefined,
  fetchPage: (cursor?: number) => Promise<ArtifactPage>, isCurrent: () => boolean,
): Promise<ArtifactPage | undefined> {
  const oldest = old?.items.at(-1)?.revision;
  const items = beforeRevision && old ? old.items.slice() : [];
  let cursor = beforeRevision;
  let page: ArtifactPage;
  do {
    page = await fetchPage(cursor);
    if (!isCurrent()) return;
    items.push(...page.items);
    const next = page.nextBeforeRevision;
    if (next === null || beforeRevision || oldest === undefined || (items.at(-1)?.revision ?? Infinity) <= oldest) break;
    if (!page.items.length || (cursor !== undefined && next >= cursor)) throw new Error("Invalid artifact cursor");
    cursor = next;
  } while (true);
  if (old && old.items.length === items.length && old.items.every((a, i) => {
    const b = items[i];
    return a.versionId === b.versionId && a.revision === b.revision && a.path === b.path &&
      a.turnNumber === b.turnNumber && a.source === b.source && a.outcome === b.outcome &&
      a.createdAt === b.createdAt && a.size === b.size && a.unavailable === b.unavailable;
  })) return { ...page, items: old.items };
  return { ...page, items };
}

export function artifactHistory(items: Artifact[]) {
  const byId = new Map<string, Artifact>();
  const previous = new Map<string, Artifact>();
  const earliest = new Map<string, number>();
  const files = new Map<string, Artifact[]>();
  for (const item of items) {
    byId.set(item.versionId, item);
    const key = fileKey(item);
    earliest.set(key, Math.min(earliest.get(key) ?? Infinity, item.revision));
    const history = files.get(key);
    if (history) {
      previous.set(history[history.length - 1].versionId, item);
      history.push(item);
    }
    else files.set(key, [item]);
  }
  return { files, byId, previous, earliest };
}

export function indexArtifacts(items: Artifact[], byTurn: boolean, history = artifactHistory(items)) {
  const { files } = history;
  const rows = byTurn ? [...items] : Array.from(files.values(), versions => versions[0]);
  rows.sort((left, right) => (byTurn ? right.turnNumber - left.turnNumber : 0) ||
    rank(left) - rank(right) || right.revision - left.revision);
  return { ...history, rows };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac",
  flac: "audio/flac", opus: "audio/ogg", mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm",
  mov: "video/quicktime", mkv: "video/x-matroska", pdf: "application/pdf",
};

export function mimeFromPath(path: string): string | null {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  return MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}

function previewKind(mime: string): "image" | "media" | "pdf" | null {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/") || mime.startsWith("video/")) return "media";
  if (mime === "application/pdf") return "pdf";
  return null;
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  return signature.every((value, index) => bytes[index] === value);
}

function ascii(bytes: Uint8Array, from: number, length: number): string {
  if (bytes.length < from + length) return "";
  let result = "";
  for (let index = from; index < from + length; index += 1) result += String.fromCharCode(bytes[index]);
  return result;
}

function sniffMime(bytes: Uint8Array, path: string): string | null {
  const extension = mimeFromPath(path);
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(bytes, 0, 4) === "GIF8") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF") {
    const tag = ascii(bytes, 8, 4);
    if (tag === "WEBP") return "image/webp";
    if (tag === "WAVE") return "audio/wav";
  }
  if (startsWith(bytes, [0x42, 0x4d])) return "image/bmp";
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  if (ascii(bytes, 0, 5) === "%PDF-") return "application/pdf";
  if (ascii(bytes, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(bytes, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(bytes, 0, 3) === "ID3") return "audio/mpeg";
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) {
    return extension === "audio/webm" || extension === "audio/ogg" ? extension : "video/webm";
  }
  if (ascii(bytes, 4, 4) === "ftyp") {
    const brand = ascii(bytes, 8, 4);
    if (brand.startsWith("avi")) return "image/avif";
    if (brand.startsWith("hei") || brand.startsWith("mif")) return "image/heic";
    if (extension?.startsWith("audio/")) return extension;
    return "video/mp4";
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "audio/mpeg";
  if (extension && previewKind(extension)) return extension;
  return null;
}

/** Decode retained bytes into a text or media preview without ever executing them. */
export function decodePreview(base64: string, path: string): Preview {
  const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
  const extension = mimeFromPath(path);
  const sniffed = sniffMime(bytes, path);
  if (sniffed && sniffed !== "image/svg+xml") {
    const kind = previewKind(sniffed);
    if (kind) return { dataUri: `data:${sniffed};base64,${base64}`, mime: sniffed, kind };
  }
  let text: string | null = null;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!decoded.includes("\0")) text = decoded;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  if (text !== null) {
    if (extension === "image/svg+xml" && /<svg[\s>]/i.test(text)) {
      return { dataUri: `data:image/svg+xml;base64,${base64}`, mime: "image/svg+xml", kind: "image" };
    }
    return { text };
  }
  if (sniffed) {
    const kind = previewKind(sniffed);
    if (kind) return { dataUri: `data:${sniffed};base64,${base64}`, mime: sniffed, kind };
  }
  return { unavailable: "binary" };
}

export async function readVersion(expectedSessionId: string, versionId: string, path = ""): Promise<Preview> {
  const result = await invoke<{ base64: string } | { unavailable: string }>("session.artifacts.preview", { expectedSessionId, versionId });
  if ("unavailable" in result) return result;
  return decodePreview(result.base64, path);
}

export function compareLines(previous: string, current: string) {
  const before = previous.split("\n");
  const after = current.split("\n");
  const width = after.length + 1;
  if ((before.length + 1) * width > 1_000_000 || before.length + after.length > 5000) return null;
  const common = new Uint16Array((before.length + 1) * width);
  for (let row = before.length - 1; row >= 0; row--) {
    for (let column = after.length - 1; column >= 0; column--) {
      const offset = row * width + column;
      common[offset] = before[row] === after[column] ? common[offset + width + 1] + 1 :
        Math.max(common[offset + 1], common[offset + width]);
    }
  }
  const lines: { kind: "add" | "remove" | "same"; text: string }[] = [];
  let row = 0, column = 0;
  while (row < before.length || column < after.length) {
    const offset = row * width + column;
    if (before[row] === after[column]) {
      lines.push({ kind: "same", text: before[row++] });
      column++;
    } else if (column === after.length || (row < before.length && common[offset + width] >= common[offset + 1])) {
      lines.push({ kind: "remove", text: before[row++] });
    } else {
      lines.push({ kind: "add", text: after[column++] });
    }
  }
  return lines;
}
