/**
 * The host surface the agent runtime depends on.
 *
 * The sidecar reaches Electron main through `ParentHostProxy`; tests hand the
 * runtime a stub. The runtime only ever calls the three members below, so
 * this module declares that contract instead of a client implementation:
 * the former stdio `HostClient` class that spawned host-core directly had no
 * caller left once host access moved behind main (see `sidecar.ts`).
 */
export type HostCloseHandler = (error: Error) => void;

export type HostNotificationHandler = (method: string, params: unknown) => void;

export interface RuntimeHost {
  /** JSON-RPC call to the host; rejects with the host's error on failure. */
  call<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOverrideMs?: number,
  ): Promise<T>;
  /**
   * Durable-memory recall (ADR 0371). Optional on purpose: a host that does not
   * implement it — an older sidecar, or a test stub that only stubs `call` —
   * gets no memory block, and memory recall never becomes one more entry in the
   * generic RPC sequence those callers assert on.
   */
  memoryRecall?(input: {
    query: string;
    projectPath?: string;
    sessionId?: string;
    limit?: number;
  }): Promise<unknown>;
  /**
   * Explicit "the user read/used these memories" signal. Bumps the store's
   * `use_count` so recall ranking can weight memories that were actually
   * surfaced to the user. Deliberately separate from per-turn recall, which
   * already counts *injections* (`memory.recall` bumps `injected_count`
   * host-side); only genuine user actions — opening the memory pane, clicking
   * a recall chip — should call this. Optional and fire-and-forget on the
   * caller side: a host that does not implement it, or that fails, must not
   * surface an error to the user.
   */
  memoryMarkUsed?(ids: readonly string[]): Promise<unknown>;
  /** Fires once when the host connection is lost; returns an unsubscribe. */
  onClose?(handler: HostCloseHandler): () => void;
  /** Host-originated notifications (tool output streams); returns an unsubscribe. */
  onNotification?(handler: HostNotificationHandler): () => void;
}
