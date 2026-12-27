/**
 * Host reads for the workbench pages (ADR 0413 step B).
 *
 * In the desktop shell the workbench window's preload exposes
 * `window.autotestHost.read(method, params)` — the same keep-listed
 * `autotestCall` channel the client-drawn pages use. When the page is served
 * without that bridge (the engine's own HTTP server, a browser walkthrough),
 * `hostRead` answers null and the caller keeps its `/api/...` fetch, so the same
 * build works both ways.
 *
 * A host read and the matching `/api/...` route return the same JSON: the host
 * reads the same tables with the engine's field names.
 *
 * `hostWrite` follows the same rule for the write side (ADR 0413 step D): the
 * shell's `window.autotestHost.write` rides the same `autotestCall` channel but
 * main lets it through on a separate write keep-list, so a page calling
 * `hostWrite` for a method that is not on that list gets a refusal rather than
 * a silent success. No bridge -> `null` -> the page keeps its `fetch`.
 */

type HostBridge = {
  read?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  write?: (method: string, params: Record<string, unknown>) => Promise<unknown>
  knowledge?: (method: string, params: Record<string, unknown>) => Promise<unknown>
}

/** `null` when no bridge is present, so the caller falls back to its route. */
export function hostRead<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> | null {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  if (!host || typeof host.read !== 'function') return null
  return host.read(method, params) as Promise<T>
}

/**
 * A knowledge read (`knowledge.*` method) through the same bridge. `null` when
 * the bridge is absent, so the page keeps its `/api/projects/.../knowledge/...`
 * fetch. The host already answers `knowledge.documents.list`,
 * `knowledge.documents.stats` and `knowledge.records.search` with the engine
 * routes' envelopes.
 */
export function knowledgeRead<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> | null {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  if (!host || typeof host.knowledge !== 'function') return null
  return host.knowledge(method, params) as Promise<T>
}

/** `null` when no bridge is present, so the caller falls back to its route. */
export function hostWrite<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> | null {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  if (!host || typeof host.write !== 'function') return null
  return host.write(method, params) as Promise<T>
}

/**
 * A knowledge write (`knowledge.*` method) through the same bridge. `null` when
 * the bridge is absent, so the page keeps its `/api/projects/.../knowledge/...`
 * write. The `knowledgeCall` handler is prefix-guarded on the main side
 * (nothing outside `knowledge.`), which is the whole surface for this exit.
 */
export function knowledgeWrite<T>(
  method: string,
  params: Record<string, unknown> = {},
): Promise<T> | null {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  if (!host || typeof host.knowledge !== 'function') return null
  return host.knowledge(method, params) as Promise<T>
}

/**
 * Whether the shell's write bridge is present. A caller that has to prepare a
 * payload differently for the host (a requirement upload reads its file as
 * base64 only when the bridge exists) asks this first instead of calling
 * `hostWrite` with placeholder params.
 */
export function hasHostWrite(): boolean {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  return !!host && typeof host.write === 'function'
}

/**
 * One write call site with its route kept as the fallback: the host write when
 * the bridge is present, the given fetch otherwise. The fallback throws on a
 * non-ok response, so callers catch one error shape on both paths.
 */
export function hostWriteOr<T>(
  method: string,
  params: Record<string, unknown>,
  fallback: () => Promise<T>,
): Promise<T> {
  const call = hostWrite<T>(method, params)
  return call ?? fallback()
}

/**
 * Whether any host exit is present: the page runs inside the desktop shell and
 * the host process is the backend. Pages that used to poll `/api/health` or
 * offer a backend restart ask this first — in the shell there is no remote
 * service to guard, and after ADR 0413 step D6 there is no `/api/` forward.
 */
export function hasHostBridge(): boolean {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  return !!host && (typeof host.read === 'function' || typeof host.write === 'function')
}

/** Whether the shell's knowledge bridge is present (reads and writes). */
export function hasKnowledgeBridge(): boolean {
  const host = (globalThis as { autotestHost?: HostBridge }).autotestHost
  return !!host && typeof host.knowledge === 'function'
}

/**
 * A file's bytes as base64 (no data-URL prefix). The IPC write channels carry
 * JSON, so an upload sends the content this way and the host decodes it.
 */
export function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.readAsDataURL(file)
  })
}
