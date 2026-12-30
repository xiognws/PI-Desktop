import type { IpcMainInvokeEvent } from "electron";

/**
 * The one rule every invoke channel inherits (Wave 0.3): answer only this app's
 * own renderer.
 *
 * The generic preload exposes `invoke(channel, …)` for every channel in
 * `IPC_WHITELIST`, so the whitelist decides *which* channels exist, not *who*
 * may call them. Sender identity used to be opt-in — a module that remembered
 * `assertMainWindowSender` was protected, a module that forgot was not, and
 * nothing failed when the next module forgot too. The registrar now applies this
 * default in both registration paths, so a new channel is protected by being
 * registered at all.
 *
 * Two conditions, both positive:
 *
 *   - the sender is a real window (`webContents.getType() === "window"`). Guest
 *     panes — the in-app browser, a docked plugin view — are `browserView`s and
 *     never reach the registrar anyway: they talk over their own channel, which
 *     their host registers. Refusing them here is a second wall, not a re-route.
 *   - the call came from that window's top frame. A rendered message can contain
 *     frames the model or a page authored, and a subframe shares its parent's
 *     web contents while none of its code is ours.
 *
 * A sender we cannot describe — disposed frame, torn-down contents — is refused.
 */
export type InvokeSender = {
  /** `webContents.getType()`: "window" for a BrowserWindow, "browserView" for a pane. */
  type: string | undefined;
  /** True only when the call came from that window's top frame. */
  isMainFrame: boolean;
  /** True when this pane was named at creation as one we hand a capability to. */
  registeredView?: boolean;
};

/**
 * Views that were named at creation as trusted: today only the docked AutoTest
 * workbench, whose page is loopback content we do not author and whose one
 * capability is "hand this text to the composer". Registration is by web
 * contents identity, not by URL, so a page cannot earn it by being served from
 * loopback too.
 */
const registeredViews = new Set<number>();

/** Names one pane's web contents as trusted, and forgets it when it dies. */
export function trustViewSender(contents: {
  id: number;
  once: (event: "destroyed", listener: () => void) => unknown;
}): void {
  registeredViews.add(contents.id);
  contents.once("destroyed", () => registeredViews.delete(contents.id));
}

/** Pure decision, so the matrix can be tested without Electron. */
export function isTrustedInvokeSender(sender: InvokeSender): boolean {
  if (!sender.isMainFrame) return false;
  if (sender.type === "window") return true;
  // A pane is trusted only if it was registered before it ever loaded anything.
  return sender.type === "browserView" && sender.registeredView === true;
}

/** Reads the decision's inputs from a live event; anything unreadable is untrusted. */
export function invokeSenderOf(event: IpcMainInvokeEvent): InvokeSender {
  try {
    const frame = event.senderFrame;
    const mainFrame = event.sender.mainFrame;
    return {
      type: event.sender.getType(),
      isMainFrame:
        frame !== undefined &&
        frame !== null &&
        frame.processId === mainFrame.processId &&
        frame.routingId === mainFrame.routingId,
      registeredView: registeredViews.has(event.sender.id),
    };
  } catch {
    // Accessing `senderFrame` throws once the frame is disposed; a contents being
    // torn down has nothing to answer anyway.
    return { type: undefined, isMainFrame: false };
  }
}

/** Throws the renderer's PERMISSION_DENIED for any caller that is not trusted. */
export function assertTrustedInvokeSender(event: IpcMainInvokeEvent): void {
  if (isTrustedInvokeSender(invokeSenderOf(event))) return;
  throw Object.assign(new Error("IPC sender is not one of this app's windows"), {
    errorCode: "PERMISSION_DENIED",
  });
}
