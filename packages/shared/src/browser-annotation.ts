/**
 * What an element annotation is, and what the agent receives when one is made
 * (ADR 0423).
 *
 * Lives in `shared` because both sides of the IPC boundary need it: the main
 * process parses the page's report, and the renderer turns the annotation into the
 * context block the composer sends. One definition, one set of bounds.
 */

/** Longest text excerpt carried into the annotation. */
export const MAX_PICK_TEXT_CHARS = 240;

/** Longest selector carried; a generated selector past this is not usable anyway. */
export const MAX_SELECTOR_CHARS = 400;

/** One element the user pointed at. */
export type Annotation = {
  /** CSS selector that resolves to the element in the current document. */
  selector: string;
  /** Lowercase tag name, e.g. `button`. */
  tag: string;
  /** `#id` or `.class` chain when the selector alone is not self-describing. */
  label: string;
  /** Trimmed visible text, bounded. Empty for elements without text. */
  text: string;
  /** Border box in CSS pixels, relative to the viewport. */
  box: { x: number; y: number; width: number; height: number };
  /** The few computed styles a visual change usually starts from. */
  style: Record<string, string>;
  /** Page URL the element was picked on. */
  url: string;
};

/** A pick as it crosses the boundary: the element, or the user backing out. */
export type BrowserPicked =
  | { kind: "pick"; annotation: Annotation; sessionId?: string; tabId?: string }
  | { kind: "cancel"; sessionId?: string; tabId?: string };

/**
 * The message the composer receives when the user points at an element.
 *
 * A context block, not a sentence: the user still writes what they want, and the
 * agent gets the element addressed precisely. Markdown because that is what the
 * transcript renders and what the model reads best.
 */
export function annotationPrompt(annotation: Annotation, instruction = ""): string {
  const box = `${annotation.box.width}×${annotation.box.height} @ ${annotation.box.x},${annotation.box.y}`;
  const styles = Object.entries(annotation.style)
    .slice(0, 8)
    .map(([key, value]) => `${key}: ${value}`)
    .join("; ");
  const lines = [
    `<selected-element url="${escapeAttribute(annotation.url)}">`,
    `selector: ${annotation.selector}`,
    `element: ${annotation.label}`,
    `box: ${box}`,
  ];
  if (annotation.text) lines.push(`text: ${singleLine(annotation.text)}`);
  if (styles) lines.push(`styles: ${styles}`);
  lines.push("</selected-element>");
  const trimmed = instruction.trim();
  return trimmed ? `${trimmed}\n\n${lines.join("\n")}` : lines.join("\n");
}

/** How many elements one message may carry before the prompt stops being a prompt. */
export const MAX_ANNOTATIONS_PER_MESSAGE = 8;

/**
 * The draft after adding one element, or `null` when nothing should change.
 *
 * Two cases change nothing, and both are intentional: the same element picked
 * twice is one fact, not two, and a message that already carries
 * `MAX_ANNOTATIONS_PER_MESSAGE` elements is about to stop being readable — the
 * agent reads a wall of context and misses the instruction.
 */
export function appendAnnotationBlock(draft: string, annotation: Annotation): string | null {
  const block = annotationPrompt(annotation);
  if (countAnnotationBlocks(draft) >= MAX_ANNOTATIONS_PER_MESSAGE) return null;
  // Same URL + selector is the same element, even if it moved or was re-rendered.
  const marker = `selector: ${annotation.selector}\n`;
  if (draft.includes(marker)) {
    const existing = draft.split("<selected-element").slice(1);
    const sameUrl = existing.some(
      (entry) => entry.includes(`url="${annotation.url}"`) && entry.includes(marker),
    );
    if (sameUrl) return null;
  }
  const trimmed = draft.replace(/\s+$/, "");
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

/** Elements already carried by a draft. */
export function countAnnotationBlocks(draft: string): number {
  return draft.split("<selected-element").length - 1;
}

/** Bound an incoming annotation; used by whoever parses an untrusted payload. */
export function boundedAnnotation(annotation: Annotation): Annotation {
  const style: Record<string, string> = {};
  for (const [key, value] of Object.entries(annotation.style ?? {}).slice(0, 8)) {
    if (typeof value === "string" && value.trim()) style[key] = value.trim();
  }
  return {
    selector: annotation.selector.slice(0, MAX_SELECTOR_CHARS),
    tag: annotation.tag,
    label: annotation.label || annotation.tag,
    text: (annotation.text ?? "").slice(0, MAX_PICK_TEXT_CHARS),
    box: annotation.box,
    style,
    url: annotation.url ?? "",
  };
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}
