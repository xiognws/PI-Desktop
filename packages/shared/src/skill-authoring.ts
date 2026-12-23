/**
 * The SKILL.md authoring bar, in one place for every writer.
 *
 * `skill_manage` states it to the writing agent, and the composer's `/learn`
 * command carries the same text so a deliberate "turn this into a skill"
 * request is held to the bar an incidental write already is. It lives in
 * `shared` because both processes need it and a second copy would drift; the
 * agent runtime re-exports it from `skill-authoring.ts`.
 */

export const SKILL_AUTHORING_GUIDE = `SKILL.md quality bar:

Frontmatter:
- name: lowercase-hyphenated, matches the directory.
- description: ONE sentence, <=60 characters, ends with a period. State when to use it, not the implementation: the catalog shows 60 characters of it on every turn.

Required body sections (Chinese headings are fine: 何时使用 / 工作流程 / 陷阱 / 验证):
1. Title + 2-3 sentence intro: what it does, what it does NOT do.
2. ## When to Use — concrete trigger phrases AND a Do-not-use list.
3. ## Procedure — numbered steps. Commands, URLs, flags and error strings MUST be copied verbatim from the session. Never invent flags.
4. ## Pitfalls — things that look like success but are not (for example an HTTP 200 HTML body), plus the correction.
5. ## Verification — one checkable criterion (file exists, UI shows X, command output contains Y).

Depth:
- Capture decision rules, not a recap of this afternoon. Class-level names (openai-compatible-base-url), never fix-issue-12.
- Frame tools as PI: read, write, edit, bash, grep, glob.
- Prefer patching an existing skill over creating a near-duplicate.`;


/**
 * When to write a skill at all — the one thing a session could not infer from
 * the tool schema. The distinction the prompt has to make is not "durable vs
 * temporary" but **procedure vs one-off fact**.
 */
export const SKILL_WRITING_RULES = `# Writing to the skill library

A skill holds what to do, not what merely happened to be true in one session.

- A **procedure** belongs in a skill. When a turn produces a sequence you would repeat for the same class of task — two or more steps, still true next month, independent of what this conversation happened to be about — write it with \`skill_manage\` action \`create\`. If a skill in \`# Skills\` already covers that class, \`patch\` it or add a \`references/\` file instead; never start a near-duplicate.
- A **one-line environment quirk** is only worth capturing when it changes how the task is done; put it in the skill that governs that task, not in a standalone note.
- A skill is class-level. Name the class of problem, not the issue that surfaced it; a rule that only applies to this afternoon's task is not a skill.
- The library is worth keeping only if it stays small and sharp: one skill per class of task, with the deep material in \`references/\`. Before writing, ask whether the next session facing this class of task would act differently — if not, do not write it.
- Reading comes first: \`Skill\` with no id lists the live library; with an id it returns the document and its reference files. Patch what exists before creating what does not.
- The library is **host-owned**. \`Skill\` and \`skill_manage\` are the only ways to read or write it. Do not search the filesystem for skill folders (\`~/.agents\`, \`<project>/.agents\`, a \`skills/\` directory): those paths are not this app's library, a search there costs a permission prompt for a directory outside the workspace, and whatever it finds is someone else's file.`;
