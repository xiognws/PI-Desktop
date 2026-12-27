import { describe, expect, it } from "vitest";
import { createKnowledgeSearchTool } from "./knowledge-search-tool.js";
import type { KnowledgeToolHost } from "./knowledge-agent-tool.js";

interface Call {
  method: string;
  params: Record<string, unknown>;
}

function stubHost(
  projects: Array<{ id: number; path: string }>,
  found: { records?: unknown[]; total?: number } = {},
) {
  const calls: Call[] = [];
  const host: KnowledgeToolHost = {
    call: (async (method: string, params: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === "projects.list") {
        return { projects };
      }
      if (method === "knowledge.records.search") {
        return found;
      }
      throw new Error(`unexpected host method: ${method}`);
    }) as KnowledgeToolHost["call"],
  };
  return { host, calls };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true;
}

const PROJECT = "E:/1_Project/Pi/PI-Desktop-master/";

describe("createKnowledgeSearchTool", () => {
  it("searches the project scope the session belongs to", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\1_Project\\Pi\\PI-Desktop-master" }]);

    await createKnowledgeSearchTool(host, { projectPath: PROJECT }).execute("call-1", {
      query: "sqlite",
    });

    const search = calls.find((call) => call.method === "knowledge.records.search");
    expect(search?.params).toMatchObject({
      scope: "project",
      projectId: "4",
      q: "sqlite",
      limit: 5,
    });
  });

  it("renders a hit with its id, module and excerpt", async () => {
    const { host } = stubHost([{ id: 4, path: "E:\\1_Project\\Pi\\PI-Desktop-master" }], {
      records: [
        {
          id: 12,
          module: "knowhow",
          record_type: "note",
          title: "Host owns SQLite",
          excerpt: "Only host-core opens pi.sqlite.",
          tags: "storage",
        },
      ],
      total: 1,
    });

    const text = textOf(
      await createKnowledgeSearchTool(host, { projectPath: PROJECT }).execute("call-1", {
        query: "sqlite",
      }),
    );

    expect(text).toContain('1 record matched "sqlite"');
    expect(text).toContain("#12 [knowhow/note] Host owns SQLite");
    expect(text).toContain("Only host-core opens pi.sqlite.");
    expect(text).toContain("tags: storage");
  });

  it("says so plainly when nothing matched", async () => {
    const { host } = stubHost([{ id: 4, path: "E:\\1_Project\\Pi\\PI-Desktop-master" }], {
      records: [],
      total: 0,
    });

    const result = await createKnowledgeSearchTool(host, { projectPath: PROJECT }).execute(
      "call-1",
      { query: "nothing-like-this" },
    );

    expect(textOf(result)).toContain('No knowledge record matched "nothing-like-this"');
    expect(isError(result)).toBe(false);
  });

  it("refuses the project scope outside a registered project and points at personal", async () => {
    const { host, calls } = stubHost([]);

    const result = await createKnowledgeSearchTool(host, { projectPath: PROJECT }).execute(
      "call-1",
      { query: "sqlite", scope: "project" },
    );

    expect(isError(result)).toBe(true);
    expect(textOf(result)).toContain("personal");
    expect(calls.some((call) => call.method === "knowledge.records.search")).toBe(false);
  });

  it("falls back to the personal scope when the session is not in a project", async () => {
    const { host, calls } = stubHost([]);

    await createKnowledgeSearchTool(host, {}).execute("call-1", { query: "sqlite" });

    const search = calls.find((call) => call.method === "knowledge.records.search");
    expect(search?.params).toMatchObject({ scope: "personal", q: "sqlite" });
    expect(search?.params).not.toHaveProperty("projectId");
  });

  it("clamps an oversized limit instead of passing it through", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\1_Project\\Pi\\PI-Desktop-master" }]);

    await createKnowledgeSearchTool(host, { projectPath: PROJECT }).execute("call-1", {
      query: "sqlite",
      limit: 500,
    });

    const search = calls.find((call) => call.method === "knowledge.records.search");
    expect(search?.params.limit).toBe(20);
  });

  it("rejects an empty query without touching the host", async () => {
    const { host, calls } = stubHost([]);

    const result = await createKnowledgeSearchTool(host, {}).execute("call-1", { query: "   " });

    expect(isError(result)).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
