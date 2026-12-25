import { createServer, type ServerResponse } from "node:http";
import type { AgentEventEnvelope, SubagentDefinition } from "@pi-desktop/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { DesktopAgentRuntime, type AgentRuntimeOptions } from "./runtime.js";

type Request = {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ function: { name: string } }>;
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function reply(
  res: ServerResponse,
  model: string,
  text: string,
  calls: Array<{ name: string; args: unknown }> = [],
) {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  const delta = calls.length
    ? {
        role: "assistant",
        tool_calls: calls.map(({ name, args }, index) => ({
          index,
          id: `call-${model}-${index}`,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      }
    : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? "tool_calls" : "stop" }] })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function modelServer(
  handle: (request: Request, response: ServerResponse, index: number) => void | Promise<void>,
) {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const part of req) raw += part;
      const request = JSON.parse(raw) as Request;
      requests.push(request);
      await handle(request, res, requests.length);
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: "fixture",
    name: "Fixture",
    modelId,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: "fixture",
    authKind: "api_key_and_base_url",
    apiStyle: "openai-chat",
    supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  });
  return { provider, requests };
}

const worker: SubagentDefinition = {
  name: "fixer",
  source: "builtin",
  description: "Fix code.",
  prompt: "Fix code.",
  tools: ["Read", "Write", "Bash"],
  permission: "ask",
};

type Dispatch = (method: string, params?: unknown) => unknown;

