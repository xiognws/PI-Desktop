/**
 * Collapsed-thought label.
 *
 * Qoder's chat activity row does not print a constant "Thinking": it prints a
 * plain-text projection of the reasoning itself, so a folded thought still says
 * what it was about. The projection is `uc1` → `we0(…, 120)` and the streaming
 * behaviour is `Qs0` in the workbench bundle: while the thought streams, the
 * label only re-projects at a settled block boundary, so it stops churning in
 * the middle of a paragraph.
 *
 * Ported here unchanged (limits included) so a Pi transcript reads the same as
 * the Qoder row it replaces. Everything in this file is pure: the tracker holds
 * projection state and nothing else.
 */

/** Characters the label may show before it is ellipsised (`Ca2`). */
export const THINKING_SUMMARY_LIMIT = 120;

const ELLIPSIS = "...";

/**
 * Markdown → plain text, keeping the words and dropping the marks (`uc1`).
 * Fenced code keeps its body: a thought that reasons about a snippet should
 * still show the snippet in its label.
 */
export function thinkingPlainText(source: string): string {
  return source
    .replace(/```[\s\S]*?```/g, (block) =>
      block.replace(/^```\w*\n?/, "").replace(/\n?```$/, "").trim(),
    )
    .replace(/!\[([^\]]*)]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]][ \t]+/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+/gm, "")
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    .replace(/^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*:?-+:?[ \t]*\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_match, cells: string) =>
      cells
        .split("|")
        .map((cell) => cell.trim())
        .filter(Boolean)
        .join("  "),
    )
    .replace(/<[^>]+>/g, "")
    .trim();
}

/**
 * Collapse a plain-text projection to one line and cut it at `limit` (`we0`).
 * A surrogate pair is never split, so an emoji or CJK extension character
 * cannot leave half a code point in the label.
 */
export function projectThinkingSummary(
  plain: string,
  limit: number = THINKING_SUMMARY_LIMIT,
): { text: string; truncated: boolean } {
  const single = plain
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[*_#>~-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (single.length <= limit) return { text: single, truncated: false };
  const head = single
    .slice(0, Math.max(0, limit - ELLIPSIS.length))
    .trimEnd()
    .replace(/[\uD800-\uDBFF]$/u, "");
  return { text: `${head}${ELLIPSIS}`, truncated: true };
}

/** The whole pipeline both the row and its tests call. */
export function thinkingSummary(source: string): string {
  return projectThinkingSummary(thinkingPlainText(source)).text;
}

/**
 * Offset just past the last blank line that is *outside* a fenced block (`xa2`).
 * A label may settle there without splitting a paragraph or a code sample; `0`
 * means the thought has not reached a settleable boundary yet.
 */
export function thinkingSettleBoundary(source: string): number {
  let offset = 0;
  let lastBoundary = 0;
  let fenceMarker: string | undefined;
  let fenceLength = 0;
  for (const line of source.match(/.*(?:\r?\n|$)/g) ?? []) {
    if (!line) continue;
    offset += line.length;
    const body = line.replace(/\r?\n$/, "");
    const fence = /^(?: {0,3})(`{3,}|~{3,})(.*)$/.exec(body);
    if (fence) {
      const marker = fence[1];
      const char = marker[0];
      if (fenceMarker) {
        if (char === fenceMarker && marker.length >= fenceLength && !fence[2].trim()) {
          fenceMarker = undefined;
          fenceLength = 0;
        }
      } else {
        fenceMarker = char;
        fenceLength = marker.length;
      }
      continue;
    }
    if (!fenceMarker && !body.trim()) lastBoundary = offset;
  }
  return lastBoundary;
}

/**
 * Streaming-stable projection (`Qs0`).
 *
 * Once a settled prefix's projection is itself ellipsised, that prefix becomes
 * the label and further tokens do not change it; a thought therefore gains a
 * new label per settled block instead of per token.
 */
export class ThinkingSummaryTracker {
  private stablePrefix = "";
  private stableSummary = "";
  private candidatePrefix = "";
  private candidateProjection: { text: string; truncated: boolean } | undefined;

  update(source: string): string {
    if (this.stablePrefix && source.startsWith(this.stablePrefix)) return this.stableSummary;
    const full = projectThinkingSummary(thinkingPlainText(source));
    if (!full.truncated) {
      this.clearStable();
      return full.text;
    }
    const boundary = thinkingSettleBoundary(source);
    if (boundary === 0) {
      this.clearStable();
      return full.text;
    }
    const prefix = source.slice(0, boundary);
    const projected =
      prefix === source
        ? full
        : prefix === this.candidatePrefix && this.candidateProjection
          ? this.candidateProjection
          : projectThinkingSummary(thinkingPlainText(prefix));
    this.candidatePrefix = prefix;
    this.candidateProjection = projected;
    if (!projected.truncated) {
      this.clearStable();
      return full.text;
    }
    this.stablePrefix = prefix;
    this.stableSummary = projected.text;
    return projected.text;
  }

  private clearStable(): void {
    this.stablePrefix = "";
    this.stableSummary = "";
    this.candidatePrefix = "";
    this.candidateProjection = undefined;
  }
}
