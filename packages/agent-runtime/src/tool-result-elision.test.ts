import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  TOOL_RESULT_ELISION_KEEP_RECENT,
  TOOL_RESULT_ELISION_KNOWLEDGE_MAX_CHARS,
  TOOL_RESULT_ELISION_MAX_CHARS,
  TOOL_RESULT_ELISION_PREFIX,
  elideStaleToolResults,
  toolResultElisionEnabled,
} from "./tool-result-elision.js";
import { dedupeToolCallMessages } from "./tool-call-dedupe.js";

function text(value: string) {
  return { type: "text", text: value };
}

function image(value: string) {
  return { type: "image", data: value, mimeType: "image/png" };
}

function assistant(content: unknown[]): AgentMessage {
  return { role: "assistant", content, timestamp: 1 } as unknown as AgentMessage;
}

function toolCall(id: string, name = "Read") {
  return { type: "toolCall", id, name, arguments: { path: "src/a.ts" } };
}

function user(value: string): AgentMessage {
  return { role: "user", content: [text(value)], timestamp: 1 } as unknown as AgentMessage;
}

function toolResult(
  toolCallId: string,
  content: unknown[],
  overrides: Record<string, unknown> = {},
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "Read",
    content,
    isError: false,
    timestamp: 2,
    ...overrides,
  } as unknown as AgentMessage;
}

/** One call/result pair, both sides present, the way a provider needs them. */
function pair(index: number, size = 2000): AgentMessage[] {
  const id = `call_${index}`;
  return [
    assistant([toolCall(id)]),
    toolResult(id, [text(`result ${index} `.repeat(size / 8))]),
  ];
}

/** A conversation of `count` call/result pairs behind one user message. */
function conversation(count: number): AgentMessage[] {
  const messages: AgentMessage[] = [user("read the files")];
  for (let index = 0; index < count; index += 1) messages.push(...pair(index));
  return messages;
}

/**
 * The same conversation, plus one later user message: every pair now belongs
 * to a finished turn, which is where elision is allowed to work.
 */
function completedConversation(count: number): AgentMessage[] {
  return [...conversation(count), user("next")];
}

function resultIndex(messages: AgentMessage[], toolCallId: string): number {
  const index = messages.findIndex(
    (message) =>
      message.role === "toolResult" &&
      (message as { toolCallId?: string }).toolCallId === toolCallId,
  );
  if (index < 0) throw new Error(`no result for ${toolCallId}`);
  return index;
}

/** Replace one result by call id, so a fixture cannot miscount the layout. */
function setResult(
  messages: AgentMessage[],
  toolCallId: string,
  content: unknown[],
  overrides: Record<string, unknown> = {},
): AgentMessage[] {
  messages[resultIndex(messages, toolCallId)] = toolResult(toolCallId, content, overrides);
  return messages;
}

function blockText(message: AgentMessage | undefined): string {
  const content = (
    message as { content?: { type: string; text?: string }[] } | undefined
  )?.content;
  return (content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function resultTexts(messages: AgentMessage[]): string[] {
  return messages
    .filter((message) => message.role === "toolResult")
    .map((message) => blockText(message));
}

function markers(messages: AgentMessage[]): string[] {
  return resultTexts(messages).filter((value) =>
    value.startsWith(TOOL_RESULT_ELISION_PREFIX),
  );
}

function callIds(messages: AgentMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? (message as { content: { type: string; id?: string }[] }).content
          .filter((block) => block.type === "toolCall")
          .map((block) => block.id ?? "")
      : [],
  );
}

function resultIds(messages: AgentMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "toolResult"
      ? [(message as { toolCallId: string }).toolCallId]
      : [],
  );
}

