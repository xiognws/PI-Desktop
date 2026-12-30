/**
 * `knowledge.*` IPC bridge (ported from the PiPiAgent host).
 *
 * The knowledge surface is one thin channel: the renderer sends the RPC
 * method name plus params and the host dispatches `knowledge.*` itself. The
 * host owns scope-to-database selection, so this layer never sees a path and
 * cannot route personal data into a project scope by mistake.
 */
import { IPC } from "@pi-desktop/shared";

import type { HostProcess } from "../host-process";
import type { IpcRegistrar } from "./types";

export function registerKnowledgeIpc({
  registrar,
  getHost,
}: {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
}): void {
  registrar.handle(
    IPC.invoke.knowledgeCall,
    async (input?: unknown) => {
      if (typeof input !== "object" || input === null) {
        throw new Error("knowledgeCall: payload must be an object");
      }
      const { method, params } = input as { method?: unknown; params?: unknown };
      if (typeof method !== "string" || !method.startsWith("knowledge.")) {
        throw new Error("knowledgeCall: method must be a knowledge.* name");
      }
      const host = getHost();
      if (!host) {
        throw Object.assign(new Error("the host process is unavailable"), {
          errorCode: "HOST_UNAVAILABLE",
        });
      }
      const payload = params ?? {};
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new Error("knowledgeCall: params must be an object");
      }
      return host.call(method, payload as Record<string, unknown>);
    },
  );
}
