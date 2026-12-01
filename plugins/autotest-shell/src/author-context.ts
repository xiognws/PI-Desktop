/**
 * The author step's recipe book, and how it joins the tool result the model reads.
 *
 * `crates/autotest-core` assembles this bundle per author step and records it as
 * `author_context` inside the `autotest_script_author` step payload
 * (`workflow/author_prompt.rs` → `AuthorPrompt::step_payload`): the task tag, the
 * budget it was fitted to, the per-section character cost, and the rendered
 * `prompt` itself — cases, then contract entries, then exemplars, then rules.
 *
 * That payload is not part of the `POST /script-author` response body, so the tool
 * reads the run back once (`GET /workflow/runs/:run_id` already exposes
 * `steps[].payload`) and lifts the bundle from the newest author step. Without it
 * the model only ever sees the skeleton summary and searches the knowledge base
 * on its own, which is the behaviour this replaces.
 *
 * Everything in this module is pure: parse the payload, order the message, spell
 * the numbers for one log line. No HTTP, no model call, no side effects — so the
 * order and the numbers can be asserted without a running engine.
 */

/** One layer of the prompt, as `AuthorContext::summary` reports it. */
export type AuthorContextSection = {
  /** Stable machine name: `task` / `contract` / `exemplars` / `rules`. */
  name: string;
  /** Characters this section adds to the prompt, heading included. */
  chars: number;
  /** Contract entries / exemplars / rule pages that survived the budget. */
  items: number;
};

/**
 * The parsed `author_context` of one author step. Every count is nullable because
 * the payload comes off the wire: a number that is missing or of the wrong type
 * must not turn into a silent `0` in the log.
 */
export type AuthorContext = {
  taskTag: string;
  budgetChars: number | null;
  /** Characters of the recipe portion (everything but the cases). */
  recipeChars: number | null;
  truncated: boolean;
  /** The text handed to the model, verbatim. Never empty — see `readAuthorContext`. */
  prompt: string;
  promptChars: number;
  sections: AuthorContextSection[];
};

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Parse one `author_context` object.
 *
 * Returns `null` when there is no prompt to prepend — the field absent, `null`
 * (the engine writes `Null` when assembly failed), not an object, or blank text.
 * That is the whole fallback rule: no prompt, previous behaviour.
 */
export function readAuthorContext(value: unknown): AuthorContext | null {
  const source = record(value);
  if (!source) return null;
  const prompt = stringOrEmpty(source.prompt);
  if (prompt.trim().length === 0) return null;

  const sections: AuthorContextSection[] = [];
  if (Array.isArray(source.sections)) {
    for (const item of source.sections) {
      const section = record(item);
      if (!section) continue;
      sections.push({
        name: stringOrEmpty(section.name),
        chars: numberOrNull(section.chars) ?? 0,
        items: numberOrNull(section.items) ?? 0,
      });
    }
  }

  return {
    taskTag: stringOrEmpty(source.task_tag),
    budgetChars: numberOrNull(source.budget_chars),
    recipeChars: numberOrNull(source.chars),
    truncated: source.truncated === true,
    prompt,
    // The engine measures rendered characters; keep its number when it sent one,
    // so this log line and the engine's own agree to the character.
    promptChars: numberOrNull(source.prompt_chars) ?? prompt.length,
    sections,
  };
}

/**
 * The `author_context` of the newest step run with `tool`, or `null`.
 *
 * Newest first on purpose: a re-authored run has several author steps and the
 * latest one is the bundle the model should be reading. Steps whose payload has no
 * usable context are skipped rather than ending the search.
 */
export function authorContextFromSteps(steps: unknown, tool: string): AuthorContext | null {
  if (!Array.isArray(steps)) return null;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = record(steps[index]);
    if (!step || step.tool !== tool) continue;
    const context = readAuthorContext(record(step.payload)?.author_context);
    if (context) return context;
  }
  return null;
}

/**
 * Join the recipe book and the summary the tool has always returned.
 *
 * The prompt goes first: the contract and the exemplars are read before the
 * result's own bookkeeping, which is the order the design asks for. With no
 * context the original text is returned untouched, character for character.
 */
export function composeAuthorMessage(context: AuthorContext | null, original: string): string {
  if (!context) return original;
  return `${context.prompt}\n\n${original}`;
}

/**
 * One grep-able line: which tag was applied, what it cost, and whether the budget
 * cut something. The `sections` counter says how many of the four layers survived.
 */
export function authorContextLogLine(projectId: string, context: AuthorContext): string {
  const fields = [
    `project=${projectId}`,
    `task_tag=${context.taskTag || "-"}`,
    `prompt_chars=${context.promptChars}`,
    `recipe_chars=${context.recipeChars ?? "-"}`,
    `budget_chars=${context.budgetChars ?? "-"}`,
    `sections=${context.sections.length}`,
    `truncated=${context.truncated}`,
  ];
  return `[autotest] author_context applied ${fields.join(" ")}`;
}
