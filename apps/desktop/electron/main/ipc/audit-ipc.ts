import { app, dialog } from "electron";
import { join } from "node:path";
import { IPC } from "@pi-workspace/shared";
import type { BrowserWindow, SaveDialogOptions } from "electron";
import type { IpcRegistrar } from "./types";

/** The slice of the host this needs: one RPC call. */
export type AuditHostCaller = {
  call: (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;
};

export type AuditIpcDependencies = {
  registrar: IpcRegistrar;
  stripWinLongPrefix: (path: string) => string;
  getMainWindow: () => BrowserWindow | null;
  /** The local service; null while it is down, which the caller reports. */
  getHost: () => AuditHostCaller | null;
};

/** `pi-audit-20261201-091500.jsonl`: sortable, and obvious in a folder. */
function suggestedName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `pi-audit-${date}-${time}.jsonl`;
}

/**
 * Register the audit export channel.
 *
 * The user picks the destination — an audit file is kept by someone other than the
 * person who produced it — and a dismissed dialog is reported as `canceled` rather
 * than as a failure, so the row never claims something happened that did not.
 */
export function registerAuditIpc({
  registrar,
  stripWinLongPrefix,
  getMainWindow,
  getHost,
}: AuditIpcDependencies): void {
  registrar.handle(IPC.invoke.auditExport, async () => {
    const options: SaveDialogOptions = {
      defaultPath: join(app.getPath("downloads"), suggestedName()),
      filters: [{ name: "JSON Lines", extensions: ["jsonl"] }],
    };
    const owner = getMainWindow();
    const picked =
      owner && !owner.isDestroyed()
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options);
    if (picked.canceled || !picked.filePath) return { ok: false, reason: "canceled" };

    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const path = stripWinLongPrefix(picked.filePath);
    const result = (await host.call("audit.export", { path })) as {
      export?: { path?: string; records?: number; bytes?: number; sha256?: string };
    };
    return {
      ok: true,
      path: result.export?.path ?? path,
      records: result.export?.records ?? 0,
      bytes: result.export?.bytes ?? 0,
      sha256: result.export?.sha256 ?? "",
    };
  });
}
