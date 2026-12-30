/**
 * Collapsing repeated tool results in the provider view.
 *
 * A model that retries a command, or reads the same shape of output twice,
 * spends the same bytes again on the second copy.
 * {@link ./tool-result-elision.ts} removes results by *position* (stale ones
 * outside a window) and {@link ./tool-result-bounding.ts} removes them by
 * *size*; nothing removed the same text arriving twice from two different
 * calls. That is the gap this module fills, and it is deliberately narrow.
 *
 * The identity requirement is what keeps the collapse safe: a result is only a
 * duplicate when the **call that produced it** matches an earlier one - same
 * tool name, same arguments, same text. Same tool, same arguments, same output
 * is a retry, and collapsing a retry loses nothing: the model asked the same
 * question and got the same answer. Results that merely *look* alike (different
 * arguments, coincidentally equal output, such as two empty files) are left
 * alone, because there the repetition is the information.
 *
 * The arguments live on the assistant message's tool call, not on the result,
 * so a result is matched back to its call by id before it can be a candidate.
 * A result whose call cannot be found is never folded, because without the
 * arguments there is no evidence of sameness.
 *
 * The marker is a **do-not-repeat** instruction: it names the tool and states
 * that the earlier copy is still current, because the failure mode here is the
 * model re-issuing the same read to recover text it believes is missing. The
 * elision marker's contract still holds: this module keeps no store of full
 * text, so pointing at an earlier result could name one elision already cleared.
 *
 * Order matters: this runs after call-id dedupe and after elision, so it never
 * sees a message whose id was rewritten, and it never overwrites an elision
 * marker. An error result is never collapsed - same principle as the two
 * existing modules, where an error is the text worth its bytes.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Opens a collapse marker. A later pass recognises its own output by this
 * prefix and must not rewrite over it, exactly as the elision marker requires.
 */
export const TOOL_RESULT_DEDUPE_PREFIX = "[duplicate tool output:";

/**
 * Shortest text worth collapsing. Below this the marker can cost more than the
 * text it replaces, so the copy stays. Mirrors the elision module's rule that a
 * replacement is only worth making when it is shorter than its subject.
 */
export const TOOL_RESULT_DEDUPE_MIN_CHARS = 200;

/**
 * Longest text this module will compare. Comparing a multi-megabyte result
 * against every earlier one is real work for a rare win; very large outputs are
 * already handled by the size limiter instead.
 */
export const TOOL_RESULT_DEDUPE_MAX_CHARS = 200_000;

const ENABLE_ENV = "PI_DESKTOP_TOOL_RESULT_DEDUPE";

/**
 * Whether collapsing repeated tool results is on for this process.
 *
 * On by default: same tool, same arguments, same output is a retry, and the
 * marker is both shorter and no less actionable than the text it replaces.
 * Setting the variable to `0`, `false`, `off` or `no` turns it off.
 */
export function toolResultDedupEnabled(): boolean {
  const value = process.env[ENABLE_ENV];
  return value === undefined || !/^(0|false|off|no)$/i.test(value.trim());
}

/**
 * A request view with repeated tool results collapsed to a re-run marker.
 *
 * When nothing collapses, this returns the array itself; callers use `===` to
 * detect "the request did not change" without comparing it again.
 */
export function dedupeRepeatedToolResults(
  messages: AgentMessage[],
  options: { enabled?: boolean } = {},
): AgentMessage[] {
  if (options.enabled === false) return messages;

  // A conversation with fewer than two results cannot contain a repeat.
  if (messages.length < 4) return messages;

  // A result carries no arguments, so index the calls that produced them.
  const calls = toolCallsById(messages);

  const seen = new Set<string>();
  let next: AgentMessage[] | undefined;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "toolResult") continue;

    const result = message as {
      toolCallId?: unknown;
      toolName?: unknown;
      isError?: unknown;
      content?: unknown;
    };

    // An error is the one result whose text is worth its bytes: it is short,
    // and it is the only record of why the step failed. Two identical failures
    // from two different steps are two facts, not one.
    if (result.isError === true) continue;
    if (!Array.isArray(result.content)) continue;

    const blocks = result.content as unknown[];
    const textBlocks = blocks.filter(isTextBlock);
    if (textBlocks.length === 0) continue;

    // Any non-text block (an image, say) is something a text marker cannot
    // stand in for.
    if (textBlocks.length !== blocks.length) continue;

    const text = textBlocks.map((block) => block.text).join("\n");

    // Already collapsed: the marker must not be rewritten over itself, and a
    // marker is not output worth treating as a duplicate source.
    if (textBlocks[0].text.startsWith(TOOL_RESULT_DEDUPE_PREFIX)) continue;
    if (text.length < TOOL_RESULT_DEDUPE_MIN_CHARS) continue;
    if (text.length > TOOL_RESULT_DEDUPE_MAX_CHARS) continue;

    const callId = typeof result.toolCallId === "string" ? result.toolCallId : "";
    const key = identityKey(
      callId,
      typeof result.toolName === "string" ? result.toolName : "",
      calls.get(callId),
      text,
    );
    if (key === undefined) continue;

    if (seen.has(key)) {
      const replacement = collapseMarker(
        typeof result.toolName === "string" ? result.toolName : "",
        text.length,
      );
      // Never trade a short result for a longer marker.
      if (replacement.length >= text.length) continue;

      next ??= [...messages];
      next[index] = withCollapsedContent(message, replacement);
      continue;
    }
    seen.add(key);
  }

  return next ?? messages;
}

