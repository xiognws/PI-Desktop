import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  TOOL_RESULT_BOUNDING_HEAD_CHARS,
  TOOL_RESULT_BOUNDING_MAX_MARKER_CHARS,
  TOOL_RESULT_BOUNDING_PREFIX,
  TOOL_RESULT_BOUNDING_REPEAT_RUN,
  TOOL_RESULT_BOUNDING_TAIL_CHARS,
  boundLargeToolResults,
  toolResultBoundingEnabled,
} from "./tool-result-bounding.js";
import {
  TOOL_RESULT_ELISION_MIN_MESSAGES,
  TOOL_RESULT_ELISION_PREFIX,
  TOOL_RESULT_ELISION_KEEP_RECENT,
  elideStaleToolResults,
} from "./tool-result-elision.js";

function text(value: string) {
  return { type: "text", text: value };
}

function image(value: string) {
  return { type: "image", data: value, mimeType: "image/png" };
}

function assistant(content: unknown[]): AgentMessage {
  return { role: "assistant", content, timestamp: 1 } as unknown as AgentMessage;
}

function toolCall(id: string, name = "Bash") {
  return { type: "toolCall", id, name, arguments: { command: "pnpm build" } };
}

function user(value: string): AgentMessage {
  return { role: "user", content: [text(value)], timestamp: 1 } as unknown as AgentMessage;
}

function toolResult(
  toolCallId: string | undefined,
  content: unknown[],
  overrides: Record<string, unknown> = {},
): AgentMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "Bash",
    content,
    isError: false,
    timestamp: 2,
    ...overrides,
  } as unknown as AgentMessage;
}

/** A call and its result, both present, the way a provider needs them. */
function pair(id: string, content: unknown[], overrides: Record<string, unknown> = {}): AgentMessage[] {
  return [assistant([toolCall(id)]), toolResult(id, content, overrides)];
}

function messages(...ids: string[]): AgentMessage[] {
  const out: AgentMessage[] = [user("run the build")];
  for (const id of ids) out.push(...pair(id, [text("ok")]));
  return out;
}

