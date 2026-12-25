/**
 * Bounds a *fresh* tool result on the view that goes to the provider.
 *
 * A long session is dominated by tool output, and the model needs the newest
 * result in full to take its next step. A build log of 180k characters is not
 * needed in full, though: the head says what ran and the tail says whether it
 * worked. {@link elideStaleToolResults} handles the other half of the problem —
 * results old enough that re-running the tool is cheaper than carrying them.
 * This module handles the result that just arrived and is too large to carry.
 *
 * Bounding is only acceptable because the full text is still reachable. Every
 * replacement names the `callId` the host resolves back to the stored body
 * (crates/host-core/src/tool_result_readback.rs, tool `ReadToolResult`), and the
 * offset of the next page. A result with no `callId` therefore cannot be
 * bounded: nothing could hand it back, and a cut without a way back is a silent
 * loss of information rather than a deferred read.
 *
 * Pure: no I/O, no runtime state, no mutation. Returns the input array itself
 * when nothing was bounded, so a caller can tell "unchanged" by identity.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { isRecord } from "./agent-messages.js";
import {
  TOOL_RESULT_ELISION_PREFIX,
  elideStaleToolResults,
} from "./tool-result-elision.js";

/** Opens every replacement; recognises one this module already made. */
export const TOOL_RESULT_BOUNDING_PREFIX = "[bounded tool output:";

/**
 * Size above which a fresh result is bounded.
 *
 * Head and tail together keep 12 000 characters, which is more than one page of
 * `ReadToolResult` (DEFAULT_PAGE_CHARS = 8 000 in tool_result_readback.rs), so
 * the common case never needs the model to fetch anything back.
 */
export const TOOL_RESULT_BOUNDING_MAX_CHARS = 20_000;

/** Characters kept from the head. The head says what produced the output. */
export const TOOL_RESULT_BOUNDING_HEAD_CHARS = 6_000;

/**
 * Characters kept from the tail. The tail is where the answer to "did it work?"
 * lives: an exit summary, a failing assertion, a test count.
 */
export const TOOL_RESULT_BOUNDING_TAIL_CHARS = 6_000;

/**
 * Results shorter than this are left alone. Below it the saved bytes are small
 * enough that the marker's own size would eat most of the win, and the model
 * would pay a round trip for nothing.
 */
export const TOOL_RESULT_BOUNDING_MIN_CHARS = 3_000;

/** Upper bound on one replacement, call id and offset included. */
export const TOOL_RESULT_BOUNDING_MAX_MARKER_CHARS = 200;

/**
 * Consecutive identical lines collapsed by the tail pass. Below three the
 * repetition is usually real output (a table, a listing) rather than noise.
 */
export const TOOL_RESULT_BOUNDING_REPEAT_RUN = 3;

/**
 * Rollback switch for the shipped build: `PI_DESKTOP_TOOL_RESULT_BOUNDING=0`
 * turns bounding off for the session and subagent runtimes alike. The older
 * `NUBO_TOOL_RESULT_BOUNDING` name is still accepted as a fallback when the
 * new name is unset. Read per request, so a test can flip it without
 * rebuilding the runtime.
 */
export function toolResultBoundingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_DESKTOP_TOOL_RESULT_BOUNDING ?? env.NUBO_TOOL_RESULT_BOUNDING) !== "0";
}

export interface ToolResultBoundingOptions {
  /** Rollback switch. Defaults to enabled. */
  enabled?: boolean;
  /** Defaults to {@link TOOL_RESULT_BOUNDING_MAX_CHARS}. */
  maxChars?: number;
  /** Defaults to {@link TOOL_RESULT_BOUNDING_HEAD_CHARS}. */
  headChars?: number;
  /** Defaults to {@link TOOL_RESULT_BOUNDING_TAIL_CHARS}. */
  tailChars?: number;
  /** Defaults to {@link TOOL_RESULT_BOUNDING_MIN_CHARS}. */
  minChars?: number;
}

