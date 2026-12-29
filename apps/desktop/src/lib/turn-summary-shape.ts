/**
 * Display-side guard for the fixed turn summary shape.
 *
 * The prompt asks every session to close a turn with four `##` sections
 * (结论 / 改动 / 验证 / 风险与待定), but a model may still drop one. This module
 * detects a missing section and appends only what is absent, so the reader can
 * always tell which part the model skipped. It never rewrites or reorders the
 * authored text.
 */

/** One expected section: the Chinese heading the prompt names, in prompt order. */
const EXPECTED_SECTIONS = [
  { heading: "结论", aliases: ["result"] },
  { heading: "改动", aliases: ["changes"] },
  { heading: "验证", aliases: ["verification"] },
  { heading: "风险与待定", aliases: ["risks and open decisions"] },
] as const;

/** A level-2 markdown heading line; the summary must use `##`, not `#`/`###`. */
const HEADING = /^##\s+(.+?)\s*$/gm;

/** Normalize a heading to compare it against the expected names. */
function normalizeHeading(raw: string): string {
  return raw
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

type PresentedSection = { heading: string };

/** Every `##` heading the content already carries, in document order. */
function presentedSections(content: string): PresentedSection[] {
  const sections: PresentedSection[] = [];
  for (const match of content.matchAll(HEADING)) {
    sections.push({ heading: normalizeHeading(match[1]) });
  }
  return sections;
}

/** Whether a presented heading satisfies an expected section. */
function satisfies(presented: string, expected: (typeof EXPECTED_SECTIONS)[number]): boolean {
  if (presented.includes(expected.heading)) return true;
  return expected.aliases.some((alias) => presented.includes(alias));
}

/**
 * Report which expected sections never appear in the content.
 *
 * Returns them in prompt order so any appended notice keeps the same order the
 * prompt prescribes.
 */
export function missingTurnSummarySections(content: string): string[] {
  if (!content.trim()) return [];
  const presented = presentedSections(content).map((section) => section.heading);
  return EXPECTED_SECTIONS
    .filter((expected) => !presented.some((heading) => satisfies(heading, expected)))
    .map((expected) => expected.heading);
}

/**
 * Append a notice naming the sections the model left out.
 *
 * Existing text stays byte-identical; the note is a trailing block that names
 * only what was missing, and it marks each heading as absent rather than
 * inventing content for it.
 */
export function ensureTurnSummarySections(
  content: string,
  note: (missing: readonly string[]) => string,
): string {
  const missing = missingTurnSummarySections(content);
  if (missing.length === 0) return content;
  const trimmed = content.replace(/\s+$/, "");
  const separator = trimmed ? "\n\n" : "";
  return `${trimmed}${separator}${note(missing)}`;
}
