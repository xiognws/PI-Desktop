# ADR: Self-signed provider certificates and host-scoped TLS override

- Status: Accepted
- Date: 2026-12-23
- Related: `provider-system-certificates.md`, ADR 0177, ADR 0271

## Context

Electron's Node TLS stack (BoringSSL through `ELECTRON_RUN_AS_NODE`) rejects a
self-signed endpoint certificate that is installed in the OS trust store when
the certificate lacks the CA basic constraint (`CA:FALSE`). Chromium's network
stack and plain Node accept the same endpoint, so the sidecar rejects provider
calls with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` even after the certificate is
trusted and `--use-system-ca` is passed. There is no runtime flag that makes
BoringSSL accept such a leaf as an anchor.

## Decision

Provider HTTPS connections on direct and SOCKS/system-proxy relay routes use a
trust-store-aware connector (`provider-tls-override`, `node-proxy`) by default.
It first runs the stock verifying connector. If that fails with a certificate verification error and
the endpoint is not on the explicit override list, it retries once without
built-in verification and accepts the connection only when:

- the presented leaf certificate's DER fingerprint is present in the runtime
  trust stores (`system`, `extra` / `NODE_EXTRA_CA_CERTS`, or `bundled`);
- the leaf's validity period covers the current time;
- the hostname matches the certificate via `checkServerIdentity`.

Every other failure closes the fallback socket and returns the original
verification error.

In addition, `PI_DESKTOP_TLS_INSECURE_HOSTS` remains an opt-in, explicit host
allowlist (comma-separated `host[:port]` entries) for endpoints whose
certificate is not installed anywhere. Only HTTPS connections whose target
matches an entry skip verification outright; every other origin keeps the
verifying connector. The list is empty by default, is read at sidecar start,
and applies to the provider transport's direct, HTTP/SOCKS proxy, environment
proxy, and system proxy routes. Clearing the variable and restarting restores
strict verification.

## Consequences

- Self-signed provider certificates installed in the OS trust store work in the
  client without any environment variable or setting, matching Chromium's
  behavior.
- Certificates absent from every trust store, expired certificates, and
  hostname mismatches keep failing; no blanket verification bypass exists by
  default.
- Listings are exact host/port matches; no wildcard or suffix matching is
  supported.
- An explicit environment override is still available for uninstalled
  certificates and affects only the sidecar process environment; no persisted
  settings, IPC fields, or credentials change.

## Alternatives

- Fix the endpoint certificate: preferred when the endpoint is controlled, but
  not possible for a third-party relay.
- `NODE_TLS_REJECT_UNAUTHORIZED=0`: disables verification for every host in the
  sidecar and is rejected.
- Bypass verification for every self-signed certificate: rejected because it
  would trust endpoints the OS does not trust.
