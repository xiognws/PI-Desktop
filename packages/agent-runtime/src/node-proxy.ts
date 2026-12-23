/**
 * Apply the user proxy to Node's global fetch (undici).
 *
 * Electron main uses Chromium `net.fetch` instead. The sidecar has no
 * Chromium session, so LLM provider calls go through this dispatcher.
 * HTTP(S) proxies use undici `ProxyAgent`; SOCKS5 uses a CONNECT tunnel
 * plus the same undici `fetch` so the dispatcher and fetch implementation
 * stay on one package (OpenAI's undici mismatch warning).
 */
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { socks5Connect } from "./socks5.js";
import {
  createProviderTlsConnector,
  currentProviderTlsInsecureHostPolicy,
  isProviderCertificateVerificationError,
  isTrustedProviderLeafCertificate,
  originMatchesProviderTlsOverride,
  type ProviderTlsHostMatcher,
} from "./provider-tls-override.js";
import {
  applyProxyEnvAssignments,
  effectiveProxyBypass,
  parseProxyUrl,
  proxyEnvAssignments,
  type NetworkProxySettings,
  type ParsedProxyUrl,
} from "@pi-desktop/shared";
import {
  Agent,
  EnvHttpProxyAgent,
  ProxyAgent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  setGlobalDispatcher,
  type Dispatcher,
  type buildConnector,
} from "undici";

/**
 * Whether Node built its own fetch transport on the environment proxy. Node
 * reads `NODE_USE_ENV_PROXY` once, at startup, and installs an
 * `EnvHttpProxyAgent`; replacing the global dispatcher (which this module does
 * for a custom proxy) therefore has to remember that choice, or a later
 * transport rebuild would silently drop proxy routing.
 */
const envProxyAtStartup = process.env.NODE_USE_ENV_PROXY === "1";

/**
 * A transport rebuild swaps a dispatcher every session's provider traffic
 * shares. Closing idle sockets is cheap, but churning the pool while a network
 * is down for minutes would make every other session pay a fresh TCP/TLS
 * handshake on its next request, so rebuilds are rate limited.
 */
export const PROVIDER_TRANSPORT_REBUILD_MIN_INTERVAL_MS = 30_000;

let originalFetch: typeof fetch | null = null;
let installed = false;
let activeDispatcher: Dispatcher | null = null;
/** Nested agents (bypass routes, insecure proxy) closed together with the top dispatcher. */
let activeAuxDispatchers: Dispatcher[] = [];

/** Route the sidecar's provider traffic takes, for failure diagnostics. */
export type NodeTransportRoute =
  | "direct"
  | "environment-proxy"
  | "system-proxy"
  | "http-proxy"
  | "socks5-proxy";

/** Settings behind the installed pair, so a rebuild reproduces exactly them. */
let activeCustomSettings: NetworkProxySettings | null = null;
let activeSystemProxyRelayUrl: string | null = null;
/** Negative infinity: a process that has never rebuilt is never throttled. */
let lastTransportRebuildAt = Number.NEGATIVE_INFINITY;

function defaultRoute(): NodeTransportRoute {
  return envProxyAtStartup ? "environment-proxy" : "direct";
}

function routeForSettings(settings: NetworkProxySettings): NodeTransportRoute {
  if (settings.mode !== "custom") return defaultRoute();
  return /^socks/i.test(settings.url ?? "") ? "socks5-proxy" : "http-proxy";
}

/**
 * Route the next provider request takes. Reported as `networkRoute` on a
 * transport failure, because "the provider is down" and "the tunnel died" look
 * identical in an errno (issue #234).
 */
export function activeNodeTransportRoute(): NodeTransportRoute {
  if (activeCustomSettings) return routeForSettings(activeCustomSettings);
  return activeSystemProxyRelayUrl ? "system-proxy" : defaultRoute();
}

function ensurePatched(): void {
  if (installed) return;
  installed = true;
  originalFetch = globalThis.fetch;
}

type DefaultDispatchers = {
  dispatcher: Dispatcher;
  aux: Dispatcher[];
};

