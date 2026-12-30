import { describe, expect, it } from "vitest";
import type { UiMessage } from "@pi-desktop/shared";
import {
  MAX_TRANSCRIPT_READ_CHARS,
  accountDelegationTranscript,
  renderDelegationTranscript,
} from "./delegation-transcript.js";

function assistant(content: string): UiMessage {
  return { role: "assistant", content } as unknown as UiMessage;
}

function toolCall(toolName: string, input: Record<string, unknown> = {}): UiMessage {
  return { role: "assistant", content: "", toolName, toolCallId: "c1", toolInput: input } as unknown as UiMessage;
}

function toolResult(text: string, toolName = "Read"): UiMessage {
  return { role: "tool", content: text, toolName, toolCallId: "c1" } as unknown as UiMessage;
}

describe("accountDelegationTranscript", () => {
  it("collects assistant prose, files read and tool usage", () => {
    const rows = [
      assistant("Starting the investigation."),
      toolCall("Read", { file_path: "packages/agent-runtime/src/runtime.ts" }),
      toolResult("contents"),
      toolCall("Read", { file_path: "packages/agent-runtime/src/runtime.ts" }),
      toolResult("contents"),
      assistant("Found the root cause in delegation-report.ts."),
    ];
    const account = accountDelegationTranscript(rows);
    expect(account.assistantMessages).toEqual([
      "Starting the investigation.",
      "Found the root cause in delegation-report.ts.",
    ]);
    expect(account.rowCount).toBe(6);
    expect(account.truncated).toBe(false);
    expect(account.toolUsage).toEqual([{ name: "Read", count: 2 }]);
  });

  it("keeps a run with no prose representable", () => {
    const account = accountDelegationTranscript([toolCall("Grep"), toolResult("hit", "Grep")]);
    expect(account.assistantMessages).toEqual([]);
    const rendered = renderDelegationTranscript(account, { agent: "explorer", delegationId: "abcdef123456" });
    expect(rendered).toContain("No assistant prose was recorded");
    expect(rendered).toContain("Grep×1");
  });

  it("bounds the rendered account so a long run cannot flood the context", () => {
    const rows = Array.from({ length: 200 }, (_, index) => assistant(`message ${index} ${"x".repeat(500)}`));
    const rendered = renderDelegationTranscript(accountDelegationTranscript(rows), {
      agent: "fixer",
      delegationId: "0123456789ab",
    });
    expect(rendered.length).toBeLessThanOrEqual(MAX_TRANSCRIPT_READ_CHARS + 80);
    expect(rendered).toContain("Subagent record");
  });

  it("marks truncation when messages are dropped or clipped", () => {
    const rows = Array.from({ length: 60 }, (_, index) => assistant(`message ${index}`));
    const account = accountDelegationTranscript(rows);
    expect(account.truncated).toBe(true);
    expect(renderDelegationTranscript(account, { agent: "explorer", delegationId: "aaaa1111" }))
      .toContain("trimmed to fit the read-back budget");
  });
});

describe("renderDelegationTranscript", () => {
  it("states the recorded status and preserves message order with 1-based labels", () => {
    const account = accountDelegationTranscript([assistant("first"), assistant("second")]);
    const rendered = renderDelegationTranscript(account, {
      agent: "fixer",
      delegationId: "deadbeefcafe",
      status: "failed",
    });
    expect(rendered).toContain("Recorded status: failed");
    expect(rendered).toContain("(deadbeef)");
    expect(rendered.indexOf("[1] first")).toBeLessThan(rendered.indexOf("[2] second"));
  });
});
