import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import { fileURLToPath } from "node:url";
import { Agent, fetch as undiciFetch } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProviderTlsConnector,
  originMatchesProviderTlsOverride,
  parseProviderTlsInsecureHosts,
} from "./provider-tls-override.js";

const fixtureUrl = (name: string): string =>
  fileURLToPath(new URL(`../../../scripts/e2e/fixtures/certificates/${name}`, import.meta.url));

async function startSelfSignedServer(): Promise<{ server: Server; port: number }> {
  const server = createHttpsServer(
    {
      key: readFileSync(fixtureUrl("localhost-key.pem")),
      cert: readFileSync(fixtureUrl("localhost-cert.pem")),
    },
    (_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test server did not expose a TCP address");
  }
  return { server, port: address.port };
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("parseProviderTlsInsecureHosts", () => {
  it("returns null when unset or blank", () => {
    expect(parseProviderTlsInsecureHosts(undefined)).toBeNull();
    expect(parseProviderTlsInsecureHosts("")).toBeNull();
    expect(parseProviderTlsInsecureHosts(" , \t ")).toBeNull();
  });

  it("matches exact hosts case-insensitively and ignores surrounding punctuation", () => {
    const matches = parseProviderTlsInsecureHosts("124.220.182.180, Provider.Example.COM. ");
    expect(matches).not.toBeNull();
    expect(matches!("124.220.182.180", 443)).toBe(true);
    expect(matches!("124.220.182.180", 8443)).toBe(true);
    expect(matches!("provider.example.com", 443)).toBe(true);
    expect(matches!("PROVIDER.EXAMPLE.COM.", 443)).toBe(true);
    expect(matches!("sub.provider.example.com", 443)).toBe(false);
    expect(matches!("other.example.com", 443)).toBe(false);
    expect(matches!("", 443)).toBe(false);
  });

  it("honours host:port entries and IPv6 brackets without accepting wildcards", () => {
    const matches = parseProviderTlsInsecureHosts("gateway.example:8443,[fd00::1]:9443,[fd00::2]");
    expect(matches).not.toBeNull();
    expect(matches!("gateway.example", 8443)).toBe(true);
    expect(matches!("gateway.example", 443)).toBe(false);
    expect(matches!("fd00::1", 9443)).toBe(true);
    expect(matches!("fd00::1", 443)).toBe(false);
    expect(matches!("fd00::2", 443)).toBe(true);
    expect(matches!("*.example.com", 443)).toBe(false);
  });
});

describe("originMatchesProviderTlsOverride", () => {
  it("matches only HTTPS origins covered by the host policy", () => {
    const matches = parseProviderTlsInsecureHosts("gateway.example:8443,other.example")!;
    expect(originMatchesProviderTlsOverride("https://gateway.example:8443/v1", matches)).toBe(true);
    expect(originMatchesProviderTlsOverride("https://gateway.example/v1", matches)).toBe(false);
    expect(originMatchesProviderTlsOverride("https://other.example/v1", matches)).toBe(true);
    expect(originMatchesProviderTlsOverride("http://other.example/v1", matches)).toBe(false);
    expect(originMatchesProviderTlsOverride("not a url", matches)).toBe(false);
    expect(originMatchesProviderTlsOverride(undefined, matches)).toBe(false);
  });
});

describe("createProviderTlsConnector", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await close(server);
  });

  it("skips verification for listed HTTPS hosts and still rejects unlisted ones", async () => {
    const { server, port } = await startSelfSignedServer();
    servers.push(server);
    const url = `https://127.0.0.1:${port}/v1/models`;

    const allowed = new Agent({
      connect: createProviderTlsConnector(parseProviderTlsInsecureHosts(`127.0.0.1:${port}`)!),
    });
    try {
      const response = await undiciFetch(url, {
        dispatcher: allowed,
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("ok");
    } finally {
      await allowed.close();
    }

    const rejected = new Agent({
      connect: createProviderTlsConnector(parseProviderTlsInsecureHosts("127.0.0.1:1")!),
    });
    try {
      await expect(
        undiciFetch(url, { dispatcher: rejected, signal: AbortSignal.timeout(3_000) }),
      ).rejects.toThrow();
    } finally {
      await rejected.close();
    }
  });

  it("accepts a self-signed leaf that is present in the trust store", async () => {
    const { server, port } = await startSelfSignedServer();
    servers.push(server);
    const fingerprint = new X509Certificate(
      readFileSync(fixtureUrl("localhost-cert.pem")),
    ).fingerprint256;
    const accepted = new Agent({
      connect: createProviderTlsConnector(null, {
        trustedFingerprints: () => new Set([fingerprint]),
      }),
    });
    try {
      const response = await undiciFetch(`https://localhost:${port}/v1/models`, {
        dispatcher: accepted,
        signal: AbortSignal.timeout(3_000),
      });
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("ok");
    } finally {
      await accepted.close();
    }
  });

  it("still rejects a trusted leaf whose hostname does not match", async () => {
    const { server, port } = await startSelfSignedServer();
    servers.push(server);
    const fingerprint = new X509Certificate(
      readFileSync(fixtureUrl("localhost-cert.pem")),
    ).fingerprint256;
    const rejected = new Agent({
      connect: createProviderTlsConnector(null, {
        trustedFingerprints: () => new Set([fingerprint]),
      }),
    });
    try {
      await expect(
        undiciFetch(`https://127.0.0.1:${port}/v1/models`, {
          dispatcher: rejected,
          signal: AbortSignal.timeout(3_000),
        }),
      ).rejects.toThrow();
    } finally {
      await rejected.close();
    }
  });

  it("still rejects a self-signed leaf that is not in the trust store", async () => {
    const { server, port } = await startSelfSignedServer();
    servers.push(server);
    const rejected = new Agent({
      connect: createProviderTlsConnector(null, {
        trustedFingerprints: () => new Set<string>(),
      }),
    });
    try {
      await expect(
        undiciFetch(`https://localhost:${port}/v1/models`, {
          dispatcher: rejected,
          signal: AbortSignal.timeout(3_000),
        }),
      ).rejects.toThrow();
    } finally {
      await rejected.close();
    }
  });
});