/**
 * A request view with oversized fresh results bounded to a head and a tail.
 *
 * Results that already carry the elision marker are left exactly as they are:
 * elision and bounding are two passes over the same view, and a result must
 * never be rewritten twice.
 */
export function boundLargeToolResults(
  messages: AgentMessage[],
  options: ToolResultBoundingOptions = {},
): AgentMessage[] {
  if (options.enabled === false) return messages;
  const maxChars = options.maxChars ?? TOOL_RESULT_BOUNDING_MAX_CHARS;
  const headChars = options.headChars ?? TOOL_RESULT_BOUNDING_HEAD_CHARS;
  const tailChars = options.tailChars ?? TOOL_RESULT_BOUNDING_TAIL_CHARS;
  const minChars = options.minChars ?? TOOL_RESULT_BOUNDING_MIN_CHARS;
  if (maxChars <= headChars + tailChars) return messages;

  let next: AgentMessage[] | undefined;
  for (let index = 0; index < messages.length; index += 1) {
    const bounded = boundedToolResult(messages[index], { maxChars, headChars, tailChars, minChars });
    if (!bounded) continue;
    next ??= [...messages];
    next[index] = bounded;
  }
  return next ?? messages;
}

function boundedToolResult(
  message: AgentMessage,
  limits: { maxChars: number; headChars: number; tailChars: number; minChars: number },
): AgentMessage | undefined {
  const result = message as {
    toolName?: unknown;
    isError?: unknown;
    toolCallId?: unknown;
    content?: unknown;
  };
  // An error is the one result whose text is worth its bytes: it is short, and
  // it is the only record of why the step failed. Same rule as elision.
  if (result.isError === true) return undefined;
  if (!Array.isArray(result.content)) return undefined;
  const callId = typeof result.toolCallId === "string" && result.toolCallId !== ""
    ? result.toolCallId
    : undefined;
  // No id, no way back: a cut here would be an unrecoverable loss, so the whole
  // result stays. This is the rule that makes the rest of the module safe.
  if (!callId) return undefined;

  const blocks = result.content as unknown[];
  const textBlocks = blocks.filter(isTextBlock);
  if (textBlocks.length === 0) return undefined;

  const text = textBlocks.map((block) => block.text).join("\n");
  if (text.length < limits.minChars) return undefined;
  if (text.length <= limits.maxChars) return undefined;
  // Already replaced by either pass: never rewrite over a marker.
  if (text.startsWith(TOOL_RESULT_BOUNDING_PREFIX)) return undefined;
  if (text.startsWith(TOOL_RESULT_ELISION_PREFIX)) return undefined;

  const toolName = typeof result.toolName === "string" ? result.toolName : "";
  const bounded = boundedText(text, toolName, callId, limits);
  // Never trade a result for a marker that costs as much as the text saved.
  if (bounded.length >= text.length) return undefined;

  // One text block at the position of the first one; images and any other
  // attachment stay exactly where they were.
  const content: unknown[] = [];
  let placed = false;
  for (const block of blocks) {
    if (isTextBlock(block)) {
      if (!placed) {
        content.push({ type: "text", text: bounded });
        placed = true;
      }
      continue;
    }
    content.push(block);
  }
  return { ...(message as object), content } as AgentMessage;
}

function isTextBlock(block: unknown): block is { type: "text"; text: string } {
  return isRecord(block) && block.type === "text" && typeof block.text === "string";
}

/**
 * The bounded text: head, marker, tail. Both ends are cut on line boundaries so
 * a retained piece is never half a line, and the tail is condensed first (ANSI
 * escapes stripped, repeated runs collapsed) so a log that ends in a progress
 * spinner still contributes its real ending.
 */
function boundedText(
  text: string,
  toolName: string,
  callId: string,
  limits: { headChars: number; tailChars: number },
): string {
  const head = cutAtLineEnd(text, limits.headChars);
  const tail = cutAtLineStart(condenseTail(text), limits.tailChars);
  // Overlap means head and tail already cover the text: nothing was saved.
  if (tail.offset <= head.length) return text;
  const marker = boundingMarker(toolName, head.length, text.length, callId, tail.offset);
  return `${head}${marker}${tail.text}`;
}