describe("elideStaleToolResults", () => {
  it("leaves a short conversation untouched, by identity", () => {
    const messages = conversation(5);
    expect(elideStaleToolResults(messages)).toBe(messages);
  });

  it("is a no-op when disabled", () => {
    const messages = conversation(20);
    expect(elideStaleToolResults(messages, { enabled: false })).toBe(messages);
  });

  it("replaces only the stale results and keeps the newest window verbatim", () => {
    const messages = completedConversation(20);
    const before = resultTexts(messages);
    const elided = elideStaleToolResults(messages);

    expect(elided).not.toBe(messages);
    const after = resultTexts(elided);
    expect(after).toHaveLength(before.length);
    expect(markers(elided)).toHaveLength(
      before.length - TOOL_RESULT_ELISION_KEEP_RECENT,
    );
    // The newest window is exactly the text it was.
    expect(after.slice(-TOOL_RESULT_ELISION_KEEP_RECENT)).toEqual(
      before.slice(-TOOL_RESULT_ELISION_KEEP_RECENT),
    );
  });

  it("keeps the tool-call/result pairing: ids, roles, order and count unchanged", () => {
    const messages = conversation(12);
    const elided = elideStaleToolResults(messages);

    expect(elided).toHaveLength(messages.length);
    expect(elided.map((message) => message.role)).toEqual(
      messages.map((message) => message.role),
    );
    expect(callIds(elided)).toEqual(callIds(messages));
    expect(resultIds(elided)).toEqual(resultIds(messages));
    // Every call still has its result, in the same order.
    expect(resultIds(elided)).toEqual(callIds(elided));

    // A result still directly follows the assistant message that called it,
    // even though its body changed.
    for (let index = 0; index < elided.length; index += 1) {
      const message = elided[index] as { role: string; toolCallId?: string };
      if (message.role !== "toolResult") continue;
      const previous = elided[index - 1] as { role?: string; content?: unknown[] };
      expect(previous?.role).toBe("assistant");
      const called = (previous.content ?? []).some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: string }).type === "toolCall" &&
          (block as { id?: string }).id === message.toolCallId,
      );
      expect(called).toBe(true);
    }
  });

  it("keeps the fields the provider and the transcript rely on", () => {
    const messages = completedConversation(12);
    const elided = elideStaleToolResults(messages);
    const index = resultIndex(messages, "call_0");
    const original = messages[index] as Record<string, unknown>;
    const replaced = elided[index] as Record<string, unknown>;

    expect(replaced.role).toBe("toolResult");
    expect(replaced.toolCallId).toBe(original.toolCallId);
    expect(replaced.toolName).toBe(original.toolName);
    expect(replaced.timestamp).toBe(original.timestamp);
    expect(replaced.isError).toBe(false);
  });

  it("is idempotent: a second pass changes nothing", () => {
    const once = elideStaleToolResults(completedConversation(12));
    const twice = elideStaleToolResults(once);
    expect(twice).toBe(once);
    expect(resultTexts(twice)).toEqual(resultTexts(once));
  });

  it("does not rewrite a marker that is already there", () => {
    const marker = `${TOOL_RESULT_ELISION_PREFIX} 400 bytes; call Read again if you need it]`;
    const messages = completedConversation(12);
    setResult(messages, "call_0", [text(marker)]);
    const elided = elideStaleToolResults(messages);
    expect(blockText(elided[resultIndex(elided, "call_0")])).toBe(marker);
  });

  it("leaves image and attachment blocks in place", () => {
    const messages = completedConversation(20);
    setResult(messages, "call_0", [text("x".repeat(2000)), image("AAA")]);
    const elided = elideStaleToolResults(messages);
    const content = (
      elided[resultIndex(elided, "call_0")] as {
        content: { type: string; text?: string }[];
      }
    ).content;

    expect(content.map((block) => block.type)).toEqual(["text", "image"]);
    expect(content[0].text).toContain(TOOL_RESULT_ELISION_PREFIX);
    expect(content[1]).toEqual(image("AAA"));
  });

  it("leaves a result that carries only an image untouched", () => {
    const messages = completedConversation(12);
    setResult(messages, "call_0", [image("AAA")]);
    const elided = elideStaleToolResults(messages);
    expect(
      (elided[resultIndex(elided, "call_0")] as { content: unknown[] }).content,
    ).toEqual([image("AAA")]);
  });

  it("never elides an error result", () => {
    const messages = completedConversation(12);
    setResult(messages, "call_0", [text("ENOENT: ".repeat(50))], { isError: true });
    const elided = elideStaleToolResults(messages);
    expect(blockText(elided[resultIndex(elided, "call_0")])).toBe(
      "ENOENT: ".repeat(50),
    );
  });

  it("never grows a result: a short one keeps its text", () => {
    const messages = completedConversation(12);
    setResult(messages, "call_0", [text("ok")]);
    const elided = elideStaleToolResults(messages);
    expect(blockText(elided[resultIndex(elided, "call_0")])).toBe("ok");
  });

  it("names the tool, the byte count and a head, within the cap", () => {
    // Long enough that the marker is the shorter of the two.
    const source = `${"export function a() {\n  return 1;\n}\n".repeat(80)}`;
    const messages = completedConversation(20);
    setResult(messages, "call_0", [text(source)]);
    const marker = blockText(
      elideStaleToolResults(messages)[resultIndex(messages, "call_0")],
    );

    expect(marker).toContain(`${Buffer.byteLength(source, "utf8")} bytes`);
    // The id, not a preview: it is the only handle the reader resolves.
    expect(marker).toContain('ReadToolResult callId "call_0"');
    expect(marker.length).toBeLessThanOrEqual(
      TOOL_RESULT_ELISION_KNOWLEDGE_MAX_CHARS,
    );
    // A knowledge result keeps more than its first line, so the model rarely
    // needs to re-read to recover what it already studied.
    expect(marker).toContain("head:");
    expect(marker.split("\n").length).toBeGreaterThan(2);
    expect(marker.endsWith("]")).toBe(true);
  });

  it("names the call id in the marker, because that is the only way back", () => {
    const messages = completedConversation(20);
    setResult(messages, "call_0", [text("x".repeat(2000))]);
    const marker = blockText(
      elideStaleToolResults(messages)[resultIndex(messages, "call_0")],
    );
    expect(marker).toContain(TOOL_RESULT_ELISION_PREFIX);
    expect(marker).toContain('ReadToolResult callId "call_0"');
    expect(marker).not.toContain("again if you need it");
  });

  it("shortens the preview rather than exceed the cap, and keeps the sentence", () => {
    // Bash output is re-runnable, so it gets the short first-line marker; the
    // knowledge tools keep a multi-line head instead.
    const messages = completedConversation(20);
    const index = resultIndex(messages, "call_0");
    setResult(messages, "call_0", [text(`${"a".repeat(2000)}\nsecond line`)], {
      toolName: "Bash",
    });
    // No id: this test is about the preview path, where the first line is all a
    // model gets to decide with. The index is captured first, because every
    // lookup from here on is by the id this removes.
    (messages[index] as { toolCallId?: string }).toolCallId = undefined;
    const marker = blockText(elideStaleToolResults(messages)[index]);
    expect(marker.length).toBeLessThanOrEqual(TOOL_RESULT_ELISION_MAX_CHARS);
    expect(marker).toContain("bytes");
    expect(marker).toContain("call Bash again if you need it]");
    expect(marker).toContain("…");
  });

  it("honours a caller-supplied window", () => {
    const messages = completedConversation(12);
    const elided = elideStaleToolResults(messages, { keepRecent: 10, minMessages: 4 });
    expect(markers(elided)).toHaveLength(2);
  });

  it("keeps user text and every assistant message byte-identical", () => {
    const messages = completedConversation(12);
    const elided = elideStaleToolResults(messages);
    expect(elided[0]).toBe(messages[0]);
    for (let index = 1; index < messages.length; index += 1) {
      if (messages[index].role !== "assistant") continue;
      expect(elided[index]).toBe(messages[index]);
    }
  });

  it("treats the call id as opaque and never rewrites it", () => {
    const messages = completedConversation(12);
    setResult(messages, "call_0", [text("y".repeat(400))]);
    (messages[resultIndex(messages, "call_0")] as { toolCallId: string }).toolCallId =
      "weird id /+=";
    const elided = elideStaleToolResults(messages);
    expect(
      (elided[resultIndex(elided, "weird id /+=")] as { toolCallId: string }).toolCallId,
    ).toBe("weird id /+=");
  });

  it("does not mutate its input", () => {
    const messages = completedConversation(12);
    const snapshot = JSON.stringify(messages);
    elideStaleToolResults(messages);
    expect(JSON.stringify(messages)).toBe(snapshot);
  });

  it("leaves a conversation with no tool results alone", () => {
    const messages: AgentMessage[] = [user("hi")];
    for (let index = 0; index < 20; index += 1) {
      messages.push(assistant([{ type: "text", text: `line ${index}` }]));
    }
    expect(elideStaleToolResults(messages)).toBe(messages);
  });

  it("leaves a long single-turn run alone: the live turn keeps every result", () => {
    const messages = conversation(20);
    expect(elideStaleToolResults(messages)).toBe(messages);
  });

  it("elides the earlier turns of the same run, not the live one", () => {
    const messages = conversation(20);
    // A second user message closes the 20-pair turn; only then can a result go.
    const elided = elideStaleToolResults([...messages, user("next")]);
    expect(markers(elided)).toHaveLength(20 - TOOL_RESULT_ELISION_KEEP_RECENT);
    expect(elided.filter((message) => message.role === "toolResult")).toHaveLength(20);
  });

  it("treats a view with no user message as one live turn", () => {
    // A delegate or a replay can start at an assistant message; nothing in it
    // has been handed back to the user, so nothing is stale.
    const messages = conversation(20).slice(1);
    expect(elideStaleToolResults(messages)).toBe(messages);
  });

  it("keeps the pairing through the request path's composition with dedupe", () => {
    // What `runtime.ts convertToLlm` actually does: dedupe the wire ids, then
    // elide. Dedupe can renumber ids; elision must not disturb that result.
    const messages = completedConversation(20);
    const deduped = dedupeToolCallMessages(messages);
    const elided = elideStaleToolResults(deduped.messages);

    expect(resultIds(elided)).toEqual(callIds(elided));
    expect(resultIds(elided)).toEqual(resultIds(deduped.messages));
    expect(elided).toHaveLength(deduped.messages.length);
    expect(markers(elided)).toHaveLength(20 - TOOL_RESULT_ELISION_KEEP_RECENT);
  });
});

