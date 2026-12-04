/**
 * The supervisor's snapshot, moved between the kernel and host-core (ADR 0436).
 *
 * The kernel's supervisor keeps queued events, workers and their reports in
 * memory; host-core owns the row that survives a restart. Neither knows about the
 * other — the kernel exports a document (`superagent.state`), host-core stores it
 * (`superagent.state.get` / `put`), and this module is the seam in main that
 * carries one to the other.
 *
 * Both directions are lossy on purpose: a snapshot that cannot be read or written
 * is a log line, never a broken session. A supervisor restored from a document it
 * could not save is still better than one that took the app down with it.
 */
export interface SupervisorStateHost {
  call: <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;
}

export interface SupervisorStateLog {
  (level: "info" | "warn", message: string, extra?: Record<string, unknown>): void;
}

/** What host-core answers for a stored snapshot. */
interface StoredSnapshot {
  format?: unknown;
  state?: unknown;
}

/**
 * The stored document for a router session, or `null` when there is none.
 *
 * `null` also covers every failure: a missing host, an older database, a row that
 * does not parse. The caller then configures a supervisor that starts empty,
 * which is the behaviour before ADR 0436 — never a reason to refuse to start.
 */
export async function readSupervisorState(
  host: SupervisorStateHost | null,
  routerSession: string,
  log: SupervisorStateLog,
): Promise<unknown | null> {
  if (!host) return null;
  try {
    const stored = await host.call<StoredSnapshot | null>("superagent.state.get", {
      routerSession,
    });
    if (!stored || typeof stored !== "object") return null;
    return stored.state ?? null;
  } catch (error) {
    log("warn", "supervisor state could not be read; starting with an empty supervisor", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Store one document for a router session.
 *
 * Resolves `false` when the write did not happen. The caller only logs it: a
 * supervisor whose state could not be saved is a degraded supervisor, not a failed
 * turn, and the next save replaces the document whole anyway.
 */
export async function writeSupervisorState(
  host: SupervisorStateHost | null,
  routerSession: string,
  state: unknown,
  log: SupervisorStateLog,
): Promise<boolean> {
  if (!host || state === null || state === undefined) return false;
  try {
    await host.call("superagent.state.put", { routerSession, state });
    return true;
  } catch (error) {
    log("warn", "supervisor state could not be saved; the next change retries", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Forget a router session's document.
 *
 * Called when the supervisor is turned off and its state is deliberately dropped —
 * not on every `off`, because turning it back on should continue the work already
 * queued.
 */
export async function clearSupervisorState(
  host: SupervisorStateHost | null,
  routerSession: string,
  log: SupervisorStateLog,
): Promise<boolean> {
  if (!host) return false;
  try {
    await host.call("superagent.state.clear", { routerSession });
    return true;
  } catch (error) {
    log("warn", "supervisor state could not be cleared", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
