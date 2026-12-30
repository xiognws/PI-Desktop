import type { PluginSkillDef } from "./plugin-skills.js";

export type { PluginSkillDef };

/** Tool the model calls to pull a skill document into context on demand. */
export const SKILL_TOOL_NAME = "Skill";

/**
 * Render the skill catalog for the system prompt (D174: skills are
 * model-invoked). Only id/name/description ship up front — the body is loaded
 * through the `Skill` tool when the model decides a skill applies, so a long
 * document costs nothing until it is needed.
 */
const SKILLS_HEADER = [
  "# Skills",
  "",
  `Skills available to you, from plugins and from your own library. Each entry is a set of instructions you can load with the \`${SKILL_TOOL_NAME}\` tool by passing its exact id. When a task matches a skill's description, load the skill first and follow it; do not guess at its content. Load each skill at most once per task.`,
  "",
  "When a turn teaches you something reusable — a procedure, a pitfall, a decision rule — record it before you finish, with `skill_manage`: `create` for a new skill, `patch` to extend one you already have, or `write_file` to add `references/<topic>.md` beside it. Capture the rule rather than the afternoon, and prefer patching an existing skill over creating a near-duplicate.",
  "A message that merely states a policy, preference, or background context is not a task: do not load workflow skills for it.",
].join("\n");

export const SKILL_SECTION_PREFIX = "skill:";

/**
 * Characters of a description the catalog shows.
 *
 * Hermes carries the same figure as an authoring standard ("ONE sentence, <=60
 * characters") because the index truncates there and the index is paid for on
 * every turn. Without a cap, one verbose description costs more than the six
 * entries around it — and the body is a `Skill` call away, so nothing is lost.
 */
export const SKILL_DESCRIPTION_INDEX_CHARS = 60;

/**
 * One catalog line, as the prompt pays for it.
 *
 * Exported so the budget counts exactly what the renderer writes: the two used to
 * disagree, because the budget added up the raw descriptions while this function cut
 * them at the index cap.
 */
export function skillEntry(
  skill: Pick<PluginSkillDef, "id" | "name"> & { description?: string | null },
): string {
  const raw = skill.description?.trim() ?? "";
  const description =
    raw.length > SKILL_DESCRIPTION_INDEX_CHARS
      ? `${raw.slice(0, SKILL_DESCRIPTION_INDEX_CHARS - 1).trimEnd()}…`
      : raw;
  return `- \`${skill.id}\` — ${skill.name}${description ? `: ${description}` : ""}`;
}

/**
 * The library as the model can read it *now*.
 *
 * The Skills section of the system prompt is a snapshot frozen at session start,
 * so a skill created mid-session (by `skill_manage` or by the review fork) is not
 * in it. `Skill` with no id answers from the live catalog instead, which is what
 * the review prompt asks for when it says "list what exists" before deciding.
 */
export function formatSkillLibrary(skills: readonly PluginSkillDef[]): string {
  if (!skills.length) {
    return "The skill library is empty: no skill documents exist yet. Create the first one with `skill_manage` action `create`.";
  }
  const ordered = [...skills].sort((a, b) => a.id.localeCompare(b.id));
  return [
    `# Skill library (${ordered.length} skill${ordered.length === 1 ? "" : "s"})`,
    "",
    "This is the live library. The Skills section of your system prompt is a snapshot taken at session start, so a skill created since then appears only here.",
    "",
    ...ordered.map(skillEntry),
  ].join("\n");
}

/** Stable entry identities let Pi append only the changed or revoked skill. */
export function pluginSkillsPromptSections(skills: readonly PluginSkillDef[]): Record<string, string> {
  if (!skills.length) return {};
  return Object.fromEntries([
    ["skills", SKILLS_HEADER],
    ...[...skills].sort((a, b) => a.id.localeCompare(b.id))
      .map((skill) => [`${SKILL_SECTION_PREFIX}${skill.id}`, skillEntry(skill)]),
  ]);
}

export function pluginSkillsPrompt(skills: PluginSkillDef[]): string | undefined {
  if (!skills.length) return undefined;
  return `${SKILLS_HEADER}\n\n${skills.map(skillEntry).join("\n")}`;
}
