import type { UiMessage } from "@pi-workspace/shared";
import type {
  AssistantActivityItem,
  AssistantTurnEntry,
  AssistantTurnPart,
  TranscriptEntry,
} from "./assistant-turns";
import { isStandaloneRunActivity } from "./assistant-turns";
import type { TranscriptDisplayMode } from "./transcript-display-mode";
import { isDelegationStartTool } from "./tool-display";

export function isThinkingActive(message: UiMessage, active: boolean): boolean {
  return active && message.status === "streaming" && !message.content.trim();
}

/**
 * A run call rendered as its own row beside the nested activity groups.
 */
export type TurnProcessRunSegment = {
  kind: "run";
  key: string;
  item: Extract<AssistantActivityItem, { kind: "tool" }>;
};

/** One chronological process chunk; ON mode splits it at run calls. */
export type TurnProcessBodySegment = {
  kind: "process";
  key: string;
  parts: AssistantTurnPart[];
};

export type TurnProcessSegment = TurnProcessRunSegment | TurnProcessBodySegment;

/** A `Task` fan-out group is its own topology, never ordinary work. */
function isDelegationGroupPart(
  part: Extract<AssistantTurnPart, { kind: "activity" }>,
): boolean {
  return part.items.some(
    (item) => item.kind === "tool" && isDelegationStartTool(item.message.toolName),
  );
}

/**
 * Coalesce the activity chunks one folded process shows.
 *
 * Turn entries isolate every run row in its own activity part, so rendering the
 * parts as built would still put a command beside the group it ran among. Folding
 * means one group around the whole contiguous ordinary stretch: build a new part
 * with the source items in order, keeping their identity, and let progress text
 * and a `Task` fan-out stay hard boundaries. The new part ends where its last
 * source part ended; the cached parts are never mutated.
 */
function coalesceProcessActivityParts(
  parts: readonly AssistantTurnPart[],
): AssistantTurnPart[] {
  const coalesced: AssistantTurnPart[] = [];
  let pending:
    | {
        delegation: boolean;
        source: Extract<AssistantTurnPart, { kind: "activity" }>;
        items: AssistantActivityItem[];
        merged: boolean;
        endedAt?: string;
      }
    | undefined;
  const flush = () => {
    if (!pending) return;
    // A group with nothing to join keeps its cached part identity, so an
    // unchanged singleton group does not remount on every preference read.
    coalesced.push(
      pending.merged
        ? {
            kind: "activity",
            items: pending.items,
            ...(pending.endedAt === undefined ? {} : { endedAt: pending.endedAt }),
          }
        : pending.source,
    );
    pending = undefined;
  };
  for (const part of parts) {
    if (part.kind === "message") {
      flush();
      coalesced.push(part);
      continue;
    }
    const delegation = isDelegationGroupPart(part);
    if (pending && pending.delegation === delegation) {
      pending.items.push(...part.items);
      pending.merged = true;
      pending.endedAt = part.endedAt;
      continue;
    }
    flush();
    pending = {
      delegation,
      source: part,
      items: [...part.items],
      merged: false,
      endedAt: part.endedAt,
    };
  }
  flush();
  return coalesced;
}

/**
 * Split one turn's process into the order it renders inside the narration body.
 *
 * `fully-folded` keeps the released v0.20.0 grouping: contiguous activity parts
 * are coalesced into one rendered group, including Bash/run rows, and progress
 * text remains the only boundary. `flat` returns the original parts so the
 * renderer can suppress activity-group wrappers while keeping every row in
 * order. `command-first` pulls every Bash/run row out as its own segment and
 * leaves the remaining activity in chronological process chunks.
 *
 * Narration stays in the flow in every mode; only the tool batches fold, each
 * as its own one-line group (ADR inline-turn-narration). Segment parts keep
 * their source identity so reveal state and active-tail checks still work.
 */
