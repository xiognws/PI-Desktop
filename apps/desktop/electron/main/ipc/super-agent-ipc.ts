import { IPC } from "@pi-workspace/shared";
import type { IpcRegistrar } from "./types";

/**
 * The supervisor's work items, for the dock.
 *
 * Main owns this data by proxy: the kernel holds it, the bridge reads it, and this
 * module only relays two calls. Nothing here starts or decides work — a panel that
 * could dispatch by being opened would be a second router.
 */
export interface SuperAgentItemSource {
  items: () => Promise<{ items: unknown[] }>;
  stopItem: (itemId: string, reason?: string) => Promise<unknown>;
}

export type SuperAgentIpcDependencies = {
  registrar: IpcRegistrar;
  /** Null when the supervisor is off or the app is still starting. */
  getBridge: () => SuperAgentItemSource | null;
};

/** The renderer sends `{ itemId, reason? }`; accept a bare string too. */
function stopPayload(payload: unknown): { itemId: string; reason?: string } {
  if (typeof payload === "string" && payload.length > 0) return { itemId: payload };
  const candidate = (payload ?? {}) as { itemId?: unknown; reason?: unknown };
  if (typeof candidate.itemId !== "string" || candidate.itemId.length === 0) {
    throw new Error("work item id required");
  }
  return {
    itemId: candidate.itemId,
    ...(typeof candidate.reason === "string" && candidate.reason.length > 0
      ? { reason: candidate.reason }
      : {}),
  };
}

export function registerSuperAgentIpc({
  registrar,
  getBridge,
}: SuperAgentIpcDependencies): void {
  registrar.handle(IPC.invoke.superAgentItems, async () => {
    const bridge = getBridge();
    // No supervisor, no items: the dock then renders nothing, which is what an
    // app with the setting off should show.
    if (!bridge) return { items: [] };
    return bridge.items();
  });

  registrar.handle(IPC.invoke.superAgentItemStop, async (_event, payload: unknown) => {
    const bridge = getBridge();
    if (!bridge) throw new Error("the supervisor is not running");
    const { itemId, reason } = stopPayload(payload);
    return bridge.stopItem(itemId, reason);
  });
}
