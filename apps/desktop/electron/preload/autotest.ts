import { contextBridge, ipcRenderer } from "electron";

/**
 * Channels this preload may reach. Spelled out instead of imported from
 * `@pi-desktop/shared/protocol`: a sandboxed preload cannot `require` an
 * arbitrary file, so any module shared with another preload entry would be
 * emitted as a separate chunk and the whole preload would fail to load.
 * `test/preload-channel-literals.test.mjs` keeps these equal to the protocol.
 */
const CHANNELS = {
  insertContext: "pi-desktop/autotest/insertContext",
  call: "pi-desktop/autotest/call",
} as const;

/**
 * Preload for the AutoTest workbench window.
 *
 * That window loads the workbench page (external content), so it exposes only
 * three things: hand a piece of text to the main window's composer, read an
 * AutoTest project, and write an AutoTest project. No Node, no fs, no generic
 * invoke — the channels are hard-coded here so the page cannot build a channel
 * of its own. `read` and `write` share the single `autotestCall` channel, and
 * the main process gates them with two disjoint keep-lists.
 */
/** One `autotestCall` answer: the RACP result the IPC boundary wraps every invoke in. */
type HostResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code?: string; message?: string } };

/**
 * One `autotestCall`, unwrapped.
 *
 * `main/ipc/register.ts` answers every invoke with `ok(data)` / `err(...)`, and
 * the renderer's own bridge unwraps that envelope before any page sees it. This
 * preload used to hand it over verbatim, so the workbench read `{ ok, data }`
 * where its pages expect the host payload: the project list stayed empty and a
 * created project never appeared in it. Same contract as `api.invoke`: payload
 * on success, thrown `error.message` on refusal.
 */
function isEnvelope(value: unknown): value is HostResult<unknown> {
  if (typeof value !== "object" || value === null) return false;
  const shape = value as { ok?: unknown; data?: unknown; error?: unknown };
  if (shape.ok === true) return "data" in shape;
  if (shape.ok === false) return "error" in shape;
  return false;
}

/** One envelope to its payload, or the host's own error. */
function peel<T>(method: string, result: unknown): T {
  if (!isEnvelope(result)) {
    throw new Error(`[autotest] malformed host result: ${method}`);
  }
  if (!result.ok) {
    const error = new Error(result.error?.message || `${method} failed`) as Error & {
      code?: string;
    };
    if (result.error?.code) error.code = result.error.code;
    throw error;
  }
  return result.data as T;
}

function hostCall<T>(method: string, params: Record<string, unknown>): Promise<T> {
  return (ipcRenderer.invoke(CHANNELS.call, { method, params }) as Promise<HostResult<T>>).then(
    (result) => {
      const payload = peel<T>(method, result);
      // A host that answers with its own RACP result nests a second envelope.
      // Peel exactly one more layer and stop: the IPC boundary adds one, the
      // host may add one, nothing adds a third. Without this a nested answer
      // reaches the page whole, and the page reports the symptom it actually
      // has — "the backend returned no usable project id".
      return isEnvelope(payload) ? peel<T>(method, payload) : payload;
    },
  );
}

const api = {
  /** Insert text into the current session composer; resolves to { ok, error? }. */
  insertContext: (text: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(CHANNELS.insertContext, text) as Promise<{
      ok: boolean;
      error?: string;
    }>,
  /**
   * Read one AutoTest project.
   *
   * Uses the same `autotestCall` channel as the native page; the main process
   * only forwards the read keep-list of `autotest-ipc.ts` (project list and
   * stats, cases, scripts, requirements, runs and run status). The page cannot
   * reach any other host method and never sees a path or a port. Without this
   * bridge (the engine serving its own HTTP, browser walkthroughs) the page
   * falls back to `/api/...`.
   */
  read: (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    hostCall<unknown>(method, params),
  /**
   * Write one AutoTest project.
   *
   * Same channel as `read`, allowed separately through the write keep-list
   * (`AUTOTEST_HOST_WRITE_METHODS`) — being allowed to read does not imply
   * being allowed to write. Without this bridge the page falls back to the
   * original `/api/...` write requests.
   */
  write: (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    hostCall<unknown>(method, params),
};

contextBridge.exposeInMainWorld("autotestHost", api);

export type AutotestPreloadApi = typeof api;
