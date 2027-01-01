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
  knowledge: "pi-desktop/autotest/knowledge",
} as const;

/**
 * Preload for the AutoTest workbench window.
 *
 * That window loads the workbench page (external content), so it exposes only
 * four things: hand a piece of text to the main window's composer, read an
 * AutoTest project, write an AutoTest project, and reach the knowledge base of
 * that project. No Node, no fs, no generic invoke — the channels are hard-coded
 * here so the page cannot build a channel of its own.
 *
 * `read` and `write` share `autotestCall` and main gates them with two disjoint
 * keep-lists. `knowledge` is a channel of its own rather than a method name on
 * that one, because its scope is decided on the main side: the page names a
 * project, never a database.
 */
/** One host answer: the RACP result the IPC boundary wraps every invoke in. */
type HostResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code?: string; message?: string } };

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

/**
 * One host call, unwrapped.
 *
 * `main/ipc/register.ts` answers every invoke with `ok(data)` / `err(...)`, and
 * the renderer's own bridge unwraps that envelope before any page sees it. This
 * preload used to hand it over verbatim, so the workbench read `{ ok, data }`
 * where its pages expect the host payload: the project list stayed empty and a
 * created project never appeared in it. Same contract as `api.invoke`: payload
 * on success, thrown `error.message` on refusal.
 *
 * A host that answers with its own RACP result nests a second envelope; that one
 * is peeled too, and only that one — the IPC boundary adds one, the host may add
 * one, nothing adds a third.
 *
 * `knowledge.*` is the exception, and it is why the extra peel is a flag: those
 * methods answer `{ ok, summary, data }` on purpose (the shape the engine's own
 * routes returned) and the pages read `.data` off it. Peeling it would leave
 * them holding the bare payload and reading `undefined`, which is the same class
 * of bug this helper exists to prevent.
 */
function hostCall<T>(
  channel: string,
  method: string,
  params: Record<string, unknown>,
  options: { peelHostEnvelope?: boolean } = {},
): Promise<T> {
  const { peelHostEnvelope = true } = options;
  return (ipcRenderer.invoke(channel, { method, params }) as Promise<HostResult<T>>).then(
    (result) => {
      const payload = peel<T>(method, result);
      return peelHostEnvelope && isEnvelope(payload) ? peel<T>(method, payload) : payload;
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
    hostCall<unknown>(CHANNELS.call, method, params),
  /**
   * Write one AutoTest project.
   *
   * Same channel as `read`, allowed separately through the write keep-list
   * (`AUTOTEST_HOST_WRITE_METHODS`) — being allowed to read does not imply
   * being allowed to write. Without this bridge the page falls back to the
   * original `/api/...` write requests.
   */
  write: (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    hostCall<unknown>(CHANNELS.call, method, params),
  /**
   * Read or write the knowledge base of one AutoTest project.
   *
   * `params.projectId` is the project the page is looking at; the scope is not
   * the page's to choose — main rewrites it to `autotest` (ADR 0482), so this
   * exit reaches `<project>/data.db` and never the client's `pi.sqlite`. The
   * method names are checked against their own keep-list
   * (`AUTOTEST_HOST_KNOWLEDGE_METHODS`) on the main side. Answers keep their
   * `{ ok, summary, data }` shape, which is what the pages read. Without this
   * bridge the pages keep their `/api/projects/<id>/knowledge/...` calls.
   */
  knowledge: (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    hostCall<unknown>(CHANNELS.knowledge, method, params, { peelHostEnvelope: false }),
};

contextBridge.exposeInMainWorld("autotestHost", api);

export type AutotestPreloadApi = typeof api;
