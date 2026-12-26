/**
 * CLAIM 2 - executed proof.
 *
 * A delegated worker is its own `SubagentRun` (`runtime.ts:6296`) built with
 * its own `beforeToolCall` (`runtime.ts:6342-6346`) that only records the call
 * and `return undefined`. The Smart delegation guard and the plugin
 * `tool_call` gate live only in the MAIN loop's `beforeToolCall`
 * (`runtime.ts:3512`, `:3518-3524`, `:3526`), so a worker's `Bash` / `Edit` /
 * `Write` calls reach `execute`.
 *
 * Construction mirrors `subagent.test.ts` `createRun()` + the faux-provider
 * drive, injecting the faux stream through `SubagentRunOptions.streamFn`
 * rather than reaching into the run's private agent.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SubagentDefinition } from "@pi-desktop/shared";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { SubagentRun, type SubagentRunOptions } from "./subagent.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { delegationRefusal, keepsWithOrchestrator } from "./smart-mode.js";

const WORKER_TOOLS = ["Bash", "Edit", "Write"];
const delegateWiring = async () => undefined;

const provider: RuntimeProviderConfig = {
  id: "faux",
  name: "Faux",
  modelId: "faux-model",
  apiKey: "test-key",
  supportsReasoning: false,
  supportedThinkingLevels: ["off"],
};


/** Worker loop with the delegate wiring: nothing is refused, all tools run. */
async function delegateExecutions() {
  const executed: string[] = [];
  const calls: unknown[] = [];
  const faux = createFauxCore({ api: "openai-responses", provider: provider.id });
  const tools: AgentTool[] = WORKER_TOOLS.map((name): AgentTool => ({
    name,
    label: name,
    description: `worker ${name}`,
    parameters: Type.Object({}),
    execute: async () => {
      executed.push(name);
      return { content: [{ type: "text", text: `executed:${name}` }], details: {} };
    },
  }));
  const run = new SubagentRun({
    definition: {
      name: "worker", description: "Worker", tools: [...WORKER_TOOLS],
      prompt: "Finish the delegated edit.", source: "user",
    } as SubagentDefinition,
    sessionId: "session", turnId: "turn", parentToolCallId: "tool-call",
    task: "Finish the delegated edit.", provider, thinkingLevel: "off",
    systemPrompt: "Finish the delegated task.", tools,
    streamFn: faux.streamSimple,
    onEvent: () => {},
    beforeToolCall: async (context) => {
      calls.push((context as { toolCall?: { name?: string } }).toolCall?.name ?? null);
      return delegateWiring();
    },
  } satisfies SubagentRunOptions);
  faux.setResponses([
    fauxAssistantMessage(WORKER_TOOLS.map((name, index) => ({
      type: "toolCall", id: `call-${index}`, name, arguments: {},
    })) as never),
    fauxAssistantMessage([{
      type: "text", text: "Delegated work finished.",
      textSignature: JSON.stringify({ v: 1, id: "msg_report", phase: "final_answer" }),
    }]),
  ]);
  const result = await run.run();
  return { result, executed, calls };
}

describe("delegate tool calls bypass the smart delegation gate", () => {
  it("executes every worker Bash/Edit/Write call through the delegate beforeToolCall", async () => {
    const { result, executed, calls } = await delegateExecutions();
    console.info(`delegate run status=${result.status}`);
    // The gate seam was reached once per tool call...
    expect(calls).toHaveLength(WORKER_TOOLS.length);
    // ...and refused none of them: every tool ran.
    expect(executed).toEqual(WORKER_TOOLS);
  });

  it("refuses the same tools in an armed main-loop gate via the real Smart helpers", async () => {
    const refused = WORKER_TOOLS.filter((name) => !keepsWithOrchestrator(name));
    expect(refused).toContain("Bash");
    expect(refused.length).toBeGreaterThan(0);
    for (const name of refused) {
      expect(delegationRefusal(name)).toContain(name);
    }
  });

  it("keeps both gates out of the delegate construction in runtime.ts", () => {
    const lines = readFileSync(fileURLToPath(new URL("./runtime.ts", import.meta.url)), "utf8").split(/\r?\n/);
    const delegate = lines.findIndex((line) => line.includes("subagentRun = new SubagentRun({"));
    expect(delegate).toBeGreaterThan(0);
    const block = lines.slice(delegate, delegate + 60);
    const start = block.findIndex((line) => line.trim().startsWith("beforeToolCall:"));
    expect(start).toBeGreaterThan(-1);
    const wiring = block.slice(start, start + 6).join("\n");
    expect(wiring).toContain("preparePathToolCall(");
    expect(wiring).toContain("registerBatchCall(");
    expect(wiring).toContain("return undefined;");
    for (const token of ["block", "delegationGateActive", "keepsWithOrchestrator", "delegationRefusal", "extensionToolCall"]) {
      expect(wiring).not.toContain(token);
    }
    // Both gates exist, and strictly above the delegate (main loop only).
    const smart = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes("keepsWithOrchestrator("));
    const plugin = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes("this.extensionToolCall("));
    expect(smart.length).toBeGreaterThan(0);
    expect(plugin.length).toBeGreaterThan(0);
    for (const hit of [...smart, ...plugin]) expect(hit.index).toBeLessThan(delegate);
  });
});