export function segmentTurnProcess(
  parts: readonly AssistantTurnPart[],
  mode: TranscriptDisplayMode,
): TurnProcessSegment[] {
  const first = parts[0];
  if (!first) return [];
  const key =
    first.kind === "activity" ? first.items[0].message.id : first.message.id;
  if (mode === "fully-folded") {
    return [{ kind: "process", key, parts: coalesceProcessActivityParts(parts) }];
  }
  if (mode === "flat") {
    // One outer process; the flat renderer suppresses every activity-group
    // wrapper, so keep the original part order and message boundaries.
    return [{ kind: "process", key, parts: [...parts] }];
  }
  const segments: TurnProcessSegment[] = [];
  let pending: AssistantTurnPart[] = [];
  const flushProcess = () => {
    if (pending.length === 0) return;
    const first2 = pending[0];
    const key2 =
      first2.kind === "activity" ? first2.items[0].message.id : first2.message.id;
    segments.push({ kind: "process", key: key2, parts: pending });
    pending = [];
  };
  for (const part of parts) {
    if (part.kind === "activity" && part.items.length === 1) {
      const item = part.items[0];
      if (isStandaloneRunActivity(item)) {
        flushProcess();
        segments.push({ kind: "run", key: item.message.id, item });
        continue;
      }
    }
    pending.push(part);
  }
  flushProcess();
  return segments;
}

/** A row of the turn is still streaming, so the turn has unsettled live work. */
export function turnHasStreamingRows(
  parts: readonly AssistantTurnPart[],
): boolean {
  return parts.some((part) =>
    part.kind === "message"
      ? part.message.status === "streaming"
      : part.items.some((item) => item.message.status === "streaming"),
  );
}

/**
 * The turn a running transcript is driving, when that turn is not the tail
 * entry. Tail position alone cannot identify it: a steering message or a
 * system row may render after the live turn (#1949), while the history list
 * renders every entry as inactive. Walk back like
 * `collectLiveDelegationEntries`, with one deliberate difference: system rows
 * stay inside the run, because a system update can land during a tool call
 * and render after the turn's rows. The last assistant-turn of the current
 * run is live only while it still has streaming rows; an earlier turn left
 * streaming by a crash is outside this run's boundary and still reads as
 * unsettled (#1923). A tail assistant-turn reports its own active state, so it
 * yields no history id. `modelSystem` rows never reach this walk:
 * `isVisibleMessage` filters them from the projected entries entirely.
 */
export function liveHistoryTurnId(
  entries: readonly TranscriptEntry[],
  tailEntry?: TranscriptEntry | null,
): string | undefined {
  if (tailEntry?.kind === "assistant-turn") return undefined;
  for (let index = entries.length; index >= 0; index -= 1) {
    const entry = index === entries.length ? (tailEntry ?? undefined) : entries[index];
    if (!entry) continue;
    if (entry.kind === "assistant-turn") {
      return turnHasStreamingRows(entry.parts) ? entry.id : undefined;
    }
    if (entry.kind === "message") {
      const { message } = entry;
      // System rows arrive mid-run and stay inside it, like steering messages.
      if (message.role === "system") continue;
      if (message.role === "user" && message.steering) continue;
      break;
    }
  }
  return undefined;
}

/**
 * Only a trailing assistant text can be the answer: text followed by tools is
 * progress. The stream carries no final-answer marker, so a live trailing text
 * remains visible until a later activity establishes that it was intermediate.
 * Errors remain outside the disclosure even when more activity follows them.
 */
export function projectTurnProcess(entry: AssistantTurnEntry) {
  const last = entry.parts.at(-1);
  const answer =
    last?.kind === "message" && last.message.content.trim() ? last : undefined;
  const process: AssistantTurnPart[] = [];
  const responses: Extract<AssistantTurnPart, { kind: "message" }>[] = [];
  for (const part of entry.parts) {
    if (part.kind === "message" && (part === answer || part.message.error)) {
      responses.push(part);
    } else {
      process.push(part);
    }
  }
  return { process, responses };
}