function directDispatcher(matcher: ProviderTlsHostMatcher | null): Dispatcher {
  return new Agent({ connect: createProviderTlsConnector(matcher) });
}

/**
 * The dispatcher Node would install by itself. A rebuild must reproduce it, not
 * fall back to a direct connection while the process runs on an env proxy.
 * A host-scoped TLS override wraps only matching HTTPS origins; the env-proxy
 * path routes those origins to an equivalent agent with an insecure
 * `requestTls` while every other origin keeps the verifying connector.
 */
function defaultDispatchers(
  matcher: ProviderTlsHostMatcher | null = currentProviderTlsInsecureHostPolicy(),
): DefaultDispatchers {
  if (!envProxyAtStartup) return { dispatcher: directDispatcher(matcher), aux: [] };
  if (!matcher) {
    return {
      dispatcher: new EnvHttpProxyAgent({ connect: createProviderTlsConnector(null) }),
      aux: [],
    };
  }
  const scopedConnect = createProviderTlsConnector(matcher);
  const secure = new EnvHttpProxyAgent({ connect: scopedConnect });
  const insecure = new EnvHttpProxyAgent({
    connect: scopedConnect,
    requestTls: { rejectUnauthorized: false },
  });
  return {
    dispatcher: secure.compose(
      (next) => (options, handler) =>
        originMatchesProviderTlsOverride(options.origin, matcher)
          ? insecure.dispatch(options, handler)
          : next(options, handler),
    ),
    aux: [insecure],
  };
}

function closeActiveDispatchers(): void {
  const dispatchers = [activeDispatcher, ...activeAuxDispatchers];
  activeDispatcher = null;
  activeAuxDispatchers = [];
  for (const dispatcher of dispatchers) closeDispatcher(dispatcher);
}

function restoreDefault(): void {
  closeActiveDispatchers();
  activeCustomSettings = null;
  activeSystemProxyRelayUrl = null;
  // Always install the provider-aware default dispatcher so trust-store leaf
  // support applies even when no explicit host override is configured.
  const built = defaultDispatchers(currentProviderTlsInsecureHostPolicy());
  activeDispatcher = built.dispatcher;
  activeAuxDispatchers = built.aux;
  setGlobalDispatcher(built.dispatcher);
  if (originalFetch) globalThis.fetch = originalFetch;
}

/**
 * Install the provider-aware default TLS dispatcher before provider traffic
 * starts. Returns whether the environment named an explicit insecure host.
 */
export function applyProviderTlsHostOverrides(): boolean {
  ensurePatched();
  const matcher = currentProviderTlsInsecureHostPolicy();
  // A boot proxy already built its dispatchers with the same policy; do not
  // replace that route with a direct one.
  if (activeCustomSettings || activeSystemProxyRelayUrl) return matcher !== null;
  const built = defaultDispatchers(matcher);
  const previous = [activeDispatcher, ...activeAuxDispatchers];
  activeDispatcher = built.dispatcher;
  activeAuxDispatchers = built.aux;
  setGlobalDispatcher(built.dispatcher);
  for (const dispatcher of previous) closeDispatcher(dispatcher);
  return matcher !== null;
}

export function applyNodeNetworkProxy(
  settings: NetworkProxySettings,
  env: Record<string, string | undefined> = process.env,
  systemProxyRelayUrl?: string,
): void {
  ensurePatched();
  applyProxyEnvAssignments(proxyEnvAssignments(settings), env);
  if (settings.mode !== "custom") {
    activeSystemProxyRelayUrl = null;
    if (settings.mode === "system" && systemProxyRelayUrl) {
      const built = createSystemProxyDispatcher(systemProxyRelayUrl);
      if (built) {
        installCustomProxyDispatchers(built);
        activeCustomSettings = null;
        activeSystemProxyRelayUrl = systemProxyRelayUrl;
        return;
      }
    }
    restoreDefault();
    return;
  }
  activeSystemProxyRelayUrl = null;
  const built = createCustomProxyDispatchers(settings);
  if (!built) {
    restoreDefault();
    return;
  }
  installCustomProxyDispatchers(built);
  activeCustomSettings = settings;
}

