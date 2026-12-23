/**
 * The `skill_manage` tool: the agent writes its own skill library.
 *
 * The same shape as the `memory` tool, one level up. The model names an action
 * and the text to act on; the app's skill store performs it. Nothing here
 * touches the filesystem — every action is a `skills.*` RPC, so the runtime, the
 * UI and the background review all write through one implementation and one path
 * rule (`<root>/<name>` under references/, templates/, scripts/ or assets/,
 * validated host-side).
 *
 * `patch` reads the document here and applies the replacement locally rather
 * than asking the host to match on a string: "which occurrence did the model
 * mean" is exactly the kind of rule that must exist once, and it must be the one
 * the tests cover. The host still owns the write, so a patch cannot race a
 * review pass into a lost update any more than two RPCs can.
 *
 * The action handlers live in `skill-manage-actions.ts` and load on first use,
 * so the bundled sidecar entry does not carry them for sessions that never edit
 * a skill.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import type { RuntimeHost } from "./host-client.js";
import { SKILL_AUTHORING_GUIDE } from "./skill-authoring.js";

/** Host surface this tool needs: read, create, patch, and resource writes. */
export type SkillManageHost = Pick<RuntimeHost, "call">;

/** Where the session is scoped, so a project skill can be addressed by id. */
export type SkillManageOptions = { projectPath?: string };

const SKILL_MANAGE_DESCRIPTION = [
  "Read and edit your skill library: the SKILL.md documents later sessions load.",
  "",
  "Write the moment a turn teaches something reusable — a procedure, a pitfall, a decision rule, a command sequence — at class level, not for one afternoon.",
  "",
  "- `create`: `name` (lowercase-hyphenated), `description` (when to use it), `body` (the document); an existing name is refused — patch it.",
  "- `patch`: ONE span, `old_string` verbatim and occurring exactly once — the usual way to extend a skill.",
  "- `write_file`: one file beside SKILL.md — `references/<topic>.md` for prose the model reads, `templates/`, `scripts/`, `assets/` for what a procedure runs; prefer it to a rewrite, which can damage the document.",
  "- `remove_file`: one such file, wrong or superseded.",
  "- `delete`: a whole skill, only when its content lives somewhere better.",
  "- `absorb`: merge into another — resource files move under the umbrella (existing kept), it leaves the catalog, nothing is deleted; `name` = the redundant one, `into` = the umbrella, patched first to describe what it now covers.",
  "",
  "Never a near-duplicate: patch it, or add a reference.",
  "",
  SKILL_AUTHORING_GUIDE,
].join("\n");

const SKILL_MANAGE_PARAMETERS = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal("create"),
        Type.Literal("patch"),
        Type.Literal("write_file"),
        Type.Literal("remove_file"),
        Type.Literal("delete"),
        Type.Literal("absorb"),
      ],
      { description: "What to do with the library." },
    ),
    name: Type.String({
      description: "Skill id; for `create`, the new name.",
    }),
    description: Type.Optional(
      Type.String({
        description: "create only.",
      }),
    ),
    body: Type.Optional(
      Type.String({ description: "create only. Without frontmatter." }),
    ),
    old_string: Type.Optional(
      Type.String({
        description: "patch only. Verbatim, exactly once.",
      }),
    ),
    new_string: Type.Optional(
      Type.String({
        description: "patch only. The replacement.",
      }),
    ),
    file_path: Type.Optional(
      Type.String({
        description: "write_file / remove_file. `<root>/<name>`.",
      }),
    ),
    content: Type.Optional(
      Type.String({ description: "write_file only. Markdown." }),
    ),
    into: Type.Optional(
      Type.String({
        description: "absorb only. The umbrella.",
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * Build the `skill_manage` tool bound to one runtime host.
 *
 * One action per call, `create` first: the model is told to open the library
 * with `create` and refine it with `patch`, never to re-send a whole document
 * it could not see (the Skills section is a snapshot, like memory).
 */
export function createSkillManageTool(
  host: SkillManageHost,
  options: SkillManageOptions = {},
): AgentTool {
  return {
    name: "skill_manage",
    label: "Skill",
    description: SKILL_MANAGE_DESCRIPTION,
    parameters: SKILL_MANAGE_PARAMETERS,
    executionMode: "sequential",
    execute: async (_toolCallId, rawParams) => {
      const { runSkillManageAction } = await import("./skill-manage-actions.js");
      return runSkillManageAction(host, rawParams, options);
    },
  };
}
