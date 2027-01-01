/**
 * The built-in `knowledge` tool: one write path from an agent session into the
 * host knowledge base (ADR 0478).
 *
 * The knowledge base lives in the host database and is read by the Knowledge
 * page. Before this tool existed the only writer was the renderer bridge, so an
 * agent session had no way to record anything it learned. This tool closes that
 * gap without widening it: it can only create records, and the scope it writes
 * to is resolved from the session's own project rather than taken from the
 * model.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import type { RuntimeHost } from "./host-client.js";

/** The slice of the host this tool needs; kept narrow so tests can stub it. */
export type KnowledgeToolHost = Pick<RuntimeHost, "call">;

export interface KnowledgeToolOptions {
  /**
   * Absolute path of the project this session belongs to. When it matches a
   * registered project, records default to that project's scope.
   */
  projectPath?: string;
}

/** Record kinds the Knowledge page can display. */
const RECORD_TYPES = ["note", "rule", "contract", "exemplar"] as const;
type RecordType = (typeof RECORD_TYPES)[number];

const SCOPES = ["project", "personal"] as const;
export type KnowledgeScope = (typeof SCOPES)[number];

const KNOWLEDGE_DESCRIPTION = [
  "Save one durable knowledge record into this workspace's knowledge base.",
  "Use it for facts worth keeping across sessions: project rules, contracts,",
  "worked examples, or plain notes. The record appears in the Knowledge page.",
  "It cannot read or search the knowledge base; call `knowledge_search` for that.",
].join(" ");

const KNOWLEDGE_PARAMETERS = Type.Object({
  title: Type.String({ description: "Short, specific record title." }),
  content: Type.String({
    description: "The knowledge itself, in Markdown. Self-contained and factual.",
  }),
  recordType: Type.Optional(
    Type.Union(
      RECORD_TYPES.map((value) => Type.Literal(value)),
      { description: "Record kind. Defaults to note." },
    ),
  ),
  module: Type.Optional(
    Type.String({ description: "Owning module or area, when one applies." }),
  ),
  tags: Type.Optional(
    Type.Array(Type.String(), {
      description: "Lowercase tags for later retrieval.",
    }),
  ),
  sourceRef: Type.Optional(
    Type.String({
      description: "Where this came from: a file path, URL, or session hint.",
    }),
  ),
  supersedes: Type.Optional(
    Type.Array(Type.Number(), {
      description:
        "Ids of existing records this one replaces. The database stays the authority: older records are kept as history but retired from retrieval.",
    }),
  ),
  scope: Type.Optional(
    Type.Union(SCOPES.map((value) => Type.Literal(value)), {
      description:
        "Which knowledge base to write to. Defaults to the session's project when it is registered, otherwise the personal base.",
    }),
  ),
});

interface KnowledgeParameters {
  title: string;
  content: string;
  recordType?: RecordType;
  module?: string;
  tags?: string[];
  sourceRef?: string;
  supersedes?: number[];
  scope?: KnowledgeScope;
}

export interface ProjectListPayload {
  projects?: Array<{ id?: number | string; path?: string | null }>;
}

interface SavedRecordPayload {
  id?: number | string;
  /** Number of earlier records the host retired on this write. */
  superseded?: number;
}

/**
 * Compare two filesystem paths the way the host stores project paths: the host
 * keeps whatever absolute form the user opened, and Windows paths arrive with
 * either separator and either case.
 */
export function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Map this session's project path onto a registered project id, if any. */
export async function resolveProjectId(
  host: KnowledgeToolHost,
  projectPath: string | undefined,
): Promise<string | undefined> {
  if (!projectPath) {
    return undefined;
  }
  const target = normalizePath(projectPath);
  if (!target) {
    return undefined;
  }
  let listed: ProjectListPayload | undefined;
  try {
    listed = await host.call<ProjectListPayload>("projects.list", {});
  } catch {
    // Best effort: the project id only widens scope resolution. Hosts with a
    // reduced RPC surface reject the lookup, and that must not take the whole
    // tool down — the same tolerance host-ports applies to withSessionProjectIds.
    return undefined;
  }
  const match = (listed?.projects ?? []).find(
    (project) =>
      typeof project.path === "string" &&
      normalizePath(project.path) === target,
  );
  if (match?.id === undefined || match.id === null) {
    return undefined;
  }
  return String(match.id);
}

export function textResult(text: string, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details: {},
    ...(isError ? { isError: true } : {}),
  };
}

export function createKnowledgeTool(
  host: KnowledgeToolHost,
  options: KnowledgeToolOptions = {},
): AgentTool {
  return {
    name: "knowledge",
    label: "Knowledge",
    description: KNOWLEDGE_DESCRIPTION,
    parameters: KNOWLEDGE_PARAMETERS,
    executionMode: "sequential",
    execute: async (_toolCallId: string, rawParams: unknown) => {
      const params = (rawParams ?? {}) as KnowledgeParameters;
      const title = String(params.title ?? "").trim();
      const content = String(params.content ?? "").trim();
      if (!title || !content) {
        return textResult("Both `title` and `content` are required.", true);
      }

      const projectId = await resolveProjectId(host, options.projectPath);
      const scope: KnowledgeScope =
        params.scope ?? (projectId ? "project" : "personal");
      if (scope === "project" && !projectId) {
        return textResult(
          "The project scope is unavailable: this session is not inside a registered project. Resend with `scope: \"personal\"` to use the personal knowledge base.",
          true,
        );
      }

      const tags = Array.isArray(params.tags)
        ? params.tags
            .map((tag) => String(tag).trim())
            .filter((tag) => tag.length > 0)
            .join(",")
        : "";

      const supersedes = Array.isArray(params.supersedes)
        ? params.supersedes
            .map((value) => Number(value))
            .filter((value) => Number.isInteger(value) && value > 0)
        : [];

      const saved = await host.call<SavedRecordPayload>(
        "knowledge.records.save",
        {
          scope,
          ...(scope === "project" ? { projectId } : {}),
          recordType: params.recordType ?? "note",
          title,
          content,
          ...(params.module ? { module: String(params.module) } : {}),
          ...(tags ? { tags } : {}),
          ...(params.sourceRef ? { sourceRef: String(params.sourceRef) } : {}),
          ...(supersedes.length > 0 ? { supersedes } : {}),
        },
      );

      const id = saved?.id;
      const retired =
        typeof saved?.superseded === "number" ? saved.superseded : 0;
      const retiredNote =
        retired > 0 ? `, and retired ${retired} earlier record(s)` : "";
      return textResult(
        `Saved knowledge record${id === undefined ? "" : ` #${String(id)}`} to the ${scope} knowledge base: ${title}${retiredNote}`,
      );
    },
  };
}
