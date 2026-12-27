/**
 * The read half of the project knowledge base for agent sessions (ADR 0478).
 *
 * The write half lives in `knowledge-agent-tool.ts`. Both resolve their scope
 * from the session's own project the same way, and this one goes through
 * `knowledge.records.search`, so records retired by a correction stay hidden
 * here for exactly the reason they stay hidden in the Knowledge page.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";

import {
  resolveProjectId,
  textResult,
  type KnowledgeScope,
  type KnowledgeToolHost,
  type KnowledgeToolOptions,
} from "./knowledge-agent-tool.js";

export const KNOWLEDGE_SEARCH_TOOL_NAME = "knowledge_search";

/** One row as `knowledge.records.search` returns it. */
interface RecordHit {
  id?: number;
  module?: string | null;
  record_type?: string | null;
  title?: string | null;
  excerpt?: string | null;
  tags?: string | null;
  source_ref?: string | null;
}

interface RecordSearchPayload {
  records?: RecordHit[];
  total?: number;
}

interface KnowledgeSearchParameters {
  query: string;
  scope?: KnowledgeScope;
  module?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;

const KNOWLEDGE_SEARCH_DESCRIPTION = `Search the project knowledge base: durable conventions, gotchas, decisions and facts recorded in earlier sessions.

Search before you rely on a convention you did not just read from the source (build and test commands, "we always ..." rules, a tool that behaves oddly on Windows), and before recording a new one: the answer may already be there, and a stale record should be corrected through the \`knowledge\` tool with \`supersedes\` rather than duplicated.

A hit is a hint, not proof. When it contradicts the current source, the source wins and the record is stale.

This tool only reads. Use \`knowledge\` to add or correct records.`;

const KNOWLEDGE_SEARCH_PARAMETERS = Type.Object({
  query: Type.String({
    minLength: 1,
    description: "Words to look for in record titles, bodies and tags.",
  }),
  scope: Type.Optional(
    Type.Union([Type.Literal("project"), Type.Literal("personal")], {
      description:
        "Defaults to the project this session is in; falls back to personal when the folder is not a registered project.",
    }),
  ),
  module: Type.Optional(
    Type.String({ description: "Optional module filter, such as `knowhow`." }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_LIMIT,
      description: `How many records to return. Defaults to ${DEFAULT_LIMIT}.`,
    }),
  ),
});

function formatHit(hit: RecordHit, position: number): string {
  const kind = [hit.module, hit.record_type].filter(Boolean).join("/");
  const title = (hit.title ?? "").trim() || "(untitled)";
  const lines = [
    `${position}. #${hit.id ?? "?"}${kind ? ` [${kind}]` : ""} ${title}`,
  ];
  const excerpt = (hit.excerpt ?? "").trim();
  if (excerpt) {
    lines.push(`   ${excerpt}`);
  }
  const meta = [
    hit.tags ? `tags: ${hit.tags}` : "",
    hit.source_ref ? `source: ${hit.source_ref}` : "",
  ].filter(Boolean);
  if (meta.length > 0) {
    lines.push(`   ${meta.join(" · ")}`);
  }
  return lines.join("\n");
}

export function createKnowledgeSearchTool(
  host: KnowledgeToolHost,
  options: KnowledgeToolOptions = {},
): AgentTool {
  return {
    name: KNOWLEDGE_SEARCH_TOOL_NAME,
    label: "Knowledge search",
    description: KNOWLEDGE_SEARCH_DESCRIPTION,
    parameters: KNOWLEDGE_SEARCH_PARAMETERS,
    executionMode: "sequential",
    execute: async (_toolCallId: string, rawParams: unknown) => {
      const params = (rawParams ?? {}) as KnowledgeSearchParameters;
      const query = String(params.query ?? "").trim();
      if (!query) {
        return textResult("`query` is required: pass the words to look for.", true);
      }

      const projectId = await resolveProjectId(host, options.projectPath);
      const scope: KnowledgeScope = params.scope ?? (projectId ? "project" : "personal");
      if (scope === "project" && !projectId) {
        return textResult(
          "The project scope is unavailable: this session is not inside a registered project. Resend with `scope: \"personal\"` to search the personal knowledge base.",
          true,
        );
      }

      const requested = Number(params.limit ?? DEFAULT_LIMIT);
      const limit = Math.min(
        Math.max(Number.isFinite(requested) ? Math.trunc(requested) : DEFAULT_LIMIT, 1),
        MAX_LIMIT,
      );

      const found = await host.call<RecordSearchPayload>("knowledge.records.search", {
        scope,
        ...(scope === "project" ? { projectId } : {}),
        q: query,
        ...(params.module ? { module: String(params.module) } : {}),
        limit,
      });

      const hits = Array.isArray(found?.records) ? found.records : [];
      if (hits.length === 0) {
        return textResult(`No knowledge record matched "${query}".`);
      }

      const total = typeof found?.total === "number" ? found.total : hits.length;
      const header =
        total > hits.length
          ? `${hits.length} of ${total} records matched "${query}":`
          : `${hits.length} record${hits.length === 1 ? "" : "s"} matched "${query}":`;
      return textResult([header, ...hits.map(formatHit)].join("\n"));
    },
  };
}