type CustomProxyDispatchers = {
  dispatcher: Dispatcher;
  aux: Dispatcher[];
  route: NodeTransportRoute;
};

/** Build the proxied dispatcher pair for one custom-proxy configuration. */
function createCustomProxyDispatchers(
  settings: NetworkProxySettings,
): CustomProxyDispatchers | null {
  const parsed = parseProxyUrl(settings.url ?? "");
  if (!parsed.ok) return null;
  const matcher = currentProviderTlsInsecureHostPolicy();
  const direct = directDispatcher(matcher);
  const bypass = proxyBypassMatcher(effectiveProxyBypass(settings));
  const aux: Dispatcher[] = [direct];
  let proxied: Dispatcher;
  let insecureProxied: Dispatcher | null = null;
  if (parsed.value.isSocks) {
    proxied = new Agent({ connect: socksConnector(parsed.value, matcher) });
  } else if (matcher) {
    proxied = new ProxyAgent(parsed.value.href);
    insecureProxied = new ProxyAgent({
      uri: parsed.value.href,
      requestTls: { rejectUnauthorized: false },
    });
    aux.push(insecureProxied);
  } else {
    proxied = new ProxyAgent(parsed.value.href);
  }
  const hostOverrideProxy = insecureProxied;
  // Origins on the bypass list go to the plain agent, everything else through
  // the proxy. Same list Electron main hands Chromium as `proxyBypassRules`.
  // Listed TLS-override origins use the proxied agent whose target TLS does
  // not verify; all other origins keep the verifying proxy agent.
  const dispatcher = proxied.compose(
    (next) => (options, handler) => {
      if (originIsBypassed(options.origin, bypass)) {
        return direct.dispatch(options, handler);
      }
      if (
        hostOverrideProxy &&
        matcher &&
        originMatchesProviderTlsOverride(options.origin, matcher)
      ) {
        return hostOverrideProxy.dispatch(options, handler);
      }
      return next(options, handler);
    },
  );
  return {
    dispatcher,
    aux,
    route: parsed.value.isSocks ? "socks5-proxy" : "http-proxy",
  };
}

/** Build an authenticated SOCKS dispatcher backed by Electron's system/PAC resolver. */
function createSystemProxyDispatcher(
  relayUrl: string,
): CustomProxyDispatchers | null {
  const parsed = parseProxyUrl(relayUrl);
  if (!parsed.ok || !parsed.value.isSocks) return null;
  const matcher = currentProviderTlsInsecureHostPolicy();
  const dispatcher: Dispatcher = new Agent({
    connect: socksConnector(parsed.value, matcher),
  });
  return {
    dispatcher,
    aux: [directDispatcher(matcher)],
    route: "system-proxy",
  };
}

/**
 * Install a freshly built pair and retire the previous one.
 *
 * Order matters: the new dispatcher becomes global before the old one is
 * closed, so no request can be dispatched into a dispatcher that is already
 * closing. `close()` is graceful — undici lets the requests already in flight
 * finish on their own sockets and only then tears the pool down — so a rebuild
 * triggered by one failing session can never abort another session's request.
 * The old pair is released by its owner here, which is why this module keeps the
 * reference: nothing else is left holding those sockets.
 */
function installCustomProxyDispatchers(built: CustomProxyDispatchers): void {
  const previous = [activeDispatcher, ...activeAuxDispatchers];
  activeDispatcher = built.dispatcher;
  activeAuxDispatchers = built.aux;
  setGlobalDispatcher(built.dispatcher);
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  for (const dispatcher of previous) closeDispatcher(dispatcher);
}

/**
 * Close one replaced dispatcher. A rejection means a socket failed to close: it
 * must stay visible without rejecting an unawaited promise.
 */
