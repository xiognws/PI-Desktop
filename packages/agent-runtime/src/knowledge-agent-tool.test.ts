import { describe, expect, it, vi } from "vitest";
import { createKnowledgeTool } from "./knowledge-agent-tool.js";
import type { KnowledgeToolHost } from "./knowledge-agent-tool.js";

interface Call {
  method: string;
  params: Record<string, unknown>;
}

function stubHost(
  projects: Array<{ id: number; path: string }>,
  saved: { id?: number; superseded?: number } = { id: 7 },
) {
  const calls: Call[] = [];
  const host: KnowledgeToolHost = {
    call: (async (method: string, params: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === "projects.list") {
        return { projects };
      }
      if (method === "knowledge.records.save") {
        return saved;
      }
      throw new Error(`unexpected host method: ${method}`);
    }) as KnowledgeToolHost["call"],
  };
  return { host, calls };
}

/** Read the single text block an AgentTool result carries. */
function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

describe("createKnowledgeTool", () => {
  it("writes into the project scope when the session project is registered", async () => {
    const { host, calls } = stubHost([
      { id: 4, path: "E:\\1_Project\\Pi\\PI-Desktop-master" },
      { id: 6, path: "E:\\AIOS" },
    ]);
    const tool = createKnowledgeTool(host, {
      projectPath: "E:/1_Project/Pi/PI-Desktop-master/",
    });

    const result = await tool.execute("call-1", {
      title: "Host owns SQLite",
      content: "Only host-core opens pi.sqlite.",
    });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({
      scope: "project",
      projectId: "4",
      recordType: "note",
      title: "Host owns SQLite",
      content: "Only host-core opens pi.sqlite.",
    });
    expect(textOf(result)).toContain("project knowledge base");
  });

  it("falls back to the personal scope when the project is not registered", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\other" }]);
    const tool = createKnowledgeTool(host, { projectPath: "E:\\unregistered" });

    const result = await tool.execute("call-2", {
      title: "t",
      content: "c",
    });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({ scope: "personal" });
    expect(save?.params).not.toHaveProperty("projectId");
    expect(textOf(result)).toContain("personal knowledge base");
  });

  it("uses the personal scope when the session has no project", async () => {
    const { host, calls } = stubHost([]);
    const tool = createKnowledgeTool(host);

    await tool.execute("call-3", { title: "t", content: "c" });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({ scope: "personal" });
  });

  it("refuses an explicit project scope without a registered project", async () => {
    const { host, calls } = stubHost([]);
    const tool = createKnowledgeTool(host, { projectPath: "E:\\unregistered" });

    const result = await tool.execute("call-4", {
      title: "t",
      content: "c",
      scope: "project",
    });

    expect(calls.some((call) => call.method === "knowledge.records.save")).toBe(false);
    expect(textOf(result)).toContain("project scope is unavailable");
    expect((result as { isError?: boolean }).isError).toBe(true);
  });

  it("still works when the host rejects projects.list", async () => {
    const calls: Call[] = [];
    const host: KnowledgeToolHost = {
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
        if (method === "projects.list") {
          // A reduced-RPC host (the agent sidecar before projects.list was
          // allowlisted) answers with -32601 instead of a project table.
          throw Object.assign(
            new Error("host method not allowed from sidecar: projects.list"),
            { code: -32601 },
          );
        }
        if (method === "knowledge.records.save") {
          return { id: 9 };
        }
        throw new Error(`unexpected host method: ${method}`);
      }) as KnowledgeToolHost["call"],
    };
    const tool = createKnowledgeTool(host, { projectPath: "E:\\proj" });

    const result = await tool.execute("call-6", { title: "t", content: "c" });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({ scope: "personal" });
    expect(save?.params).not.toHaveProperty("projectId");
    expect(textOf(result)).toContain("personal knowledge base");
  });

  it("forwards record type, tags and source reference", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\proj" }]);
    const tool = createKnowledgeTool(host, { projectPath: "E:\\proj" });

    await tool.execute("call-5", {
      title: "t",
      content: "c",
      recordType: "rule",
      module: "electron",
      tags: [" ipc ", "", "host"],
      sourceRef: "docs/adr/0478.md",
    });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({
      recordType: "rule",
      module: "electron",
      tags: "ipc,host",
      sourceRef: "docs/adr/0478.md",
    });
  });

  it("rejects a record without title or content", async () => {
    const { host, calls } = stubHost([]);
    const tool = createKnowledgeTool(host);

    const result = await tool.execute("call-6", { title: "  ", content: "c" });

    expect(calls.length).toBe(0);
    expect((result as { isError?: boolean }).isError).toBe(true);
  });

  it("retires the records it replaces and reports the count", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\proj" }], {
      id: 42,
      superseded: 2,
    });
    const tool = createKnowledgeTool(host, { projectPath: "E:\\proj" });

    const result = await tool.execute("call-7", {
      title: "Host owns SQLite",
      content: "Only host-core opens pi.sqlite.",
      supersedes: [9, 0, 11],
    });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).toMatchObject({ supersedes: [9, 11] });
    expect(textOf(result)).toContain("#42");
    expect(textOf(result)).toContain("retired 2 earlier record(s)");
  });

  it("omits supersedes when nothing is being replaced", async () => {
    const { host, calls } = stubHost([{ id: 4, path: "E:\\proj" }]);
    const tool = createKnowledgeTool(host, { projectPath: "E:\\proj" });

    await tool.execute("call-8", { title: "t", content: "c", supersedes: [] });

    const save = calls.find((call) => call.method === "knowledge.records.save");
    expect(save?.params).not.toHaveProperty("supersedes");
  });
});
