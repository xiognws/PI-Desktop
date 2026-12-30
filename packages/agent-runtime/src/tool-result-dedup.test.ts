/**
 * Repeated tool results collapse to a re-run marker; everything that merely
 * looks like a repeat stays.
 *
 * The safety half of this file matters as much as the collapsing half: folding
 * output that differs in a way the model needed is a correctness bug, and the
 * whole design rests on only folding calls that asked the same question.
 */

import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

import {
  TOOL_RESULT_DEDUPE_MIN_CHARS,
  TOOL_RESULT_DEDUPE_PREFIX,
  dedupeRepeatedToolResults,
} from "./tool-result-dedup";

const LINE = "const value = computeSomething(index); // a fairly long line";

function textOf(messages: AgentMessage[]): string[] {
  return messages
    .filter((message) => message.role === "toolResult")
    .map((message) =>
      (message as unknown as { content: { text: string }[] }).content
        .map((block) => block.text)
        .join(""),
    );
}

/** A retry of one command: the same call answered twice. */
function retryPair(): AgentMessage[] {
  const body = `${LINE}\n`.repeat(12);
  return [
    { role: "user", content: "run it" },
    assistantCall("c1", "Bash", { command: "npm test" }),
    result("c1", "Bash", body),
    { role: "assistant", content: [{ type: "text", text: "working" }] },
    assistantCall("c2", "Bash", { command: "npm test" }),
    result("c2", "Bash", body),
  ] as AgentMessage[];
}

function assistantCall(id: string, name: string, args: unknown): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args }],
  } as AgentMessage;
}

function result(callId: string, toolName: string, text: string, isError = false): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    isError,
  } as unknown as AgentMessage;
}

describe("dedupeRepeatedToolResults", () => {
  it("collapses a retry into a shorter re-run marker", () => {
    const out = textOf(dedupeRepeatedToolResults(retryPair()));

    expect(out).toHaveLength(2);
    expect(out[1]).toContain(TOOL_RESULT_DEDUPE_PREFIX);
    expect(out[1].length).toBeLessThan(`${LINE}\n`.repeat(12).length);
  });

  it("keeps the first occurrence in full", () => {
    const out = textOf(dedupeRepeatedToolResults(retryPair()));

    expect(out[0]).not.toContain(TOOL_RESULT_DEDUPE_PREFIX);
    expect(out[0]).toContain("computeSomething");
  });

  it("states the earlier copy is still current rather than inviting a re-run", () => {
    const out = textOf(dedupeRepeatedToolResults(retryPair()));

    expect(out[1]).toContain("do not repeat it unless the arguments changed");
    // This module keeps no store of full text, so a pointer at another result
    // could name one that elision already cleared.
    expect(out[1]).not.toContain("c1");
  });

  it("does not collapse equal output from different arguments", () => {
    const body = `${LINE}\n`.repeat(12);
    const messages = [
      { role: "user", content: "read both" },
      assistantCall("c1", "Bash", { command: "cat a.txt" }),
      result("c1", "Bash", body),
      { role: "assistant", content: [{ type: "text", text: "next" }] },
      assistantCall("c2", "Bash", { command: "cat b.txt" }),
      result("c2", "Bash", body),
    ] as AgentMessage[];

    const out = textOf(dedupeRepeatedToolResults(messages));

    // Different commands that happened to produce the same text: the repetition
    // is the information, so both stay.
    expect(out.every((line) => !line.startsWith(TOOL_RESULT_DEDUPE_PREFIX))).toBe(true);
  });

  it("never collapses an error result", () => {
    const body = `${LINE}\n`.repeat(12);
    const messages = [
      { role: "user", content: "run it" },
      assistantCall("c1", "Bash", { command: "npm test" }),
      result("c1", "Bash", body, true),
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      assistantCall("c2", "Bash", { command: "npm test" }),
      result("c2", "Bash", body, true),
    ] as AgentMessage[];

    const out = textOf(dedupeRepeatedToolResults(messages));

    expect(out.every((line) => !line.startsWith(TOOL_RESULT_DEDUPE_PREFIX))).toBe(true);
  });

  it("leaves a result whose call cannot be found untouched", () => {
    const body = `${LINE}\n`.repeat(12);
    // No assistant toolCall carries c1, so there are no arguments to compare.
    const messages = [
      { role: "user", content: "run it" },
      result("c1", "Bash", body),
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      result("c1", "Bash", body),
    ] as unknown as AgentMessage[];

    const out = textOf(dedupeRepeatedToolResults(messages));

    expect(out.every((line) => !line.startsWith(TOOL_RESULT_DEDUPE_PREFIX))).toBe(true);
  });

  it("skips text below the minimum, where the marker would cost more", () => {
    const short = "ok";
    const messages = [
      { role: "user", content: "run it" },
      assistantCall("c1", "Bash", { command: "npm test" }),
      result("c1", "Bash", short),
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      assistantCall("c2", "Bash", { command: "npm test" }),
      result("c2", "Bash", short),
    ] as AgentMessage[];

    expect(short.length).toBeLessThan(TOOL_RESULT_DEDUPE_MIN_CHARS);
    expect(textOf(dedupeRepeatedToolResults(messages))).toEqual([short, short]);
  });

  it("returns the same array when nothing collapsed", () => {
    // A single result cannot repeat, so the view is handed back untouched.
    const body = `${LINE}
`.repeat(12);
    const messages = [
      { role: "user", content: "run it" },
      assistantCall("c1", "Bash", { command: "npm test" }),
      result("c1", "Bash", body),
    ] as AgentMessage[];

    // Callers compare identity to tell "the request changed" from "it did not".
    expect(dedupeRepeatedToolResults(messages)).toBe(messages);
  });

  it("keeps the copy when the marker would be longer than it", () => {
    // A result just above the minimum can produce a marker as long as itself,
    // and trading one for the other buys nothing. The marker is only worth
    // making when it is shorter, so this one stays whole.
    const body = "x".repeat(TOOL_RESULT_DEDUPE_MIN_CHARS);
    const messages = [
      { role: "user", content: "run it" },
      assistantCall("c1", "SomeVerilyLongToolName", { command: "a" }),
      result("c1", "SomeVerilyLongToolName", body),
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      assistantCall("c2", "SomeVerilyLongToolName", { command: "a" }),
      result("c2", "SomeVerilyLongToolName", body),
    ] as AgentMessage[];

    const out = textOf(dedupeRepeatedToolResults(messages));

    expect(out[1]).toBe(body);
  });

  it("leaves a repeat whose text sits below the minimum alone", () => {
    // The minimum exists so the module never spends a marker on text too small
    // to be worth replacing; a repeat of such text is not a candidate at all.
    const tiny = "same short answer";
    const messages = [
      { role: "user", content: "run it" },
      assistantCall("c1", "Bash", { command: "npm test" }),
      result("c1", "Bash", tiny),
      { role: "assistant", content: [{ type: "text", text: "again" }] },
      assistantCall("c2", "Bash", { command: "npm test" }),
      result("c2", "Bash", tiny),
    ] as AgentMessage[];

    const out = textOf(dedupeRepeatedToolResults(messages));

    expect(out).toEqual([tiny, tiny]);
  });

  it("is a no-op when disabled", () => {
    const messages = retryPair();

    expect(dedupeRepeatedToolResults(messages, { enabled: false })).toBe(messages);
  });
});
