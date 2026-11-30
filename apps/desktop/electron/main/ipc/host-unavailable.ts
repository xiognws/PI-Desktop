/**
 * The one rejection a renderer may treat as "the backend is not answering yet".
 *
 * `ipcMain.handle` ships an Error to the renderer as its **message** only: a
 * custom property such as `code` does not survive the hop. So the message is the
 * wire format, and it is the spec's error code
 * (`docs/spec/03-runtime/08-error-codes.md`: `internal/host unavailable` →
 * degraded banner plus a recovery tip, never a raw error toast).
 *
 * Every IPC handler that needs the host bridge rejects through this factory, so a
 * new handler cannot invent a second spelling, and the renderer's classifier
 * (`src/lib/host-ready-retry.ts`) keeps matching without a per-call-site rule.
 */
export const HOST_UNAVAILABLE = "internal/host unavailable";

/** A rejection that says the host bridge is not up yet. */
export function hostUnavailable(): Error {
  return new Error(HOST_UNAVAILABLE);
}

/**
 * True when a rejection is that one — by the current code, or by the bare
 * `host unavailable` an un-migrated call site may still send.
 */
export function isHostUnavailableMessage(message: string): boolean {
  return /host unavailable/i.test(message);
}