function blockText(message: AgentMessage | undefined): string {
  const content = (message as { content?: { type: string; text?: string }[] } | undefined)?.content;
  return (content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function resultIndex(list: AgentMessage[], toolCallId: string): number {
  const index = list.findIndex(
    (message) =>
      message.role === "toolResult" &&
      (message as { toolCallId?: string }).toolCallId === toolCallId,
  );
  if (index < 0) throw new Error(`no result for ${toolCallId}`);
  return index;
}

/** `lines` numbered lines, each `width` characters, joined by newlines. */
function numberedLines(lines: number, width = 40): string {
  return Array.from({ length: lines }, (_, index) => {
    const label = `line ${String(index).padStart(5, "0")} `;
    return label + "x".repeat(Math.max(0, width - label.length));
  }).join("\n");
}

describe("boundLargeToolResults", () => {
  it("leaves a result smaller than the cap untouched, by identity", () => {
    const input = messages("call_0");
    input.push(...pair("call_big", [text(numberedLines(100))]));
    expect(boundLargeToolResults(input)).toBe(input);
  });

  it("leaves everything untouched when disabled", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))]);
    expect(boundLargeToolResults(input, { enabled: false })).toBe(input);
  });

  it("keeps the head and the tail of an oversized result", () => {
    const body = numberedLines(2_000);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);

    expect(bounded).not.toBe(body);
    expect(bounded.length).toBeLessThan(body.length);
    expect(bounded).toContain("line 00000");
    expect(bounded).toContain("line 01999");
    // The middle is what goes: the boundary lines are the evidence.
    expect(bounded).not.toContain("line 00999");
    expect(bounded.trimStart().startsWith("line 00000")).toBe(true);
    expect(bounded.trimEnd().endsWith("x")).toBe(true);
  });

  it("names the call id and the offset the rest is read at", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);
    const marker = bounded.split("\n").find((line) => line.startsWith(TOOL_RESULT_BOUNDING_PREFIX));

    expect(marker).toBeDefined();
    expect(marker).toContain('callId "call_big"');
    expect(marker).toContain("ReadToolResult");
    expect(marker).toMatch(/nextOffset \d+/);
    expect(marker?.length).toBeLessThanOrEqual(TOOL_RESULT_BOUNDING_MAX_MARKER_CHARS);
  });

  it("reports the offset the tail actually starts at", () => {
    const body = numberedLines(2_000);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);
    const marker = bounded
      .split("\n")
      .find((line) => line.startsWith(TOOL_RESULT_BOUNDING_PREFIX)) ?? "";
    const offset = Number(/nextOffset (\d+)/.exec(marker)?.[1]);
    const tailStart = bounded.slice(bounded.indexOf(marker) + marker.length);
    const firstTailLine = tailStart.split("\n").find((line) => line.trim() !== "");

    // The page boundary must land on the same line the tail shows, or the
    // model reads a line twice.
    expect(firstTailLine).toBeDefined();
    expect(body.startsWith(firstTailLine ?? "", offset)).toBe(true);
  });

  it("never bounds a result without a call id", () => {
    const body = numberedLines(2_000);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult(undefined, [text(body)]);

    expect(boundLargeToolResults(input)).toBe(input);
  });

  it("never bounds an error result", () => {
    const body = numberedLines(2_000);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)], {
      isError: true,
    });

    expect(boundLargeToolResults(input)).toBe(input);
  });

  it("is idempotent", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))]);

    const once = boundLargeToolResults(input);
    expect(boundLargeToolResults(once)).toBe(once);
  });

  it("keeps an image block beside the bounded text", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [
      text(numberedLines(2_000)),
      image("abc"),
    ]);

    const bounded = boundLargeToolResults(input)[resultIndex(input, "call_big")];
    const content = (bounded as { content: { type: string }[] }).content;

    expect(content.filter((block) => block.type === "text")).toHaveLength(1);
    expect(content.filter((block) => block.type === "image")).toHaveLength(1);
    expect(content[content.length - 1].type).toBe("image");
  });

  it("keeps a call paired with its result", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))], {
      details: { exitCode: 0 },
    });

    const bounded = boundLargeToolResults(input)[resultIndex(input, "call_big")];

    expect((bounded as { toolCallId: string }).toolCallId).toBe("call_big");
    expect((bounded as { details: unknown }).details).toEqual({ exitCode: 0 });
  });

  it("collapses long runs of identical lines in the tail", () => {
    const body = numberedLines(700) + "\n" + "progress: waiting\n".repeat(400) + "done";
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);

    expect(bounded).toContain(`[repeated ${400} times]`);
    expect(bounded.trimEnd().endsWith("done")).toBe(true);
  });

  it("strips terminal escapes and carriage returns from the tail", () => {
    const body =
      numberedLines(700) +
      "\n" +
      "\u001b[32mPASS\u001b[0m\r\u001b[2Kexported 42 tests";
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);

    // eslint-disable-next-line no-control-regex
    expect(bounded).not.toMatch(/\u001b\[/);
    expect(bounded).toContain("exported 42 tests");
  });

  it("gives up when the marker would cost as much as the text", () => {
    const input = messages("call_0", "call_big");
    // Six lines of 500 characters each: any line boundary the cuts snap to
    // leaves a head and a tail that already overlap, so nothing is saved.
    const body = Array.from({ length: 8 }, () => "y".repeat(500)).join("\n");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = boundLargeToolResults(input, {
      headChars: 2_000,
      tailChars: 2_000,
      minChars: 3_000,
      maxChars: 3_050,
    });

    expect(bounded).toBe(input);
  });

  it("bounds a result that is over the cap but under one page", () => {
    const body = numberedLines(80);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = boundLargeToolResults(input, {
      maxChars: 2_500,
      headChars: 1_000,
      tailChars: 1_000,
      minChars: 500,
    });

    expect(blockText(bounded[resultIndex(input, "call_big")])).toContain(
      TOOL_RESULT_BOUNDING_PREFIX,
    );
  });

  it("does not touch a result elision already replaced", () => {
    const elided = `${TOOL_RESULT_ELISION_PREFIX} Bash, 180k characters; the full output is stored — read it with ReadToolResult callId "call_big"]`;
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(elided)]);

    expect(boundLargeToolResults(input)).toBe(input);
  });

  it("leaves the head and tail boundaries on line edges", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);
    const head = bounded.slice(0, bounded.indexOf(TOOL_RESULT_BOUNDING_PREFIX));

    expect(head.endsWith("\n")).toBe(true);
    expect(head.length).toBeLessThanOrEqual(TOOL_RESULT_BOUNDING_HEAD_CHARS);
    expect(head.length).toBeGreaterThan(TOOL_RESULT_BOUNDING_HEAD_CHARS / 2);
  });

  it("keeps roughly the configured tail", () => {
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(numberedLines(2_000))]);

    const bounded = blockText(boundLargeToolResults(input)[resultIndex(input, "call_big")]);
    const markerEnd = bounded.indexOf("]\n", bounded.indexOf(TOOL_RESULT_BOUNDING_PREFIX)) + 2;
    const tail = bounded.slice(markerEnd);

    expect(tail.length).toBeLessThanOrEqual(TOOL_RESULT_BOUNDING_TAIL_CHARS);
    expect(tail.length).toBeGreaterThan(TOOL_RESULT_BOUNDING_TAIL_CHARS / 2);
  });
});

