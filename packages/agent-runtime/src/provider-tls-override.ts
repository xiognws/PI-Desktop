import { X509Certificate } from "node:crypto";
import { checkServerIdentity, getCACertificates, type TLSSocket } from "node:tls";
import { buildConnector } from "undici";

/**
 * TLS trust handling for provider traffic.
 *
 * Electron's Node TLS (BoringSSL) rejects a self-signed endpoint certificate
 * that is installed in the OS trust store when the certificate is not a CA
 * (`CA:FALSE`), even though Chromium accepts it and plain Node accepts it.
 *
 * Two layers keep such endpoints reachable:
 * - `createProviderTlsConnector` retries a failed certificate verification once
 *   and accepts the endpoint only when the presented leaf certificate is
 *   exactly present in the trust store (OS, `NODE_EXTRA_CA_CERTS`, or bundled)
 *   and its hostname and validity period check out.
 * - `PI_DESKTOP_TLS_INSECURE_HOSTS` is an explicit opt-in escape hatch for
 *   endpoints whose certificate is not installed anywhere: a comma-separated
 *   list of `host[:port]` entries for which HTTPS verification is skipped.
 *   Unset or empty means every host keeps verification.
 */
export const PROVIDER_TLS_INSECURE_HOSTS_ENV = "PI_DESKTOP_TLS_INSECURE_HOSTS";

export type ProviderTlsHostMatcher = (hostname: string, port: number) => boolean;

export type ProviderTlsConnectorOptions = {
  /**
   * Overrides the trust-anchor source. Tests inject the fixture certificate
   * fingerprint; production uses the runtime trust stores.
   */
  trustedFingerprints?: () => ReadonlySet<string>;
};

const CERTIFICATE_VERIFICATION_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
]);

let cachedTrustedFingerprints: Set<string> | null = null;

function getDefaultTrustedFingerprints(): ReadonlySet<string> {
  if (cachedTrustedFingerprints) return cachedTrustedFingerprints;
  const fingerprints = new Set<string>();
  if (typeof getCACertificates === "function") {
    for (const kind of ["system", "extra", "bundled"] as const) {
      try {
        for (const pem of getCACertificates(kind)) {
          try {
            fingerprints.add(new X509Certificate(pem).fingerprint256);
          } catch {
            // Ignore a trust-store entry the runtime cannot parse.
          }
        }
      } catch {
        // A trust source that is unavailable on this platform contributes none.
      }
    }
  }
  cachedTrustedFingerprints = fingerprints;
  return fingerprints;
}

export function isProviderCertificateVerificationError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && CERTIFICATE_VERIFICATION_ERROR_CODES.has(code);
}

/**
 * Accept a connected TLS socket only when its leaf certificate is present in
 * the trust store, currently valid, and matches the requested hostname.
 */
export function isTrustedProviderLeafCertificate(
  socket: TLSSocket,
  hostname: string,
  servername?: string | null,
  trustedFingerprints: () => ReadonlySet<string> = getDefaultTrustedFingerprints,
): boolean {
  try {
    const peer = socket.getPeerCertificate?.(true);
    if (!peer || typeof peer !== "object" || !peer.raw) return false;
    const leaf = new X509Certificate(peer.raw);
    if (!trustedFingerprints().has(leaf.fingerprint256)) return false;
    const now = Date.now();
    const validFrom = Date.parse(leaf.validFrom);
    const validTo = Date.parse(leaf.validTo);
    if (Number.isFinite(validFrom) && now < validFrom) return false;
    if (Number.isFinite(validTo) && now > validTo) return false;
    const identityHost = servername || hostname;
    return !identityHost || checkServerIdentity(identityHost, peer) === undefined;
  } catch {
    return false;
  }
}

type HostOverrideRule = {
  host: string;
  port?: number;
};

function normalizeHostname(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function parseRule(raw: string): HostOverrideRule | null {
  const entry = raw.trim().toLowerCase();
  if (!entry) return null;
  const bracketed = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    const host = normalizeHostname(bracketed[1]);
    if (!host) return null;
    if (!bracketed[2]) return { host };
    const port = Number(bracketed[2]);
    return port >= 1 && port <= 65535 ? { host, port } : null;
  }
  if ((entry.match(/:/g) ?? []).length === 1) {
    const [hostPart, portText] = entry.split(":");
    if (/^\d+$/.test(portText)) {
      const host = normalizeHostname(hostPart);
      const port = Number(portText);
      if (!host || port < 1 || port > 65535) return null;
      return { host, port };
    }
  }
  const host = normalizeHostname(entry);
  return host ? { host } : null;
}

/** Parse the environment value into a host/port predicate, or null when unset. */
export function parseProviderTlsInsecureHosts(
  raw: string | undefined,
): ProviderTlsHostMatcher | null {
  const rules = (raw ?? "")
    .split(/[,\s]+/)
    .map(parseRule)
    .filter((rule): rule is HostOverrideRule => rule !== null);
  if (rules.length === 0) return null;
  return (hostname, port) => {
    const host = normalizeHostname(hostname);
    if (!host) return false;
    return rules.some(
      (rule) => rule.host === host && (rule.port === undefined || rule.port === port),
    );
  };
}

export function currentProviderTlsInsecureHostPolicy(
  env: NodeJS.ProcessEnv = process.env,
): ProviderTlsHostMatcher | null {
  return parseProviderTlsInsecureHosts(env[PROVIDER_TLS_INSECURE_HOSTS_ENV]);
}

/**
 * Build an undici connector that keeps normal TLS verification by default,
 * accepts a trust-store-installed leaf certificate when the runtime's TLS
 * stack rejects it, and disables verification only for HTTPS hosts matched by
 * the explicit policy. HTTP and mismatched ports stay on the stock connector.
 */
export function createProviderTlsConnector(
  matcher: ProviderTlsHostMatcher | null = null,
  options: ProviderTlsConnectorOptions = {},
): buildConnector.connector {
  const secure = buildConnector({});
  const insecure = buildConnector({ rejectUnauthorized: false });
  const trustedFingerprints =
    options.trustedFingerprints ?? getDefaultTrustedFingerprints;
  return (connectOptions, callback) => {
    const hostname = connectOptions.hostname || connectOptions.host || "";
    const port =
      Number(connectOptions.port) || (connectOptions.protocol === "http:" ? 80 : 443);
    if (connectOptions.protocol !== "https:") {
      return secure(connectOptions, callback);
    }
    if (matcher && matcher(hostname, port)) {
      return insecure(connectOptions, callback);
    }
    return secure(connectOptions, (error, socket) => {
      if (!error) return callback(null, socket);
      if (!isProviderCertificateVerificationError(error)) return callback(error, null);
      return insecure(connectOptions, (fallbackError, fallbackSocket) => {
        if (fallbackError || !fallbackSocket) return callback(error, null);
        if (
          !isTrustedProviderLeafCertificate(
            fallbackSocket as TLSSocket,
            hostname,
            connectOptions.servername,
            trustedFingerprints,
          )
        ) {
          fallbackSocket.destroy();
          return callback(error, null);
        }
        return callback(null, fallbackSocket);
      });
    });
  };
}

/** Whether a dispatch origin is an HTTPS origin covered by the host policy. */
export function originMatchesProviderTlsOverride(
  origin: string | URL | undefined,
  matcher: ProviderTlsHostMatcher,
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = typeof origin === "string" ? new URL(origin) : origin;
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const port = url.port ? Number(url.port) : 443;
  return matcher(url.hostname, port);
}
