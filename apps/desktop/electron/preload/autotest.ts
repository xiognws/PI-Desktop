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
    ipcRenderer.invoke(CHANNELS.call, { method, params }) as Promise<unknown>,
  /**
   * Write one AutoTest project.
   *
   * Same channel as `read`, allowed separately through the write keep-list
   * (`AUTOTEST_HOST_WRITE_METHODS`) — being allowed to read does not imply
   * being allowed to write. Without this bridge the page falls back to the
   * original `/api/...` write requests.
   */
  write: (method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    ipcRenderer.invoke(CHANNELS.call, { method, params }) as Promise<unknown>,
};

contextBridge.exposeInMainWorld("autotestHost", api);

export type AutotestPreloadApi = typeof api;
