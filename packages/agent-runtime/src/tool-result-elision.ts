/**
 * Replaces the *body* of stale tool results in the view that goes to the
 * provider.
 *
 * A long session is dominated by tool output — file reads, greps, build logs —
 * that the model no longer needs in full, because the tool that produced it can
 * simply be called again. Clearing it shrinks the request without shrinking
 * what the session actually knows.
 *
 * The provider request is the only place this may happen. The transcript keeps
 * every full result, and a message keeps its role, its `toolCallId`, its
 * position, and its `details`. A `toolCall` and the `toolResult` answering it
 * therefore stay paired exactly as the provider requires — a `tool_use` without
 * its matching `tool_result` is a rejected request, and dropping an entry is
 * what breaks that, not replacing its text.
 *
 * Rules:
 *
 *  - a short conversation is left completely alone (`minMessages`);
 *  - the current turn — every result after the last user message — is never
 *    elided: the model is still working from it, and clearing a result it read
 *    two steps ago makes it run the same command again instead of reasoning
 *    with what it already found;
 *  - across completed turns, the newest `keepRecent` tool results are always
 *    sent unchanged;
 *  - an `isError` result is never elided: error text is short and it explains
 *    why a step failed;
 *  - only text blocks are replaced. Images and other attachment blocks stay
 *    exactly where they were, so a result that carried one still carries it;
 *  - a result is replaced only when the marker is *shorter* than the text it
 *    stands in for, so elision can never enlarge a request;
 *  - the marker names the tool, how much output it stood for, and the first
 *    line, so the model can decide whether re-reading is worth a call. It is
 *    recognised by {@link TOOL_RESULT_ELISION_PREFIX}, which makes a second
 *    pass a no-op.
 *
 * Pure: no I/O, no runtime state, no mutation. `runtime.ts` applies it inside
 * `convertToLlm`, after the system journal has persisted the full messages, so
 * persisted history and the compaction input are unaffected.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord } from "./agent-messages.js";

/** Opens every replacement; recognises one this module already made. */
export const TOOL_RESULT_ELISION_PREFIX = "[stale tool output cleared:";

/**
 * Conversations shorter than this are not worth a pass. Below it there is at
 * most a turn or two of tool output, and rewriting it buys nothing while
 * costing the model continuity.
 */
export const TOOL_RESULT_ELISION_MIN_MESSAGES = 16;

/**
 * Tool results always sent unchanged, newest first: the live working set.
 *
 * One user request routinely runs 30-60 tool calls, so a four-result window
 * hides work done minutes earlier and the model re-reads to recover it. Twelve
 * keeps a whole investigation in view while still bounding the request.
 */
export const TOOL_RESULT_ELISION_KEEP_RECENT = 12;

/** Upper bound on one replacement, preview included. */
export const TOOL_RESULT_ELISION_MAX_CHARS = 480;

/**
 * Upper bound on one replacement for tools whose result is knowledge rather
 * than a re-runnable observation. Re-reading a file costs a whole round trip,
 * so spending a few hundred extra characters of preview is the cheaper trade.
 */
export const TOOL_RESULT_ELISION_KNOWLEDGE_MAX_CHARS = 1600;

/**
 * Tools whose output is a document the model reasons over. Their elided marker
 * keeps a multi-line head, so a repeat call is rarely worth making.
 */
const KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "ReadToolResult",
  "Grep",
  "Glob",
  "Skill",
  "TaskReport",
  "knowledge_search",
  "memory",
]);

/** Budget for one replacement marker, decided by what the tool produced. */
function elisionBudget(toolName: string): number {
  return KNOWLEDGE_TOOLS.has(toolName)
    ? TOOL_RESULT_ELISION_KNOWLEDGE_MAX_CHARS
    : TOOL_RESULT_ELISION_MAX_CHARS;
}

/**
 * Rollback switch for the shipped build: `PI_DESKTOP_TOOL_RESULT_ELISION=0`
 * turns elision off for the session and subagent runtimes alike. The older
 * `NUBO_TOOL_RESULT_ELISION` name is still accepted as a fallback when the
 * new name is unset. Read per request, so a test can flip it without
 * rebuilding the runtime.
 */
export function toolResultElisionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.PI_DESKTOP_TOOL_RESULT_ELISION ?? env.NUBO_TOOL_RESULT_ELISION) !== "0";
}

/**
 * Index of the last user message, or the message count when the view holds
 * none: everything then belongs to the live turn and stays unsliced.
 */
function lastUserIndex(messages: AgentMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return index;
  }
  return messages.length;
}

/** Shortest first-line preview worth quoting; below it the line says nothing. */
const MIN_PREVIEW_CHARS = 8;

export interface ToolResultElisionOptions {
  /** Rollback switch. Defaults to enabled. */
  enabled?: boolean;
  /** Defaults to {@link TOOL_RESULT_ELISION_MIN_MESSAGES}. */
  minMessages?: number;
  /** Defaults to {@link TOOL_RESULT_ELISION_KEEP_RECENT}. */
  keepRecent?: number;
}

/**
 * A request view with stale tool results reduced to a re-runnable marker.
 *
 * Returns the input array itself when nothing was elided, so a caller can tell
 * "unchanged" by identity; otherwise a new array holding the same messages in
 * the same order, with only the replaced entries as new objects.
 */
