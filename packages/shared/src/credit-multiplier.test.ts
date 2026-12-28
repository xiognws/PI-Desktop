import { describe, expect, it } from "vitest";
import {
  compareCreditMultipliers,
  creditMultiplierValue,
  formatCreditMultiplier,
  parseCreditMultiplier,
} from "./credit-multiplier.js";

describe("parseCreditMultiplier", () => {
  it("reads the spellings providers publish", () => {
    expect(parseCreditMultiplier("x0.03 credits")).toEqual({ kind: "known", value: 0.03 });
    expect(parseCreditMultiplier("x1.29 credits")).toEqual({ kind: "known", value: 1.29 });
    expect(parseCreditMultiplier("X2")).toEqual({ kind: "known", value: 2 });
    expect(parseCreditMultiplier("×1.5")).toEqual({ kind: "known", value: 1.5 });
    expect(parseCreditMultiplier("0.29")).toEqual({ kind: "known", value: 0.29 });
  });

  it("separates a published zero from a statement that was never made", () => {
    expect(parseCreditMultiplier("x0.00 credits")).toEqual({ kind: "free" });
    expect(parseCreditMultiplier("free")).toEqual({ kind: "free" });
    expect(parseCreditMultiplier("")).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier(undefined)).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier(null)).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier("   ")).toEqual({ kind: "unknown" });
  });

  it("refuses anything it cannot read instead of guessing a rate", () => {
    expect(parseCreditMultiplier("unknown")).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier("x credits")).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier("variable")).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier("x0.03 credits (promo ended)")).toEqual({ kind: "unknown" });
    expect(parseCreditMultiplier("-1")).toEqual({ kind: "unknown" });
  });
});

describe("creditMultiplierValue", () => {
  it("orders free below paid and leaves unknown out of the ordering entirely", () => {
    expect(creditMultiplierValue("x0.00 credits")).toBe(0);
    expect(creditMultiplierValue("x0.03 credits")).toBe(0.03);
    expect(creditMultiplierValue("x1.29 credits")).toBe(1.29);
    expect(creditMultiplierValue("unknown")).toBeUndefined();
    expect(creditMultiplierValue(undefined)).toBeUndefined();
  });
});

describe("formatCreditMultiplier", () => {
  it("drops trailing zeros so displayed rates read cleanly", () => {
    expect(formatCreditMultiplier("x0.03 credits")).toBe("x0.03");
    expect(formatCreditMultiplier("x1.50 credits")).toBe("x1.5");
    expect(formatCreditMultiplier("x2 credits")).toBe("x2");
    expect(formatCreditMultiplier("x0.00 credits")).toBe("Free");
  });

  it("shows nothing when the provider published nothing", () => {
    expect(formatCreditMultiplier(undefined)).toBeUndefined();
    expect(formatCreditMultiplier("variable")).toBeUndefined();
  });
});

describe("compareCreditMultipliers", () => {
  it("sorts cheap first and keeps unpriced models last", () => {
    const sorted = ["x1.29 credits", undefined, "x0.03 credits", "x0.00 credits"].sort(
      compareCreditMultipliers,
    );
    expect(sorted).toEqual(["x0.00 credits", "x0.03 credits", "x1.29 credits", undefined]);
  });

  it("treats two unknown multipliers as equal", () => {
    expect(compareCreditMultipliers(undefined, "variable")).toBe(0);
  });
});
