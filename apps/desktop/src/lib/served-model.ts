import type { SmartModeSnapshot, UiMessage } from "@pi-workspace/shared";
import { normalizeSmartSnapshot } from "@pi-workspace/shared";

/**
 * Which half of a smart pair produced a reply, if either did.
 *
 * Compared by binding, not by label: a session that changed its pair, or a reply
 * from a delegate's own model, must read as "no tier" rather than claim the wrong
 * half. `undefined` means the model is not one this session's pair names.
 */
export function servedTierOf(
  snapshot: SmartModeSnapshot | null | undefined,
  modelId: string | null | undefined,
): "main" | "sub" | undefined {
  const pair = normalizeSmartSnapshot(snapshot ?? null);
  const model = typeof modelId === "string" ? modelId.trim() : "";
  if (!pair || !model) return undefined;
  if (pair.sub.modelId === model) return "sub";
  if (pair.main.modelId === model) return "main";
  return undefined;
}

/**
 * Copy the served model onto messages that do not name one.
 *
 * A finished turn keeps the messages the live stream built, and those never learn
 * which model answered it — the host stamps that onto the row it persists, which
 * only a re-read can see. Merging by id touches nothing else: no message order, no
 * streaming text, no reading position.
 *
 * Returns the original array when nothing changed, so a store can decide to skip
 * the update entirely.
 */
export function mergeServedModel(
  messages: UiMessage[],
  served: ReadonlyMap<string, Pick<UiMessage, "modelId" | "providerId">>,
): UiMessage[] {
  let changed = false;
  const next = messages.map((message) => {
    if (message.modelId) return message;
    const match = served.get(message.id);
    if (!match?.modelId) return message;
    changed = true;
    return {
      ...message,
      modelId: match.modelId,
      ...(match.providerId ? { providerId: match.providerId } : {}),
    };
  });
  return changed ? next : messages;
}
