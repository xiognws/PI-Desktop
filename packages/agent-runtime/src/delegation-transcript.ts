/**
 * Read back what a finished delegation actually did.
 *
 * The parent session used to have no way to consult a completed subagent's work
 * once its final delivery degraded to a non-report: it could only re-dispatch
 * the whole task and pay the full wall-clock cost again. The rows are already in
 * the transcript, so this module turns them into a bounded, human-readable
 * account of the run: what was read, what was written, and what the assistant
 * said along the way.
 *
 * Pure functions only. Callers supply the rows; this module never reads disks.
 */
import type { UiMessage } from "@pi-desktop/shared";
import { extractReadFiles } from "./delegation-history.js";

/** Upper bound on the rendered account, so a long run cannot flood the context. */
export const MAX_TRANSCRIPT_READ_CHARS = 24_000;
/** Upper bound on the number of assistant messages quoted. */
export const MAX_TRANSCRIPT_ASSISTANT_MESSAGES = 40;
/** Per-message character cap before trimming. */
const MAX_MESSAGE_CHARS = 1_200;

export interface DelegationTranscriptAccount {
  /** Assistant prose, oldest first, one entry per message. */
  assistantMessages: string[];
  /** Files the subagent read, in first-seen order. */
  readFiles: string[];
  /** Tool names observed during the run with call counts, most frequent first. */
  toolUsage: { name: string; count: number }[];
  /** Total UI rows considered. */
  rowCount: number;
  /** True when rendering dropped content to respect the caps above. */
  truncated: boolean;
}

function messageText(row: UiMessage): string {
  return typeof row.content === "string" ? row.content.trim() : "";
}

function clip(text: string, limit: number): { text: string; clipped: boolean } {
  if (text.length <= limit) return { text, clipped: false };
  return { text: `${text.slice(0, limit)}…`, clipped: true };
}

/**
 * Build the account of one delegation run from its transcript rows.
 * Rows are expected in chronological order; the caller selects the chain.
 */
export function accountDelegationTranscript(rows: readonly UiMessage[]): DelegationTranscriptAccount {
  const assistantMessages: string[] = [];
  const toolCounts = new Map<string, number>();
  let truncated = false;

  for (const row of rows) {
    if (row.role === "tool" && row.toolName) {
      toolCounts.set(row.toolName, (toolCounts.get(row.toolName) ?? 0) + 1);
      continue;
    }
    if (row.role !== "assistant") continue;
    const text = messageText(row);
    if (!text) continue;
    if (assistantMessages.length >= MAX_TRANSCRIPT_ASSISTANT_MESSAGES) {
      truncated = true;
      continue;
    }
    const clipped = clip(text, MAX_MESSAGE_CHARS);
    if (clipped.clipped) truncated = true;
    assistantMessages.push(clipped.text);
  }

  const toolUsage = [...toolCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  return {
    assistantMessages,
    readFiles: extractReadFiles(rows).files,
    toolUsage,
    rowCount: rows.length,
    truncated,
  };
}

export interface RenderDelegationTranscriptOptions {
  /** Name of the subagent, e.g. `fixer`. */
  agent: string;
  /** Delegation id the account belongs to. */
  delegationId: string;
  /** Terminal status recorded for the delegation. */
  status?: string;
  /** Why the parent is reading this back, echoed so the account is self-describing. */
  note?: string;
}

/**
 * Render a delegation account as bounded plain text for the parent session.
 * The result is always non-empty: a run with no prose still reports counts.
 */
export function renderDelegationTranscript(
  account: DelegationTranscriptAccount,
  options: RenderDelegationTranscriptOptions,
): string {
  const header = [
    `Subagent record — ${options.agent} (${options.delegationId.slice(0, 8)})`,
    options.status ? `Recorded status: ${options.status}` : "",
    options.note ? `Note: ${options.note}` : "",
  ].filter(Boolean);

  const lines: string[] = [...header, ""];

  if (account.readFiles.length > 0) {
    lines.push(`Files read (${account.readFiles.length}):`);
    for (const file of account.readFiles) lines.push(`- ${file}`);
    lines.push("");
  }

  if (account.toolUsage.length > 0) {
    const summary = account.toolUsage.map(entry => `${entry.name}×${entry.count}`).join(", ");
    lines.push(`Tool calls (${account.toolUsage.reduce((sum, entry) => sum + entry.count, 0)}): ${summary}`);
    lines.push("");
  }

  if (account.assistantMessages.length > 0) {
    lines.push("Assistant messages, oldest first:");
    account.assistantMessages.forEach((message, index) => {
      lines.push(`[${index + 1}] ${message}`);
    });
  } else {
    lines.push("No assistant prose was recorded for this run.");
  }

  if (account.truncated) {
    lines.push("", "(Content was trimmed to fit the read-back budget.)");
  }

  const rendered = lines.join("\n");
  return rendered.length <= MAX_TRANSCRIPT_READ_CHARS
    ? rendered
    : `${rendered.slice(0, MAX_TRANSCRIPT_READ_CHARS)}\n(Truncated at ${MAX_TRANSCRIPT_READ_CHARS} characters.)`;
}
