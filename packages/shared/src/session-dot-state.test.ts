import { describe, expect, it } from "vitest";
import {
  foldsIntoNeedsInput,
  sessionDotHasLiveTurn,
  sessionDotShowsArc,
  sessionDotState,
} from "./session-dot-state.js";

describe("sessionDotState priority", () => {
  it("resolves every single-signal case to its own state", () => {
    expect(sessionDotState({ draft: true })).toBe("draft");
    expect(sessionDotState({ unread: true })).toBe("unread");
    expect(sessionDotState({ background: true })).toBe("background");
    expect(sessionDotState({ delegating: true })).toBe("delegating");
    expect(sessionDotState({ working: true })).toBe("working");
    expect(sessionDotState({ needsInput: true })).toBe("needs-input");
    expect(sessionDotState({})).toBe("idle");
  });

  it("lets a blocking prompt outrank everything else", () => {
    // The one state that needs a person must win over live work, background
    // delegation and an unseen result — otherwise the row reads as "fine".
    expect(
      sessionDotState({
        needsInput: true,
        working: true,
        delegating: true,
        background: true,
        unread: true,
        draft: true,
      }),
    ).toBe("needs-input");
  });

  it("treats stalled as a refinement of working, not an independent claim", () => {
    expect(sessionDotState({ working: true, stalled: true })).toBe("stalled");
    // A stale stall hint on a session that is no longer running must not invent
    // a live turn.
    expect(sessionDotState({ stalled: true })).toBe("idle");
  });

  it("orders live work over an unseen result over a draft", () => {
    expect(sessionDotState({ working: true, unread: true, draft: true })).toBe("working");
    expect(sessionDotState({ delegating: true, background: true })).toBe("delegating");
    expect(sessionDotState({ unread: true, draft: true })).toBe("unread");
  });
});

describe("foldsIntoNeedsInput", () => {
  it("folds all three PI waits into the one Hermes amber state", () => {
    expect(foldsIntoNeedsInput({ hasPendingPermission: true })).toBe(true);
    expect(foldsIntoNeedsInput({ hasPendingAsk: true })).toBe(true);
    expect(foldsIntoNeedsInput({ awaitingPlanApproval: true })).toBe(true);
    expect(foldsIntoNeedsInput({})).toBe(false);
  });
});

describe("live turn and running arc", () => {
  it("counts a turn waiting on an answer as live but drops its arc", () => {
    expect(sessionDotHasLiveTurn("needs-input")).toBe(true);
    expect(sessionDotShowsArc("needs-input")).toBe(false);
  });

  it("keeps the arc for every live-work state", () => {
    for (const state of ["background", "delegating", "stalled", "working"] as const) {
      expect(sessionDotShowsArc(state)).toBe(true);
      expect(sessionDotHasLiveTurn(state)).toBe(true);
    }
  });

  it("leaves settled and draft sessions unmarked", () => {
    for (const state of ["idle", "unread", "draft"] as const) {
      expect(sessionDotShowsArc(state)).toBe(false);
      expect(sessionDotHasLiveTurn(state)).toBe(false);
    }
  });
});
