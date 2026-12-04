/**
 * What the skill catalog costs, and when that cost stops being free.
 *
 * Every skill is listed in the system prompt — id, name and a one-sentence
 * description, every turn, for the life of the session. That is the right trade while
 * the library is small: the model can only reach for a skill it knows exists. It stops
 * being free at scale. Nothing else in the app would ever say so.
 *
 * The number reported is the number the prompt pays: each entry is measured through the
 * same renderer that writes the section, including its 60-character description cap.
 * Counting raw descriptions made a real library of 79 skills report 9,090 characters
 * every turn while the section the model received was far smaller — a warning that is
 * wrong every turn is a warning nobody reads.
 *
 * The gate reports; it never trims. A skill that is silently dropped from the
 * catalog is worse than an expensive one, because the model cannot ask for what
 * it cannot see.
 */

import { skillEntry } from "./plugin-skills-prompt.js";

/** Measured against a real library: ~123 chars per entry at typical lengths. */
export const SKILL_CATALOG_BUDGET_CHARS = 8_000;

export type SkillBudgetEntry = {
  id: string;
  name: string;
  description?: string | null;
};

/** Characters this entry adds to the prompt: the rendered line and its newline. */
function entryChars(entry: SkillBudgetEntry): number {
  return skillEntry(entry).length + 1;
}

export function skillCatalogChars(entries: readonly SkillBudgetEntry[]): number {
  if (entries.length === 0) return 0;
  // Every line pays its newline; the last one has none.
  return entries.reduce((total, entry) => total + entryChars(entry), 0) - 1;
}

export type SkillCatalogBudget = {
  chars: number;
  limit: number;
  skills: number;
  over: boolean;
};

export function skillCatalogBudget(
  entries: readonly SkillBudgetEntry[],
  limit: number = SKILL_CATALOG_BUDGET_CHARS,
): SkillCatalogBudget {
  const chars = skillCatalogChars(entries);
  return { chars, limit, skills: entries.length, over: chars > limit };
}
