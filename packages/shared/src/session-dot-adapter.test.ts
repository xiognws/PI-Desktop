import { describe, expect, it } from "vitest";
import { sidebarDotSignals } from "./session-dot-adapter.js";
import { sessionDotState } from "./session-dot-state.js";

/** Evaluate the shared reducer the way the renderer will: adapt, then reduce. */
function dot(input: Parameters<typeof sidebarDotSignals>[0]) {
  return sessionDotState(sidebarDotSignals(input));
}

describe("PI → Hermes dot adapter", () => {
  it("folds all three person-waits into needs-input", () => {
    expect(dot({ hasPendingPermission: true })).toBe("needs-input");
    expect(dot({ hasPendingAsk: true })).toBe("needs-input");
    expect(dot({ awaitingPlanApproval: true })).toBe("needs-input");
  });

  it("maps a running turn, and queued prompts behind one, to working", () => {
    expect(dot({ running: true })).toBe("working");
    expect(dot({ hasQueuedPrompts: true })).toBe("working");
  });

  it("maps a settled unseen outcome to unread, not to failed/completed", () => {
    // Hermes has no per-outcome dot state; the detail lives in the transcript.
    expect(dot({ hasUnreadOutcome: true })).toBe("unread");
  });

  it("keeps a person-wait above live work and an unseen result", () => {
    expect(dot({
      hasPendingAsk: true,
      running: true,
      hasUnreadOutcome: true,
      isDraft: true,
    })).toBe("needs-input");
  });

  it("refines a running turn with stalled instead of inventing one", () => {
    expect(dot({ running: true, stalled: true })).toBe("stalled");
    expect(dot({ stalled: true })).toBe("idle");
  });

  it("passes through the three new signals PI did not display before", () => {
    expect(dot({ delegating: true })).toBe("delegating");
    expect(dot({ background: true })).toBe("background");
    // Delegation outranks a passive background process (Hermes HADESK-249).
    expect(dot({ delegating: true, background: true })).toBe("delegating");
  });

  it("maps a never-used session to draft and an idle one to idle", () => {
    expect(dot({ isDraft: true })).toBe("draft");
    expect(dot({})).toBe("idle");
  });

  it("does not assign any meaning to the PI selected state", () => {
    // `selected` is a PI UI concern and is intentionally absent from inputs;
    // an otherwise idle selected session stays idle in the dot model.
    expect(dot({})).toBe("idle");
  });
});
