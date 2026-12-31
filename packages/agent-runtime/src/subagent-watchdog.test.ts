import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { Type } from "typebox";
import { SUBAGENT_IDLE_WATCHDOG_MS, SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { SUBAGENT_CHECKPOINT_STEPS } from "./subagent-budget.js";

type Request = { model: string; messages: Array<{ role: string; content: unknown; tool_call_id?: string; tool_calls?: Array<{ id: string }> }> };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function answer(res: ServerResponse, model: string, tool = false) {
  const delta = tool
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${Math.random()}`, type: "function", function: { name: "Edit", arguments: "{}" } }] }
    : { role: "assistant", content: "Completed with retained work." };
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}

async function fixture(options: {
  /** Never answer requests for these models; the socket stays open. */
  hang?: string[];
  /** Requests answered with a tool call, bounded per model so runs terminate. */
  toolRounds?: Partial<Record<string, number>>;
  toolFails?: boolean;
  onRequest?: (request: Request) => void;
} = {}) {
  const requests: Request[] = [];
  const remaining = new Map(Object.entries(options.toolRounds ?? {}).map(([model, rounds]) => [model, rounds ?? 0]));
  let toolCalls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const part of req) raw += part;
    const request = JSON.parse(raw) as Request;
    requests.push(request);
    options.onRequest?.(request);
    if ((options.hang ?? []).includes(request.model)) return; // keep the socket open, never answer
    const left = remaining.get(request.model) ?? 0;
    if (left > 0) {
      remaining.set(request.model, left - 1);
      answer(res, request.model, true);
      return;
    }
    answer(res, request.model);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const provider = (modelId: string): RuntimeProviderConfig => ({
    id: modelId, name: modelId, modelId,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: `fixture-${modelId}`, authKind: "api_key_and_base_url", apiStyle: "openai-chat",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
  });
  const events: AgentEventEnvelope[] = [];
  const tool: AgentTool = {
    name: "Edit", label: "Edit", description: "Fails on purpose.", parameters: Type.Object({}),
    execute: async () => {
      toolCalls += 1;
      if (options.toolFails) throw new Error("boom");
      return { content: [{ type: "text", text: "Saved" }], details: {} };
    },
  };
  const run = (overrides: Partial<SubagentRunOptions> = {}) => new SubagentRun({
    definition: { name: "worker", description: "Fixture", tools: ["Edit"], prompt: "Finish.", source: "user" },
    sessionId: "s", parentToolCallId: "task", task: "Finish the work.", systemPrompt: "Finish the work.",
    provider: provider("primary"), thinkingLevel: "off", tools: [tool],
    onEvent: (event) => events.push(event), ...overrides,
  }).run();
  return { run, provider, requests, events, toolCalls: () => toolCalls };
}

describe("subagent idle watchdog", () => {
  it("defaults the idle watchdog to five minutes", () => {
    expect(SUBAGENT_IDLE_WATCHDOG_MS).toBe(300_000);
  });

  it("settles a hung provider request as failed instead of running forever", async () => {
    const f = await fixture({ hang: ["primary"] });
    // Generous enough to cover the first request's lazy adapter import, still
    // far below the production default.
    const result = await f.run({ idleWatchdogMs: 1_500 });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_IDLE_TIMEOUT");
    // The parent reads the safe canned message for this code, not the
    // watchdog's own wording (see `safeDelegationFailure`).
    expect(result.error?.message).toContain("idle timeout");
    expect(result.reportKind).toBe("diagnostic");
    expect(f.requests).toHaveLength(1);
  });

  it("does not fire while the run keeps making progress", async () => {
    const f = await fixture({ toolRounds: { primary: 2 } });
    const result = await f.run({ idleWatchdogMs: 250 });
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
    expect(f.requests.every((request) => request.model === "primary")).toBe(true);
  });
});

describe("subagent total-budget watchdog", () => {
  it("stops a delegate that exceeds its tool-call budget", async () => {
    const f = await fixture({ toolRounds: { primary: 8 } });
    const result = await f.run({ maxToolCalls: 2, maxWallClockMs: 60_000 });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_BUDGET_EXCEEDED");
    expect(result.error?.message).toContain("budget");
    expect(result.reportKind).toBe("diagnostic");
  });

  it("stops a delegate that exceeds its wall-clock budget", async () => {
    const f = await fixture({ toolRounds: { primary: 8 } });
    const result = await f.run({ maxToolCalls: 500, maxWallClockMs: 1 });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_BUDGET_EXCEEDED");
  });

  it("leaves a delegate inside its budget alone", async () => {
    const f = await fixture({ toolRounds: { primary: 2 } });
    const result = await f.run({ maxToolCalls: 50, maxWallClockMs: 60_000 });
    expect(result.status).toBe("completed");
    expect(result.error).toBeUndefined();
  });

  it("queues a wrap-up instruction once the delegate nears its tool-call ceiling", async () => {
    const f = await fixture({ toolRounds: { primary: 8 } });
    const delivered: string[] = [];
    const result = await f.run({
      maxToolCalls: 6,
      maxWallClockMs: 60_000,
      onInstructionDelivered: (_id, content) => delivered.push(content),
    });
    expect(result.error?.code).toBe("SUBAGENT_BUDGET_EXCEEDED");
    const wrapups = delivered.filter((content) => content.includes("Tool budget nearly spent"));
    expect(wrapups).toHaveLength(1);
    expect(wrapups[0]).toContain("Stop exploring now");
  });

  it("still aborts a delegate that exceeds its tool-call budget after the wrap-up", async () => {
    const f = await fixture({ toolRounds: { primary: 8 } });
    const result = await f.run({ maxToolCalls: 6, maxWallClockMs: 60_000 });
    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("SUBAGENT_BUDGET_EXCEEDED");
  });

  it("tells the delegate its total tool-call budget in the system prompt", async () => {
    const f = await fixture({ toolRounds: { primary: 2 } });
    const result = await f.run({ maxToolCalls: 50, maxWallClockMs: 60_000 });
    expect(result.status).toBe("completed");
    const system = f.requests[0]?.messages.find((message) => message.role === "system");
    expect(String(system?.content ?? "")).toContain("Tool-call budget: about 50 tool calls");
  });

  it("queues a progress checkpoint at the cadence and stays out of the wrap-up zone", async () => {
    const f = await fixture({ toolRounds: { primary: SUBAGENT_CHECKPOINT_STEPS + 10 } });
    const delivered: string[] = [];
    const result = await f.run({
      maxToolCalls: SUBAGENT_CHECKPOINT_STEPS + 10,
      maxWallClockMs: 60_000,
      onInstructionDelivered: (_id, content) => delivered.push(content),
    });
    expect(result.error?.code).toBe("SUBAGENT_BUDGET_EXCEEDED");
    const checkpoints = delivered.filter((content) => content.includes("Progress checkpoint"));
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toContain(
      `(${SUBAGENT_CHECKPOINT_STEPS} of about ${SUBAGENT_CHECKPOINT_STEPS + 10} tool calls used)`,
    );
    expect(delivered.filter((content) => content.includes("Tool budget nearly spent"))).toHaveLength(1);
  });

});

describe("subagent escalation fallback", () => {
  const policy = { afterToolErrors: 3, afterTotalToolErrors: 3, afterSteps: 0, afterBudgetUsed: 0 };

  it("hands a stuck tool-error loop to the strong half and completes there", async () => {
    const f = await fixture({ toolRounds: { primary: 3 }, toolFails: true });
    const changes: Array<{ modelId: string; key: string }> = [];
    const result = await f.run({
      escalation: { provider: f.provider("strong"), policy },
      onModelChange: (provider, _level, key) => changes.push({ modelId: provider.modelId, key }),
    });
    expect(result.status).toBe("completed");
    expect(result.report).toBe("Completed with retained work.");
    expect(result.error).toBeUndefined();
    expect(result.modelId).toBe("strong");
    expect(changes).toEqual([{ modelId: "strong", key: "escalation" }]);
    const models = f.requests.map((request) => request.model);
    expect(models[0]).toBe("primary");
    expect(models.at(-1)).toBe("strong");
    expect(models.filter((model) => model === "primary").length).toBe(3);
  });

  it("stays on the delegation model while tool errors stay under the policy", async () => {
    const f = await fixture({ toolRounds: { primary: 2 } });
    const changes: string[] = [];
    const result = await f.run({
      escalation: { provider: f.provider("strong"), policy },
      onModelChange: (_provider, _level, key) => changes.push(key),
    });
    expect(result.status).toBe("completed");
    expect(changes).toEqual([]);
    expect(f.requests.every((request) => request.model === "primary")).toBe(true);
  });

  it("escalates once per run even when the strong half keeps calling tools", async () => {
    const f = await fixture({ toolRounds: { primary: 3, strong: 2 }, toolFails: true });
    const changes: string[] = [];
    const result = await f.run({
      escalation: { provider: f.provider("strong"), policy },
      onModelChange: (_provider, _level, key) => changes.push(key),
    });
    expect(changes).toEqual(["escalation"]);
    expect(result.status).toBe("completed");
    expect(result.modelId).toBe("strong");
    const models = f.requests.map((request) => request.model);
    expect(models.filter((model) => model === "primary").length).toBe(3);
    expect(models.at(-1)).toBe("strong");
  });

  it("does not escalate without an escalation binding", async () => {
    const f = await fixture({ toolRounds: { primary: 3 }, toolFails: true });
    const changes: string[] = [];
    const result = await f.run({ onModelChange: (_p, _l, key) => changes.push(key) });
    expect(changes).toEqual([]);
    expect(result.status).toBe("completed");
    expect(f.requests.every((request) => request.model === "primary")).toBe(true);
  });
});

describe("smart delegation model binding", () => {
  // Regression guard for the delegation-level escalation injection that used
  // to repoint a Task subagent at the main model mid-run. A delegate's model
  // is a frozen binding key (`workerKey`), so the session runtime must build
  // the SubagentRun without any escalation binding; the pair's strong half is
  // only ever reached via the parent turn's own promotion.
  const runtimeSource = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");

  /**
   * The object literal passed to the delegation path's `new SubagentRun(...)`.
   * Anchored on the assignment to `subagentRun`: runtime.ts also builds a
   * SubagentRun for skill review, and that one is not a Task delegation.
   */
  function delegationRunOptions(): string {
    const start = runtimeSource.indexOf("subagentRun = new SubagentRun({");
    if (start < 0) throw new Error("no delegation SubagentRun construction found in runtime.ts");
    const end = runtimeSource.indexOf("\n          });", start);
    if (end < 0) throw new Error("could not delimit the delegation options literal");
    return runtimeSource.slice(start, end);
  }

  it("builds Task delegations without an escalation binding", () => {
    expect(delegationRunOptions()).not.toMatch(/\bescalation\s*:/);
  });

  it("still forwards the definition's idle timeout to the delegation watchdog", () => {
    const options = delegationRunOptions();
    expect(options).toMatch(/\bidleWatchdogMs\s*:/);
    // The value must come from the resolved definition, not the hard default.
    expect(runtimeSource).toMatch(/definition\.idleTimeoutSeconds/);
  });
});