describe("elision and bounding together", () => {
  /** A long conversation whose last result is oversized. */
  function longConversation(): AgentMessage[] {
    const out: AgentMessage[] = [user("build it")];
    for (let index = 0; index < TOOL_RESULT_ELISION_MIN_MESSAGES + TOOL_RESULT_ELISION_KEEP_RECENT; index += 1) {
      out.push(...pair(`call_${index}`, [text(`result ${index} `.repeat(50))]));
    }
    out.push(...pair("call_big", [text(numberedLines(2_000))]));
    // One later user message closes the turn: an open turn keeps every result.
    out.push(user("next"));
    return out;
  }

  it("bounds the newest result and elides the old ones", () => {
    const view = boundLargeToolResults(elideStaleToolResults(longConversation()));
    const resultTexts = view
      .filter((message) => message.role === "toolResult")
      .map((message) => blockText(message));

    expect(resultTexts[0].startsWith(TOOL_RESULT_ELISION_PREFIX)).toBe(true);
    expect(resultTexts[resultTexts.length - 1]).toContain(TOOL_RESULT_BOUNDING_PREFIX);
  });

  it("is order independent for a result neither pass would take", () => {
    const input = messages("call_0");
    expect(boundLargeToolResults(elideStaleToolResults(input))).toBe(
      elideStaleToolResults(boundLargeToolResults(input)),
    );
  });
});

describe("toolResultBoundingEnabled", () => {
  it("is on by default", () => {
    expect(toolResultBoundingEnabled({})).toBe(true);
  });

  it("is off only for the documented value of the new name", () => {
    expect(toolResultBoundingEnabled({ PI_DESKTOP_TOOL_RESULT_BOUNDING: "0" })).toBe(false);
    expect(toolResultBoundingEnabled({ PI_DESKTOP_TOOL_RESULT_BOUNDING: "1" })).toBe(true);
    expect(toolResultBoundingEnabled({ PI_DESKTOP_TOOL_RESULT_BOUNDING: "" })).toBe(true);
  });

  it("keeps reading the old NUBO_TOOL_RESULT_BOUNDING name", () => {
    expect(toolResultBoundingEnabled({ NUBO_TOOL_RESULT_BOUNDING: "0" })).toBe(false);
    expect(toolResultBoundingEnabled({ NUBO_TOOL_RESULT_BOUNDING: "1" })).toBe(true);
  });

  it("prefers the new name when both are set", () => {
    expect(
      toolResultBoundingEnabled({
        PI_DESKTOP_TOOL_RESULT_BOUNDING: "0",
        NUBO_TOOL_RESULT_BOUNDING: "1",
      }),
    ).toBe(false);
    expect(
      toolResultBoundingEnabled({
        PI_DESKTOP_TOOL_RESULT_BOUNDING: "1",
        NUBO_TOOL_RESULT_BOUNDING: "0",
      }),
    ).toBe(true);
  });
});

describe("bounding wiring", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));

  it("bounds the wire view in the session runtime and in a delegate", async () => {
    for (const file of ["runtime.ts", "subagent.ts"]) {
      const source = await readFile(path.join(here, file), "utf8");
      expect(source).toContain("boundLargeToolResults(");
      expect(source).toContain("toolResultBoundingEnabled()");
    }
  });

  it("bounds after elision, never before it", async () => {
    for (const file of ["runtime.ts", "subagent.ts"]) {
      const source = await readFile(path.join(here, file), "utf8");
      // The call site, not the import: the import line has no arguments at all.
      const bounded = source.indexOf("boundLargeToolResults(\r\n");
      const boundedLf = source.indexOf("boundLargeToolResults(\n");
      const elided = source.indexOf("elideStaleToolResults(this.");
      expect(elided).toBeGreaterThan(-1);
      expect(Math.max(bounded, boundedLf)).toBeGreaterThan(-1);
      // Bounding wraps elision: its call opens before the elision call does.
      expect(Math.max(bounded, boundedLf)).toBeLessThan(elided);
    }
  });
});

describe("repeat run threshold", () => {
  it("leaves a run just under the threshold alone", () => {
    const body = numberedLines(700) + "\n" + "same line\n".repeat(TOOL_RESULT_BOUNDING_REPEAT_RUN - 1);
    const input = messages("call_0", "call_big");
    input[resultIndex(input, "call_big")] = toolResult("call_big", [text(body)]);

    const bounded = blockText(boundLargeToolResults(input, {
      maxChars: 1_000,
      headChars: 400,
      tailChars: 400,
      minChars: 200,
    })[resultIndex(input, "call_big")]);

    expect(bounded).not.toContain("[repeated");
  });
});
