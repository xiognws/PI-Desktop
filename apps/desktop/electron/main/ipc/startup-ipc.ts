import { IPC } from "@pi-workspace/shared";

import type { StartupResumeTracker } from "../runtime/startup-resume";
import type { IpcRegistrar } from "./types";

/**
 * The startup resume surface: one read, one acknowledgement.
 *
 * It is deliberately two calls rather than "give me and forget". The renderer
 * decides whether to resume — the setting lives there — and only then says so.
 * A crash between the two repeats the offer, which is the safe direction: the
 * renderer re-checks each turn before running it.
 */
export function registerStartupIpc({
  registrar,
  startupResume,
}: {
  registrar: IpcRegistrar;
  startupResume: StartupResumeTracker;
}): void {
  registrar.handle(IPC.invoke.startupResumePending, async () => {
    const pending = startupResume.pending();
    if (!pending) return null;
    return {
      takenAt: pending.takenAt,
      clean: pending.clean,
      sessions: pending.sessions,
    };
  });

  registrar.handle(IPC.invoke.startupResumeAcknowledge, async () => {
    startupResume.acknowledge();
    return { ok: true };
  });
}