function closeDispatcher(dispatcher: Dispatcher | null): void {
  if (!dispatcher || typeof dispatcher.close !== "function") return;
  void dispatcher.close().catch((error: unknown) => {
    process.stderr.write(
      `[agent-runtime] provider transport close failed: ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  });
}

export type TransportRebuildResult = {
  /** False when the process-wide throttle skipped this rebuild. */
  rebuilt: boolean;
  route: NodeTransportRoute;
};

/**
 * Rebuild the shared transport after the same origin failed repeatedly without
 * ever answering (issue #234).
 *
 * undici keeps its sockets in one pool per dispatcher, and a socket that died
 * without the pool noticing is not retired by the failure itself, so a replay
 * can fail the same way ten times. Closing the pool is the public way to
 * invalidate it; `createProviderTransportHealth` in
 * `provider-transport-recovery.ts` owns the question of when that is justified.
 * Returns whether a rebuild happened, so the caller can record it.
 */
export function rebuildNodeNetworkTransport(
  now = Date.now(),
): TransportRebuildResult {
  ensurePatched();
  const route = activeNodeTransportRoute();
  if (now - lastTransportRebuildAt < PROVIDER_TRANSPORT_REBUILD_MIN_INTERVAL_MS) {
    return { rebuilt: false, route };
  }
  lastTransportRebuildAt = now;
  const customSettings = activeCustomSettings;
  const rebuilt = customSettings
    ? createCustomProxyDispatchers(customSettings)
    : activeSystemProxyRelayUrl
      ? createSystemProxyDispatcher(activeSystemProxyRelayUrl)
      : null;
  if (rebuilt) {
    installCustomProxyDispatchers(rebuilt);
    return { rebuilt: true, route: rebuilt.route };
  }

  const previous = getGlobalDispatcher();
  const fresh = defaultDispatchers();
  const previousOwned = [activeDispatcher, ...activeAuxDispatchers].filter(
    (dispatcher): dispatcher is Dispatcher =>
      dispatcher !== null && dispatcher !== previous,
  );
  activeDispatcher = fresh.dispatcher;
  activeAuxDispatchers = fresh.aux;
  setGlobalDispatcher(fresh.dispatcher);
  closeDispatcher(previous);
  for (const dispatcher of previousOwned) closeDispatcher(dispatcher);
  return { rebuilt: true, route };
}

export type ProxyBypassMatcher = (hostname: string, port: number) => boolean;

function originIsBypassed(
  origin: string | URL | undefined,
  bypass: ProxyBypassMatcher,
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = typeof origin === "string" ? new URL(origin) : origin;
  } catch {
    return false;
  }
  const port = url.port
    ? Number(url.port)
    : url.protocol === "https:" || url.protocol === "wss:"
      ? 443
      : 80;
  return bypass(url.hostname, port);
}

function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function ipv4ToInt(host: string): number | null {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  let value = 0;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(match[i]);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = ipv4ToInt(host);
  return ipv4 !== null && ipv4 >>> 24 === 127;
}

type BypassRule = (hostname: string, port: number) => boolean;

/**
 * One rule from a Chromium-style bypass list: `host`, `.suffix`, `*.suffix`,
 * `*suffix`, `host:port`, an IP literal, an IPv4 CIDR block, or `<local>`.
 * A bare hostname also covers its subdomains, matching the `NO_PROXY`
 * convention the same list is exported under for child processes.
 */
function parseBypassRule(raw: string): BypassRule | null {
  const entry = raw.trim().toLowerCase();
  if (!entry) return null;
  if (entry === "<local>") {
    // Simple hostnames (no dot) plus loopback; IPv6 literals have no dot
    // either but are addresses, not local names.
    return (hostname) =>
      (!hostname.includes(".") && !hostname.includes(":")) ||
      isLoopbackHost(hostname);
  }
  let hostPart = entry;
  let port: number | undefined;
  const bracketed = entry.match(/^(\[[^\]]+\])(?::(\d+))?$/);
  if (bracketed) {
    hostPart = bracketed[1];
    if (bracketed[2]) port = Number(bracketed[2]);
  } else if ((entry.match(/:/g) ?? []).length === 1) {
    const [host, portText] = entry.split(":");
    if (portText && /^\d+$/.test(portText)) {
      hostPart = host;
      port = Number(portText);
    }
  }
  const portMatches = (candidate: number) => port === undefined || port === candidate;
  const cidr = hostPart.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (cidr) {
    const network = ipv4ToInt(cidr[1]);
    const bits = Number(cidr[2]);
    if (network === null || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (hostname, candidatePort) => {
      const address = ipv4ToInt(hostname);
      return (
        address !== null &&
        ((address & mask) >>> 0) === ((network & mask) >>> 0) &&
        portMatches(candidatePort)
      );
    };
  }
  let host = normalizeHost(hostPart);
  let wildcard = false;
  while (host.startsWith("*")) {
    wildcard = true;
    host = host.slice(1);
  }
  const suffixOnly = host.startsWith(".");
  host = host.replace(/^\.+/, "");
  if (!host) return null;
  if (wildcard && !suffixOnly) {
    // `*foo.com`: any host ending in the text, including `foo.com` itself.
    return (hostname, candidatePort) =>
      hostname.endsWith(host) && portMatches(candidatePort);
  }
  return (hostname, candidatePort) =>
    (hostname === host || hostname.endsWith(`.${host}`)) &&
    portMatches(candidatePort);
}

/** Compile a comma-separated bypass list into a host/port predicate. */
export function proxyBypassMatcher(bypass: string): ProxyBypassMatcher {
  const rules = bypass
    .split(",")
    .map((entry) => parseBypassRule(entry))
    .filter((rule): rule is BypassRule => rule !== null);
  return (hostname, port) => {
    const host = normalizeHost(hostname);
    if (!host) return false;
    return rules.some((rule) => rule(host, port));
  };
}

function socksConnector(
  proxy: ParsedProxyUrl,
  matcher?: ProviderTlsHostMatcher | null,
): buildConnector.connector {
  return (options, callback) => {
    const hostname = options.hostname || options.host || "";
    const port = Number(options.port) || (options.protocol === "http:" ? 80 : 443);
    const servername = options.servername || hostname;
    if (options.protocol !== "https:") {
      void socks5Connect(proxy, hostname, port).then(
        (socket) => callback(null, socket),
        (error: Error) => callback(error, null),
      );
      return;
    }
    const openTls = (rejectUnauthorized: boolean): Promise<TLSSocket> =>
      socks5Connect(proxy, hostname, port).then(
        (socket) =>
          new Promise<TLSSocket>((resolve, reject) => {
            const tlsSocket = tlsConnect({
              socket,
              host: hostname,
              servername,
              ALPNProtocols: ["http/1.1"],
              ...(rejectUnauthorized ? {} : { rejectUnauthorized: false }),
            });
            const onError = (error: Error) => {
              tlsSocket.removeListener("secureConnect", onConnect);
              tlsSocket.destroy();
              reject(error);
            };
            const onConnect = () => {
              tlsSocket.removeListener("error", onError);
              resolve(tlsSocket);
            };
            tlsSocket.once("secureConnect", onConnect);
            tlsSocket.once("error", onError);
          }),
      );
    if (matcher && matcher(hostname, port)) {
      openTls(false).then(
        (tlsSocket) => callback(null, tlsSocket),
        (error: Error) => callback(error, null),
      );
      return;
    }
    openTls(true).then(
      (tlsSocket) => callback(null, tlsSocket),
      (error: Error) => {
        if (!isProviderCertificateVerificationError(error)) {
          callback(error, null);
          return;
        }
        openTls(false).then(
          (fallbackSocket) => {
            if (
              !isTrustedProviderLeafCertificate(
                fallbackSocket,
                hostname,
                servername,
              )
            ) {
              fallbackSocket.destroy();
              callback(error, null);
              return;
            }
            callback(null, fallbackSocket);
          },
          () => callback(error, null),
        );
      },
    );
  };
}
