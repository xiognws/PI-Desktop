import { describe, expect, it } from "vitest";
import { skillReviewReports } from "./skill-review.js";

describe("skill review reporting judgement", () => {
  it("reports applied and failed outcomes", () => {
    expect(skillReviewReports({ outcome: "applied" })).toBe(true);
    expect(skillReviewReports({ outcome: "failed" })).toBe(true);
  });

  it("suppresses gate reasons", () => {
    expect(skillReviewReports({ outcome: "skipped", reason: "cooldown" })).toBe(false);
  });

  it("suppresses no-skill-tools reasons", () => {
    expect(skillReviewReports({ outcome: "skipped", reason: "no-skill-tools:empty" })).toBe(false);
  });

  it("suppresses provider-error reasons", () => {
    expect(skillReviewReports({ outcome: "skipped", reason: "provider-error:INCOMPLETE_STREAM" })).toBe(false);
  });

  it("reports ordinary skipped reasons", () => {
    expect(skillReviewReports({ outcome: "skipped", reason: "nothing-new" })).toBe(false);
    expect(skillReviewReports({ outcome: "skipped", reason: "custom-reason" })).toBe(true);
  });
});
