/**
 * Output styles: a named instruction the session adds to its system prompt
 * (ADR 0418).
 *
 * The styles are app-level, not kernel-level, on purpose. The kernel already
 * accepts a resolved `customSystemPrompt { replace, append }` from the host, so a
 * style is one more paragraph in that append — no new prompt section, no second
 * vocabulary, and nothing for a session to fall out of step with when the file
 * based prompts change.
 *
 * The instruction text is English for the same reason every other prompt string
 * is: the model reads it, not the user. What the user sees is the label, which
 * lives in the locale catalogs.
 */

export const OUTPUT_STYLE_IDS = ["default", "concise", "explanatory"] as const;

export type OutputStyleId = (typeof OUTPUT_STYLE_IDS)[number];

/** Anything the settings store holds, mapped to a style this build knows. */
export function resolveOutputStyle(value: unknown): OutputStyleId {
  return typeof value === "string" && (OUTPUT_STYLE_IDS as readonly string[]).includes(value)
    ? (value as OutputStyleId)
    : "default";
}

/**
 * What a style adds to the composed system prompt, or `null` for the default.
 *
 * Each one changes *how* the answer reads, never what the agent may do: no style
 * grants a tool, relaxes approval, or changes the output protocol.
 */
export function outputStyleInstruction(style: OutputStyleId): string | null {
  switch (style) {
    case "concise":
      return [
        "## Output style: concise",
        "Answer in the fewest words that are still correct. Lead with the result, then only the",
        "detail the reader needs to act on it. No preamble, no restating the question, no summary",
        "of what you are about to do. Code, paths and commands stay exact and unabbreviated.",
        "This changes how you write, not what you are allowed to do.",
      ].join("\n");
    case "explanatory":
      return [
        "## Output style: explanatory",
        "Explain the reasoning behind each change: why this approach, what it costs, and what it",
        "rules out. Name the trade-off you chose and the one you rejected. Keep the explanation",
        "next to the thing it explains rather than in a separate essay, and stay concrete — an",
        "explanation the reader cannot check against the diff is decoration.",
        "This changes how you write, not what you are allowed to do.",
      ].join("\n");
    case "default":
      return null;
  }
}

/**
 * Fold a style into an already-resolved custom prompt.
 *
 * Appended last so the user's own `APPEND_SYSTEM.md` still reads first: a person
 * who wrote their own instructions outranks a picker.
 */
/** The shape of a resolved custom prompt (`SYSTEM.md` / `APPEND_SYSTEM.md`). */
export type CustomPromptLike = { replace?: string; append?: string };

export function withOutputStyle(
  custom: CustomPromptLike | null | undefined,
  style: OutputStyleId,
): CustomPromptLike | undefined {
  const instruction = outputStyleInstruction(style);
  if (!instruction) return custom ?? undefined;
  const append = custom?.append?.trim();
  return {
    ...(custom ?? {}),
    append: append ? `${append}\n\n${instruction}` : instruction,
  };
}