export function elideStaleToolResults(
  messages: AgentMessage[],
  options: ToolResultElisionOptions = {},
): AgentMessage[] {
  if (options.enabled === false) return messages;
  const minMessages = options.minMessages ?? TOOL_RESULT_ELISION_MIN_MESSAGES;
  if (messages.length < minMessages) return messages;
  const keepRecent = Math.max(
    0,
    options.keepRecent ?? TOOL_RESULT_ELISION_KEEP_RECENT,
  );

  const resultIndexes: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === "toolResult") resultIndexes.push(index);
  }
  // The live turn starts at the last user message: the model is still working
  // from those results, so they keep their full text. Clearing one it read two
  // steps ago makes it re-run the same command instead of reasoning on it.
  const turnStart = lastUserIndex(messages);
  // No user message means no turn has been handed back yet: the whole view is
  // the live turn, so every result keeps its text.
  if (turnStart >= messages.length) return messages;
  const completed = resultIndexes.filter((index) => index < turnStart);
  // Every completed-turn result still fits the recent window: nothing is stale.
  const elidable = completed.length - keepRecent;
  if (elidable <= 0) return messages;

  let next: AgentMessage[] | undefined;
  for (let position = 0; position < elidable; position += 1) {
    const index = completed[position];
    const original = messages[index];
    const replaced = elidedToolResult(original);
    if (!replaced) continue;
    next ??= [...messages];
    next[index] = replaced;
  }
  return next ?? messages;
}

function elidedToolResult(message: AgentMessage): AgentMessage | undefined {
  const result = message as {
    toolName?: unknown;
    isError?: unknown;
    content?: unknown;
  };
  // An error is the one result whose text is worth its bytes: it is short, and
  // it is the only record of why the step failed.
  if (result.isError === true) return undefined;
  if (!Array.isArray(result.content)) return undefined;
  const blocks = result.content as unknown[];

  const textBlocks = blocks.filter(isTextBlock);
  if (textBlocks.length === 0) return undefined;
  // Already replaced: the marker must not be rewritten over itself.
  if (textBlocks[0].text.startsWith(TOOL_RESULT_ELISION_PREFIX)) return undefined;

  const text = textBlocks.map((block) => block.text).join("\n");
  const callId = (result as { toolCallId?: unknown }).toolCallId;
  const toolName = typeof result.toolName === "string" ? result.toolName : "";
  const replacement = elisionText(
    toolName,
    utf8Bytes(text),
    text,
    typeof callId === "string" && callId !== "" ? callId : undefined,
    elisionBudget(toolName),
  );
  // Never trade a short result for a longer marker.
  if (replacement.length >= text.length) return undefined;

  // One text block at the position of the first one; images and any other
  // attachment stay exactly where they were.
  const content: unknown[] = [];
  let placed = false;
  for (const block of blocks) {
    if (isTextBlock(block)) {
      if (!placed) {
        content.push({ type: "text", text: replacement });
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
 * The sentence that replaces a result. It states how much output went away, and
 * what brings it back: the `callId`, because the host resolves exactly that and
 * nothing else. The first line is only quoted when there is no id to name — a
 * preview helps a model decide, an id lets it act. Capped at
 * {@link TOOL_RESULT_ELISION_MAX_CHARS}.
 */
function elisionText(
  toolName: string,
  bytes: number,
  text: string,
  callId?: string,
  budget: number = TOOL_RESULT_ELISION_MAX_CHARS,
): string {
  const head = `${TOOL_RESULT_ELISION_PREFIX} ${bytes} bytes`;
  const name = toolName || "the tool";
  const opener = callId
    ? // The tool that produced it stays named — a marker that only says where to
      // read is worse than one that also says what it was. ASCII on purpose: this
      // sentence travels into a provider request.
      `${head}; ${name} via ReadToolResult callId "${callId}"`
    : head;
  // A knowledge result keeps a multi-line head: the model reasons over a
  // document, and one first line rarely says enough to skip the re-read.
  const body = KNOWLEDGE_TOOLS.has(toolName)
    ? textHead(text, budget - opener.length - 24)
    : undefined;
  if (body !== undefined) return `${opener}; head:\n${body}\n]`;
  if (callId && `${opener}]`.length <= budget) return `${opener}]`;
  const tail = `; call ${name} again if you need it]`;
  const bare = `${head}${tail}`;
  // A pathological tool name must not push the marker past the cap.
  if (bare.length > budget) {
    return `${head}; call the tool again if you need it]`;
  }
  // The preview is what has to give when the sentence is long.
  const room = budget - bare.length - ', first line ""'.length;
  const preview = clipPreview(firstLine(text), room);
  return preview === undefined ? bare : `${head}, first line "${preview}"${tail}`;
}

/** Multi-line head of a knowledge result: line structure kept, tail dropped. */
function textHead(text: string, room: number): string | undefined {
  if (room < MIN_PREVIEW_CHARS) return undefined;
  const normalized = text.replace(/\r\n/g, "\n").trimEnd();
  if (normalized.length <= room) return normalized;
  return `${normalized.slice(0, room - 1)}…`;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.replace(/\s+/g, " ").trim();
}

function clipPreview(preview: string, room: number): string | undefined {
  if (preview.length === 0 || room < MIN_PREVIEW_CHARS) return undefined;
  if (preview.length <= room) return preview;
  return `${preview.slice(0, room - 1)}…`;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}
