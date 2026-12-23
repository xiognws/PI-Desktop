import { ErrorCodes, IPC } from "@pi-desktop/shared";
import type { IpcRegistrar } from "./types";

function hostUnavailable(): Error {
  return Object.assign(new Error("host unavailable"), {
    errorCode: ErrorCodes.HOST_UNAVAILABLE,
  });
}

/** The slice of the host these channels need: a named RPC call. */
export type GitHostCaller = {
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

export type GitIpcDependencies = {
  registrar: IpcRegistrar;
  /** The local service; null while it is down, which the caller reports. */
  getHost: () => GitHostCaller | null;
};

/**
 * The git channels the review surface and the composer's environment row use.
 *
 * Electron main stays a thin orchestrator here (AGENTS.md §4): every channel
 * forwards to the host method of the same meaning, and the host owns the
 * refusals — which paths a commit may touch, and whether a branch switch is
 * safe. Nothing git-related is decided in this file.
 *
 * `status` and `commit` had channels, renderer callers and a remote guard, but
 * no handler, so the review panel's commit bar could only fail; they are
 * registered here because this is the file that owns the git surface.
 */
export function registerGitIpc({ registrar, getHost }: GitIpcDependencies): void {
  const forward = (channel: string, method: string) => {
    registrar.handle(channel, async (input: unknown) => {
      const host = getHost();
      if (!host) throw hostUnavailable();
      const params = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
      const sessionId = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
      if (!sessionId) {
        throw Object.assign(new Error("sessionId required"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      return host.call(method, { ...params, sessionId });
    });
  };

  // Reading the working tree, and committing named paths (ADR 0445).
  forward(IPC.invoke.gitStatus, "git.status");
  forward(IPC.invoke.gitCommit, "git.commit");

  // Listing local branches, and moving HEAD to one of them (ADR 0479). The
  // host refuses anything that is not a listed local branch, and refuses while
  // tracked work is uncommitted, so this layer adds no second opinion.
  forward(IPC.invoke.gitBranches, "git.branches");
  forward(IPC.invoke.gitCheckout, "git.checkout");
}