describe("elision wiring", () => {
  // Both the session run and a delegated `Task` child build their own
  // `convertToLlm`. A child that forgets the call silently stops saving tokens,
  // which no behavioural test of this module would catch, so the two call sites
  // are pinned here rather than left to convention.
  it("wires both wire views: the session runtime and a delegate", async () => {
    const { readFile } = await import("node:fs/promises");
    const { fileURLToPath } = await import("node:url");
    const here = fileURLToPath(new URL(".", import.meta.url));
    for (const file of ["runtime.ts", "subagent.ts"]) {
      const source = await readFile(`${here}${file}`, "utf8");
      expect(source).toContain("elideStaleToolResults(");
      expect(source).toContain("toolResultElisionEnabled()");
    }
  });
});

describe("toolResultElisionEnabled", () => {
  it("is on by default", () => {
    expect(toolResultElisionEnabled({})).toBe(true);
  });

  it("is off only for the documented value of the new name", () => {
    expect(toolResultElisionEnabled({ PI_DESKTOP_TOOL_RESULT_ELISION: "0" })).toBe(false);
    expect(toolResultElisionEnabled({ PI_DESKTOP_TOOL_RESULT_ELISION: "1" })).toBe(true);
    expect(toolResultElisionEnabled({ PI_DESKTOP_TOOL_RESULT_ELISION: "" })).toBe(true);
  });

  it("keeps reading the old NUBO_TOOL_RESULT_ELISION name", () => {
    expect(toolResultElisionEnabled({ NUBO_TOOL_RESULT_ELISION: "0" })).toBe(false);
    expect(toolResultElisionEnabled({ NUBO_TOOL_RESULT_ELISION: "1" })).toBe(true);
  });

  it("prefers the new name when both are set", () => {
    expect(
      toolResultElisionEnabled({
        PI_DESKTOP_TOOL_RESULT_ELISION: "0",
        NUBO_TOOL_RESULT_ELISION: "1",
      }),
    ).toBe(false);
    expect(
      toolResultElisionEnabled({
        PI_DESKTOP_TOOL_RESULT_ELISION: "1",
        NUBO_TOOL_RESULT_ELISION: "0",
      }),
    ).toBe(true);
  });
});
