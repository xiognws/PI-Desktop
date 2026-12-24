import {
  parseProxyDecision,
  type ProxyRouteInfo,
} from "@pi-desktop/shared";

/**
 * Which route a request to a given URL would actually take, resolved through
 * Chromium's own decision engine (`session.defaultSession.resolveProxy`)
 * instead of re-deriving it from the app's proxy settings.
 *
 * Two providers of that decision exist and must not be mixed: the app's own
 * `resolveEffectiveProxy` (used to configure the session) and Chromium
 * (used to route the bytes). In `mode: "system"` Chromium reads the OS proxy,
 * which the app's bypass list does not apply to, so only Chromium knows
 * whether a given provider URL really left through a proxy. Reading the
 * settings would create a second source of truth that can disagree with the
 * transport — and an error that blames the proxy when it did not touch one
 * is worse than no hint at all.
 *
 * This module deliberately does not import `electron`: the resolver is
 * injected by the caller so the failure semantics stay unit-testable.
 */

/** Resolves one URL to a Chromium decision string (`DIRECT`, `PROXY h:port`, …). */
export type ProxyResolver = (targetUrl: string) => Promise<string>;

/**
 * Time budget for the route lookup that annotates a failure. It is a footnote:
 * exceeding it must not delay the error the user is already waiting for.
 */
export const PROXY_DECISION_TIMEOUT_MS = 500;

/**
 * The resolver the app really uses: Chromium's default session.
 *
 * Electron is loaded lazily here on purpose. Its npm entry is a CommonJS stub
 * without named exports, so a static `import { session } from "electron"` makes
 * every module that imports it unloadable in a plain Node test process — and
 * this seam is exactly the one the unit tests load.
 */
export const chromiumProxyResolver: ProxyResolver = async (targetUrl) => {
  const { session } = await import("electron");
  return session.defaultSession.resolveProxy(targetUrl);
};

/**
 * Resolve the route for `url`. Never throws and never rejects: when the
 * lookup is unavailable, fails, or overruns its budget the route is
 * `unknown`, which callers render as no hint.
 */
export async function resolveProxyDecision(
  url: string,
  resolveProxy: ProxyResolver,
  timeoutMs: number = PROXY_DECISION_TIMEOUT_MS,
): Promise<ProxyRouteInfo> {
  const unknown: ProxyRouteInfo = { mode: "unknown" };
  if (!url.trim()) return unknown;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("proxy decision timed out")), timeoutMs);
      resolveProxy(url).then(resolve, reject);
    });
    return parseProxyDecision(decision);
  } catch {
    return unknown;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Route label for a provider request that just failed.
 * Returns `undefined` when there is nothing worth telling the user: an
 * unroutable URL, a direct connection, or an unknown decision.
 */
export async function proxyRouteForFailure(
  url: string,
  resolveProxy: ProxyResolver,
  timeoutMs?: number,
): Promise<ProxyRouteInfo | undefined> {
  const route = await resolveProxyDecision(url, resolveProxy, timeoutMs);
  return route.mode === "proxy" ? route : undefined;
}
