import type { AgentSidecar } from "../agent-sidecar";
import type { RuntimeState } from "./context";

type ToolResultPage = {
  callId: string;
  toolName?: string;
  status?: string;
  chars: number;
  offset: number;
  nextOffset: number;
  truncated: boolean;
  text: string;
};

/**
 * Register the `ReadToolResult` local tool: the provider view bounds or
 * elides stale tool output, while the canonical transcript keeps the full
 * body. The marker's callId is the model's handle to the evidence it lost.
 */
export function registerReadToolResultTool(
  sidecar: AgentSidecar,
  getHost: () => RuntimeState["host"],
): void {
  sidecar.setLocalTool("ReadToolResult", async ({ args, sessionId }) => {
    const input = (args ?? {}) as { callId?: unknown; offset?: unknown; limit?: unknown };
    const callId = typeof input.callId === "string" ? input.callId.trim() : "";
    if (!callId) {
      return {
        ok: false,
        isError: true,
        content:
          "ReadToolResult: `callId` is required: use the id named in the elided or bounded tool output.",
      };
    }
    if (
      input.offset !== undefined &&
      (typeof input.offset !== "number" || !Number.isFinite(input.offset) || input.offset < 0)
    ) {
      return {
        ok: false,
        isError: true,
        content: "ReadToolResult: `offset` must be a non-negative integer.",
      };
    }
    if (
      input.limit !== undefined &&
      (typeof input.limit !== "number" || !Number.isFinite(input.limit) || input.limit < 1)
    ) {
      return {
        ok: false,
        isError: true,
        content: "ReadToolResult: `limit` must be a positive integer.",
      };
    }
    const host = getHost();
    if (!host) {
      return { ok: false, isError: true, content: "ReadToolResult: host is unavailable." };
    }
    try {
      const page = await host.call<ToolResultPage>("session.readToolResult", {
        sessionId,
        callId,
        ...(input.offset !== undefined ? { offset: Math.floor(input.offset) } : {}),
        ...(input.limit !== undefined ? { limit: Math.floor(input.limit) } : {}),
      });
      const header = `[ReadToolResult ${page.toolName ?? "tool"} callId ${page.callId} status ${page.status ?? "unknown"} chars ${page.chars} offset ${page.offset} nextOffset ${page.nextOffset}${page.truncated ? " truncated" : ""}]`;
      const next = page.truncated
        ? `\n\n[more: call ReadToolResult with callId "${page.callId}" offset ${page.nextOffset}]`
        : "";
      return { ok: true, content: `${header}\n${page.text}${next}` };
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `ReadToolResult: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  });
}