/**
 * The head, cut back to the last newline at or before `limit`. A single line
 * longer than the limit is returned whole — cutting inside a line would drop
 * the one thing that line says.
 */
function cutAtLineEnd(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const newline = text.lastIndexOf("\n", limit);
  if (newline < 0) return text.slice(0, limit);
  return text.slice(0, newline + 1);
}

/**
 * The tail, cut forward to the first newline so the piece starts at the
 * beginning of a line. `condensed.offset` is where the condensed text starts
 * inside the original result.
 */
function cutAtLineStart(
  condensed: { text: string; offset: number },
  limit: number,
): { text: string; offset: number } {
  const { text, offset } = condensed;
  const start = Math.max(0, text.length - limit);
  if (start === 0) return { text, offset };
  const newline = text.indexOf("\n", start);
  if (newline < 0) return { text: text.slice(start), offset: offset + start };
  return { text: text.slice(newline + 1), offset: offset + newline + 1 };
}

/** ANSI CSI/OSC sequences, which carry no meaning once the final frame matters. */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * The tail of a result with the noise removed, plus the offset at which the
 * cleaned text starts inside the original result.
 *
 * Two kinds of noise dominate a command log: terminal escapes, and a progress
 * bar that redraws one line with carriage returns. Neither carries information
 * once the last frame is what matters, and a tail taken over them is a tail of
 * nothing.
 */
function condenseTail(text: string): { text: string; offset: number } {
  const start = Math.max(0, text.length - TAIL_SOURCE_CHARS);
  const source = text.slice(start);
  const cleaned = source.replace(ANSI_PATTERN, "").replace(/\r/g, "\n");
  return { text: collapseRuns(cleaned), offset: start };
}

/** Result characters the tail pass reads before condensing. */
const TAIL_SOURCE_CHARS = 120_000;

/**
 * Collapses runs of identical lines. Below {@link TOOL_RESULT_BOUNDING_REPEAT_RUN}
 * the repetition is usually real output — a table, a listing — rather than one
 * line printed again.
 */
function collapseRuns(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    let run = 1;
    while (index + run < lines.length && lines[index + run] === lines[index]) run += 1;
    if (run >= TOOL_RESULT_BOUNDING_REPEAT_RUN) {
      out.push(`${lines[index]}  [repeated ${run} times]`);
      index += run;
      continue;
    }
    out.push(lines[index]);
    index += 1;
  }
  return out.join("\n");
}

/**
 * The sentence that replaces the middle of a result. It states how much the
 * model is seeing and what brings the rest back: the `callId`, because the host
 * resolves exactly that and nothing else, and the offset of the next page, so
 * continuing costs one call rather than a guess.
 */
function boundingMarker(
  toolName: string,
  headChars: number,
  totalChars: number,
  callId: string,
  restOffset: number,
): string {
  const name = toolName || "tool";
  const shownThousand = Math.max(1, Math.round(headChars / 1_000));
  const totalThousand = Math.max(1, Math.round(totalChars / 1_000));
  const full =
    `${TOOL_RESULT_BOUNDING_PREFIX} ${name}, ${shownThousand}k of ${totalThousand}k characters shown; ` +
    `the rest is stored — read it with ReadToolResult callId "${callId}" nextOffset ${restOffset}]`;
  if (full.length <= TOOL_RESULT_BOUNDING_MAX_MARKER_CHARS) return `\n${full}\n`;
  // A pathological tool name must not push the marker past the cap; the id and
  // the offset are what the model acts on, so they are the part that stays.
  return (
    `\n${TOOL_RESULT_BOUNDING_PREFIX} ${totalThousand}k characters; rest stored — ` +
    `ReadToolResult callId "${callId}" nextOffset ${restOffset}]\n`
  );
}

