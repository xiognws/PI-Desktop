import { IPC } from "@pi-workspace/shared";
import type { IpcRegistrar } from "./types";

/** The slice of the host this needs: one RPC call. */
export type WorkflowsHostCaller = {
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

export type WorkflowsIpcDependencies = {
  registrar: IpcRegistrar;
  /** The local service; null while it is down, which the caller reports. */
  getHost: () => WorkflowsHostCaller | null;
};

/**
 * Register the workflow-run channel (ADR 0433).
 *
 * Read-only on purpose: a run is written by the turn that executed it, and the shell
 * has no business starting, editing or deleting one from a settings page.
 */
export function registerWorkflowsIpc({
  registrar,
  getHost,
}: WorkflowsIpcDependencies): void {
  registrar.handle(IPC.invoke.workflowsRunsList, async () => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = (await host.call("workflows.runs.list", {})) as { runs?: unknown[] };
    return { runs: Array.isArray(result?.runs) ? result.runs : [] };
  });
}
