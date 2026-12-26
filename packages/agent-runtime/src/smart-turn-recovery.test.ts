import { describe, expect, it } from "vitest";

import { shouldRecoverAbandonedSubTurn, type AbandonedSubTurnInput } from "./smart-turn-recovery";

const base: AbandonedSubTurnInput = {
  tier: "sub",
  hasEscalation: true,
  alreadyEscalated: false,
  alreadyAttempted: false,
  failed: false,
  aborted: false,
  silentTurn: false,
  progressOnly: true,
};

describe("shouldRecoverAbandonedSubTurn", () => {
  it("recovers a cheap turn that announces work and never calls a tool", () => {
    expect(shouldRecoverAbandonedSubTurn(base)).toBe(true);
  });

  it("never escalates the strong half", () => {
    expect(shouldRecoverAbandonedSubTurn({ ...base, tier: "main" })).toBe(false);
    expect(shouldRecoverAbandonedSubTurn({ ...base, tier: undefined })).toBe(false);
  });

  it("does nothing without an escalation binding", () => {
    expect(shouldRecoverAbandonedSubTurn({ ...base, hasEscalation: false })).toBe(false);
  });

  it("escalates once per turn", () => {
    expect(shouldRecoverAbandonedSubTurn({ ...base, alreadyEscalated: true })).toBe(false);
    expect(shouldRecoverAbandonedSubTurn({ ...base, alreadyAttempted: true })).toBe(false);
  });

  it("leaves error, aborted and silent turns to their own recovery paths", () => {
    expect(shouldRecoverAbandonedSubTurn({ ...base, failed: true })).toBe(false);
    expect(shouldRecoverAbandonedSubTurn({ ...base, aborted: true })).toBe(false);
    expect(shouldRecoverAbandonedSubTurn({ ...base, silentTurn: true })).toBe(false);
  });

  it("leaves ordinary text-only answers alone", () => {
    expect(shouldRecoverAbandonedSubTurn({ ...base, progressOnly: false })).toBe(false);
  });
});
