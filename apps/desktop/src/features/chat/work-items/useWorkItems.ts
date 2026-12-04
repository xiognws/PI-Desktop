import { useCallback, useEffect, useRef, useState } from "react";
import { api, type SupervisorWorkItem } from "../../../lib/api";

/** How often the dock re-reads the items while it is on screen. */
const REFRESH_MS = 2_000;

export type WorkItemsFailure = "load" | "stop";

/**
 * The supervisor's work items for the dock.
 *
 * Polled rather than pushed: the kernel changes them on a pump, and a pump has no
 * event channel of its own. Two seconds is fast enough to see a stage change and
 * slow enough that a dock left open costs one local RPC every other second.
 *
 * Nothing here decides anything. `stop` is the only write, and it is the same call
 * the kernel's own card would make.
 */
export function useWorkItems(enabled: boolean): {
  items: SupervisorWorkItem[];
  error: WorkItemsFailure | null;
  stoppingId: string | null;
  stop: (id: string) => Promise<void>;
  refresh: () => Promise<void>;
} {
  const [items, setItems] = useState<SupervisorWorkItem[]>([]);
  const [error, setError] = useState<WorkItemsFailure | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const answer = await api.superAgentItems();
      if (!alive.current) return;
      setItems(answer.items ?? []);
      setError((current) => (current === "load" ? null : current));
    } catch {
      // A supervisor that cannot be read is worth one line, not a broken dock:
      // the rows stay as they were and the message says why.
      if (alive.current) setError("load");
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    alive.current = true;
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, REFRESH_MS);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [enabled, refresh]);

  const stop = useCallback(
    async (id: string) => {
      setStoppingId(id);
      try {
        await api.superAgentItemStop(id);
        await refresh();
      } catch {
        if (alive.current) setError("stop");
      } finally {
        if (alive.current) setStoppingId(null);
      }
    },
    [refresh],
  );

  return { items, error, stoppingId, stop, refresh };
}