/**
 * Indexes the tool calls that appear in assistant messages by id, so a result
 * can be matched back to the arguments that produced it.
 *
 * A later call reusing an id keeps the *first* entry, matching the convention
 * the call-dedupe module documents: the call carrying a result arrives first.
 */
function toolCallsById(
  messages: AgentMessage[],
): Map<string, { name: string; arguments: unknown }> {
  const byId = new Map<string, { name: string; arguments: unknown }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const call = block as {
        type?: unknown;
        id?: unknown;
        name?: unknown;
        arguments?: unknown;
      };
      if (call.type !== "toolCall") continue;
      if (typeof call.id !== "string" || !call.id) continue;
      if (byId.has(call.id)) continue;
      byId.set(call.id, {
        name: typeof call.name === "string" ? call.name : "",
        arguments: call.arguments,
      });
    }
  }
  return byId;
}

/**
 * The identity of a result: the tool that produced it, the arguments it was
 * called with, and its text. All three, because only their combination makes
 * "this is a repeat" a safe claim.
 *
 * Returns undefined when the call or its arguments are not comparable, in which
 * case the result is never a candidate - guessing here would fold output that
 * differs in a way the model needed.
 */
function identityKey(
  callId: string,
  resultToolName: string,
  call: { name: string; arguments: unknown } | undefined,
  text: string,
): string | undefined {
  // Without the call there are no arguments, and without arguments two equal
  // outputs prove nothing about sameness.
  if (!callId || !call) return undefined;

  const toolName = resultToolName || call.name;
  if (!toolName) return undefined;
  // The result's tool name and its call's should agree; a disagreement means
  // the pairing is not what it looks like, so this is not a candidate.
  if (resultToolName && call.name && resultToolName !== call.name) return undefined;

  const args = call.arguments;
  // Missing arguments are not evidence of sameness: two calls without recorded
  // arguments may well have asked for different things.
  if (args === undefined || args === null) return undefined;

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(args);
  } catch {
    // Circular or non-serialisable arguments: not comparable, so not a repeat.
    return undefined;
  }
  if (serialized === undefined) return undefined;

  return `${toolName}\u0000${serialized}\u0000${text}`;
}

function collapseMarker(toolName: string, chars: number): string {
  const name = toolName || "tool";
  const size = chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`;
  const subject = toolName ? ` from ${toolName}` : "";
  return `${TOOL_RESULT_DEDUPE_PREFIX} ${size}${subject}; identical to the earlier ${name} call in this conversation, which is still current — do not repeat it unless the arguments changed]`;
}

/**
 * The same result with its text replaced, keeping every identity field the
 * protocol requires: a collapsed result is still the result of the call it
 * answers, and dropping toolCallId or the timestamp would break the pairing
 * downstream consumers rely on.
 */
function withCollapsedContent(message: AgentMessage, replacement: string): AgentMessage {
  const original = message as unknown as {
    content: unknown[];
    [key: string]: unknown;
  };
  // Only the content is replaced. A result that carried a non-text block never
  // reaches here, so a single text block stands in for all of them.
  const { content: _content, ...rest } = original;
  return {
    ...(rest as object),
    role: "toolResult",
    content: [{ type: "text", text: replacement }],
  } as AgentMessage;
}

function isTextBlock(value: unknown): value is { type: "text"; text: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === "text" &&
    typeof (value as { text?: unknown }).text === "string"
  );
}
