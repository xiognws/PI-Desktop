/**
 * The AutoTest workbench pages, served by the host instead of the engine.
 *
 * Until ADR 0413's executor split lands, the workbench is still a bundle of
 * static files plus `/api/…` calls. The bundle used to be served by
 * `pi-autotest` over its loopback port, which forced the page's origin, its
 * `fetch('/api/…')`, and its routing to all live on that port. Here the host
 * owns the origin instead: `autotest://app/…` hands back the same files from
 * disk, and every `/api/` request is forwarded by this process to the engine on
 * loopback. The page keeps its same-origin calls — only who answers changed.
 *
 * There is no new listener and no new process: the scheme is answered in-process
 * on Electron's protocol registry, and the forward is one outbound `fetch`.
 * Nothing here imports Electron, so `node --test` drives the whole handler with
 * a fake upstream and a temporary directory.
 */

import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

export const AUTOTEST_UI_SCHEME = "autotest";
export const AUTOTEST_UI_HOST = "app";
export const AUTOTEST_UI_URL = `autotest://${AUTOTEST_UI_HOST}/`;

/**
 * `standard` gives the pages an origin so history.pushState and relative asset
 * URLs behave like an http origin; `secure` keeps the page out of mixed-content
 * rules; `supportFetchAPI` lets its own `fetch()` hit the scheme. `corsEnabled`
 * stays off and no response carries CORS headers, so no other renderer context
 * can read these bytes — only the page loaded from the scheme itself.
 */
export const AUTOTEST_UI_SCHEME_PRIVILEGES = {
  scheme: AUTOTEST_UI_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    stream: true,
  },
} as const;

/** True for `autotest://app/…` and nothing else on that scheme. */
export function isAutotestUiUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === `${AUTOTEST_UI_SCHEME}:` && url.host === AUTOTEST_UI_HOST;
  } catch {
    return false;
  }
}

export type UiAssetResolution =
  | { kind: "file"; file: string }
  | { kind: "index" }
  | { kind: "missing" };

/**
 * Map a request path onto a file under the UI root.
 *
 * The Vue router owns the URL space (`/project/<id>/pipeline`), so a path with
 * no extension is a route and gets `index.html`. A path with an extension is a
 * file: missing means 404, never the SPA fallback — otherwise a renamed asset
 * loads HTML as JavaScript and the page fails with a syntax error instead of a
 * 404. Dots, `..` and backslashes are refused outright, before any join, so no
 * path can reach outside the root even if a newer router ever produces one.
 */
export function resolveUiAsset(rootDir: string, rawPath: string): UiAssetResolution {
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    return { kind: "missing" };
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return { kind: "missing" };
  const segments = pathname.split("/");
  if (segments.some((segment) => segment === ".." || segment === ".")) return { kind: "missing" };
  if (pathname === "/" || pathname === "") return { kind: "index" };
  const root = resolve(rootDir);
  const file = resolve(root, `.${pathname}`);
  if (file !== root && !file.startsWith(`${root}${sep}`)) return { kind: "missing" };
  try {
    if (existsSync(file) && statSync(file).isFile()) return { kind: "file", file };
  } catch {
    return { kind: "missing" };
  }
  const last = segments[segments.length - 1] ?? "";
  return /\.[A-Za-z0-9]+$/.test(last) ? { kind: "missing" } : { kind: "index" };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export function mimeForFile(file: string): string {
  const match = /\.[A-Za-z0-9]+$/.exec(file);
  return (match && MIME_BY_EXTENSION[match[0].toLowerCase()]) || "application/octet-stream";
}

export type UiRequestHandlerDeps = {
  /** Directory holding `index.html`; null while the bundle cannot be located. */
  resolveRoot: () => string | null;
  readFileImpl?: (file: string) => Promise<Uint8Array<ArrayBuffer>>;
  log?: (message: string) => void;
};

const NO_STORE = "no-cache";
const IMMUTABLE = "public, max-age=31536000, immutable";

/**
 * One handler for the whole scheme: `/api/…` is refused (the page uses host
 * IPC now), everything else is a page or an asset from the bundle.
 */
export function createUiRequestHandler(deps: UiRequestHandlerDeps) {
  // Copied into a fresh Uint8Array: `readFile` hands back a Buffer whose backing
  // store the DOM `BodyInit` type does not accept.
  const readFileImpl =
    deps.readFileImpl ?? (async (file: string) => new Uint8Array(await readFile(file)));

  async function serveStatic(pathname: string): Promise<Response> {
    const root = deps.resolveRoot();
    if (!root) {
      return new Response("workbench bundle not found", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    const resolution = resolveUiAsset(root, pathname);
    if (resolution.kind === "missing") {
      return new Response("not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    const file = resolution.kind === "file" ? resolution.file : resolve(root, "index.html");
    try {
      const bytes = await readFileImpl(file);
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": mimeForFile(file),
          "cache-control": pathname.startsWith("/assets/") && resolution.kind === "file" ? IMMUTABLE : NO_STORE,
        },
      });
    } catch (error) {
      deps.log?.(`could not read ${file}: ${String(error)}`);
      return new Response("not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
  }

  return async function handle(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (!isAutotestUiUrl(request.url)) {
      return new Response("not found", { status: 404 });
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      // ADR 0413 step D6: there is no resident engine to forward to. The page
      // talks to host-core IPC; leaving the route as a 410 makes a missed call
      // loud instead of silently returning stale dev-server data.
      return new Response(JSON.stringify({ error: "the workbench talks to the host process" }), {
        status: 410,
        headers: { "content-type": "application/json; charset=utf-8" },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed", {
        status: 405,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return serveStatic(url.pathname);
  };
}
