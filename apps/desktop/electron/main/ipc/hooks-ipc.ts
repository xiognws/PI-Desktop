import { IPC } from "@pi-workspace/shared";
import type { IpcRegistrar } from "./types";

/** The slice of the host this needs: three RPC calls. */
export type HooksHostCaller = {
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

export type HooksIpcDependencies = {
  registrar: IpcRegistrar;
  /** The local service; null while it is down, which the caller reports. */
  getHost: () => HooksHostCaller | null;
};

/** A hex digest, short enough to be a 128-bit hash and long enough to be one. */
const HASH = /^[0-9a-f]{8,128}$/;

/**
 * Register the user-hook channels (ADR 0431).
 *
 * Trust is granted here and nowhere else in the shell: the host decides whether a
 * hook may run by comparing the SHA-256 of its own text against the trusted list,
 * so the only thing this channel can do is add or remove one digest. It cannot
 * trust a command it did not see, and it cannot run one.
 */
export function registerHooksIpc({ registrar, getHost }: HooksIpcDependencies): void {
  registrar.handle(IPC.invoke.hooksList, async () => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = (await host.call("hooks.list", {})) as { hooks?: unknown[] };
    return { hooks: Array.isArray(result?.hooks) ? result.hooks : [] };
  });

  registrar.handle(IPC.invoke.hooksTrust, async (_event, hash: unknown) => {
    const digest = typeof hash === "string" ? hash.trim().toLowerCase() : "";
    // Refused before the host is asked: a malformed digest would be stored and
    // then match nothing, which looks like trust that does not work.
    if (!HASH.test(digest)) throw new Error("invalid hook hash");
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    return (await host.call("hooks.trust", { hash: digest })) as { trusted?: string[] };
  });

  registrar.handle(IPC.invoke.hooksUntrust, async (_event, hash: unknown) => {
    const digest = typeof hash === "string" ? hash.trim().toLowerCase() : "";
    if (!HASH.test(digest)) throw new Error("invalid hook hash");
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    return (await host.call("hooks.untrust", { hash: digest })) as { trusted?: string[] };
  });
}