function session(
  provider: RuntimeProviderConfig,
  dispatch: Dispatch,
  overrides: Partial<AgentRuntimeOptions> = {},
) {
  const events: AgentEventEnvelope[] = [];
  const runtime = new DesktopAgentRuntime({
    sessionId: "fixture-session",
    mode: "agent",
    provider,
    subagents: [worker],
    thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    host: { call: async <T>(method: string, params?: unknown) => (await dispatch(method, params)) as T },
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  cleanups.push(() => runtime.dispose());
  return { runtime, events };
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join("\n");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return [record.text, record.content, record.result].map(textOf).join("\n");
  }
  return "";
}

function systemText(request: Request): string {
  return request.messages.filter((message) => message.role === "system").map((message) => textOf(message.content)).join("\n");
}

type ToolEnd = { type: "tool_end"; result?: unknown; isError?: boolean };

function toolEnds(events: readonly AgentEventEnvelope[]): ToolEnd[] {
  return events.flatMap(({ event }) =>
    event.type === "tool_end" ? [event as unknown as ToolEnd] : [],
  );
}

describe("Smart mode supervision in the runtime", () => {
  it("puts the orchestrating brief in the system prompt and refuses worker tools on that half", async () => {
    let executed = 0;
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Bash", args: { command: "echo hi" } }]);
      }
      reply(res, req.model, "Delegated.");
    });
    const { runtime, events } = session(
      f.provider("main"),
      (method) => {
        if (method === "tools.execute") {
          executed += 1;
          return { ok: true, content: { content: "ran" } };
        }
        return undefined;
      },
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "fixture/worker",
        subagentProviders: { "fixture/worker": f.provider("worker") },
        subagentModelKeys: ["fixture/worker"],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    expect(f.requests).toHaveLength(2);
    expect(systemText(f.requests[0])).toContain("orchestrating half");
    expect(systemText(f.requests[0])).toContain("Omit `model`");
    // The worker's tool is still declared, so the model reaches the gate and
    // reads a refusal that names the fix, rather than a bare "tool not found".
    expect(f.requests[0].tools?.map((entry) => entry.function.name)).toContain("Bash");
    const ends = toolEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ type: "tool_end", isError: true });
    expect(textOf(ends[0].result)).toContain("Refused: `Bash` is the worker half's job");
    expect(textOf(ends[0].result)).toContain("Task");
    expect(executed).toBe(0);
    expect(JSON.stringify(f.requests[1].messages)).toContain("Refused: `Bash` is the worker half's job");
  });

  it("opens the gate after two failed delegations so the turn can still finish", async () => {
    const script = [
      { name: "Task", args: { agent: "missing-agent", task: "Check." } },
      { name: "Bash", args: { command: "echo before" } },
      { name: "Task", args: { agent: "missing-agent", task: "Check." } },
      { name: "Bash", args: { command: "echo after" } },
    ];
    const f = await modelServer((req, res, index) => {
      const step = script[index - 1];
      if (step) return reply(res, req.model, "", [step]);
      reply(res, req.model, "Finished.");
    });
    const executed: string[] = [];
    const { runtime, events } = session(
      f.provider("main"),
      (method, params) => {
        if (method === "tools.execute") {
          executed.push(String((params as { args?: { command?: string } }).args?.command));
          return { ok: true, content: { content: "ran" } };
        }
        return undefined;
      },
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "fixture/worker",
        subagentProviders: { "fixture/worker": f.provider("worker") },
        subagentModelKeys: ["fixture/worker"],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    // First two delegations fail, then the gate opens for the third Bash call.
    expect(executed).toEqual(["echo after"]);
    const bashEnds = toolEnds(events).filter(
      (event) => textOf(event.result).includes("Bash") || textOf(event.result).includes("ran"),
    );
    expect(bashEnds.some((event) => textOf(event.result).includes("Refused: `Bash`"))).toBe(true);
    expect(bashEnds.some((event) => textOf(event.result).includes("ran"))).toBe(true);
  });

  it("hands a stuck cheap turn to the strong half mid-turn", async () => {
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Read", args: { path: "missing.txt" } }]);
      }
      reply(res, req.model, "Escalated answer.");
    });
    const { runtime } = session(
      f.provider("sub"),
      (method) => {
        if (method === "tools.execute") return { ok: false, content: "read failed" };
        return undefined;
      },
      {
        smartTurn: { tier: "sub", reason: "first-turn" },
        escalation: {
          provider: f.provider("main"),
          policy: { afterToolErrors: 1, afterTotalToolErrors: 0, afterSteps: 0, afterBudgetUsed: 0 },
        },
      },
    );
    await runtime.prompt("Read the file", "user-1", "turn-1");
    expect(f.requests).toHaveLength(2);
    expect(f.requests[0].model).toBe("sub");
    expect(f.requests[1].model).toBe("main");
    expect(systemText(f.requests[0])).not.toContain("orchestrating half");
  });

  it("updates the orchestrating prompt when a reused runtime switches tier", async () => {
    const f = await modelServer((req, res) => reply(res, req.model, "ok"));
    const { runtime } = session(f.provider("main"), () => undefined, {
      smartTurn: { tier: "main", reason: "first-turn" },
      delegationDefaultModel: "fixture/worker",
      subagentProviders: { "fixture/worker": f.provider("worker") },
      subagentModelKeys: ["fixture/worker"],
    });
    const promptOf = () => (runtime as unknown as { composedSystemPrompt: string }).composedSystemPrompt;
    expect(promptOf()).toContain("orchestrating half");
    runtime.setSmartMode({
      smartTurn: { tier: "sub", reason: "first-turn" },
      delegationDefaultModel: "fixture/worker",
    });
    expect(promptOf()).not.toContain("orchestrating half");
    expect(promptOf()).toContain("Do the work yourself by default");
  });

  it("runs a Task without model on the snapshot's worker half, not the main model", async () => {
    let executed = 0;
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Inspect the fixture." } }]);
      }
      if (req.model === "worker") {
        executed += 1;
      }
      reply(res, req.model, "Delegated.");
    });
    const { runtime, events } = session(
      f.provider("main"),
      (method) => {
        if (method === "tools.execute") return { ok: true, content: "ran" };
        return undefined;
      },
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "fixture/worker",
        subagentProviders: { "fixture/worker": f.provider("worker") },
        subagentModelKeys: ["fixture/worker"],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    // The turn's request sequence is `main -> (Task -> worker turn) -> main`:
    // the parent opens and closes on the main half, and the delegated turn in
    // between must run on the snapshot's worker half, not the main model.
    expect(f.requests[0].model).toBe("main");
    expect(f.requests.some((request) => request.model === "worker")).toBe(true);
    expect(executed).toBeGreaterThan(0);
    expect(f.requests.every((request) => request.model === "main" || request.model === "worker")).toBe(true);
    expect(toolEnds(events).some((event) => event.isError)).toBe(false);
    expect(toolEnds(events).some((event) => event.isError && textOf(event.result).includes("not available for delegation"))).toBe(false);
  });

  it("refuses a Task instead of silently running the main model when the worker key is missing", async () => {
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Inspect the fixture." } }]);
      }
      reply(res, req.model, "Finished.");
    });
    const { runtime, events } = session(
      f.provider("main"),
      () => undefined,
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "fixture/worker",
        subagentProviders: {},
        subagentModelKeys: [],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    const ends = toolEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0].isError).toBe(true);
    expect(textOf(ends[0].result)).toContain("fixture/worker");
    expect(textOf(ends[0].result)).toContain("no longer available");
    // No worker/model request was ever made — the main model did not run the task.
    expect(f.requests).toHaveLength(2);
    expect(f.requests.every((request) => request.model === "main")).toBe(true);
  });

  it("refuses a Task when the delegation key drifted to a different model", async () => {
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Inspect the fixture." } }]);
      }
      reply(res, req.model, "Finished.");
    });
    const { runtime, events } = session(
      f.provider("main"),
      () => undefined,
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "fixture/worker",
        subagentProviders: { "fixture/worker": f.provider("stale-worker") },
        subagentModelKeys: ["fixture/worker"],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    const ends = toolEnds(events);
    expect(ends).toHaveLength(1);
    expect(ends[0].isError).toBe(true);
    expect(textOf(ends[0].result)).toContain("fixture/worker");
    expect(f.requests).toHaveLength(2);
    expect(f.requests.every((request) => request.model === "main")).toBe(true);
  });

  it("resolves a worker key whose provider part contains a slash", async () => {
    // Regression: the worker key was split with indexOf("/"), which breaks
    // when the provider part (name or vendorKey) contains "/" — e.g. a
    // user-defined provider named "my/provider". The key "my/provider/worker"
    // was split into providerPart="my", modelPart="provider/worker", and the
    // binding check failed even though the binding was correct.
    // The fix reconstructs the key from the binding's fields instead of parsing.
    let executed = 0;
    const f = await modelServer((req, res, index) => {
      if (index === 1) {
        return reply(res, req.model, "", [{ name: "Task", args: { agent: "fixer", task: "Inspect the fixture." } }]);
      }
      if (req.model === "worker") {
        executed += 1;
      }
      reply(res, req.model, "Delegated.");
    });
    // Create a provider whose name contains "/" — the key will be
    // "my/provider/worker" (name/modelId), which has two slashes.
    const slashProvider = { ...f.provider("worker"), name: "my/provider" };
    const { runtime, events } = session(
      f.provider("main"),
      (method) => {
        if (method === "tools.execute") return { ok: true, content: "ran" };
        return undefined;
      },
      {
        smartTurn: { tier: "main", reason: "first-turn" },
        delegationDefaultModel: "my/provider/worker",
        subagentProviders: { "my/provider/worker": slashProvider },
        subagentModelKeys: ["my/provider/worker"],
      },
    );
    await runtime.prompt("Fix the failing test", "user-1", "turn-1");
    // The Task should have been delegated to the worker, not refused.
    expect(toolEnds(events).some((event) => event.isError && textOf(event.result).includes("not available for delegation"))).toBe(false);
    expect(executed).toBeGreaterThan(0);
    expect(f.requests.some((request) => request.model === "worker")).toBe(true);
  });
});
