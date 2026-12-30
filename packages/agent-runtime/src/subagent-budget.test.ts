import { afterEach, describe, expect, it } from "vitest";
import {
  DELEGATION_IDLE_CEILING_MS,
  DELEGATION_SWEEP_INTERVAL_MS,
  delegationBudgetReport,
  type DelegationBudgetSubject,
} from "./subagent-budget.js";

const CEILING_ENV = "PI_DELEGATION_IDLE_CEILING_MS";

function subject(overrides: Partial<DelegationBudgetSubject> = {}): DelegationBudgetSubject {
  return {
    delegationId: "d1",
    agentName: "explorer",
    startedAt: 1_000,
    lastActivityAt: 1_000,
    turns: 2,
    toolCalls: 5,
    ...overrides,
  };
}

afterEach(() => {
  delete process.env[CEILING_ENV];
});

describe("delegation budget", () => {
  it("sweeps on a 30s cadence and starts with a 15 minute idle ceiling", () => {
    expect(DELEGATION_SWEEP_INTERVAL_MS).toBe(30_000);
    expect(DELEGATION_IDLE_CEILING_MS).toBe(15 * 60_000);
  });

  it("reports the spend the parent already tracks", () => {
    const report = delegationBudgetReport(subject(), 61_000);
    expect(report).toEqual({
      delegationId: "d1",
      agentName: "explorer",
      elapsedMs: 60_000,
      idleMs: 60_000,
      turns: 2,
      toolCalls: 5,
      overHardCeiling: false,
    });
  });

  it("keeps a long run that is still working inside the budget", () => {
    const record = subject({ startedAt: 0, lastActivityAt: 59 * 60_000 });
    const report = delegationBudgetReport(record, 60 * 60_000);
    expect(report.elapsedMs).toBe(60 * 60_000);
    expect(report.idleMs).toBe(60_000);
    expect(report.overHardCeiling).toBe(false);
  });

  it("stops a run that went quiet past the ceiling", () => {
    const record = subject({ startedAt: 0, lastActivityAt: 0 });
    expect(delegationBudgetReport(record, DELEGATION_IDLE_CEILING_MS - 1).overHardCeiling).toBe(
      false,
    );
    expect(delegationBudgetReport(record, DELEGATION_IDLE_CEILING_MS).overHardCeiling).toBe(true);
  });

  it("never reports negative spend when the clock goes backwards", () => {
    const report = delegationBudgetReport(subject({ startedAt: 5_000, lastActivityAt: 5_000 }), 1_000);
    expect(report.elapsedMs).toBe(0);
    expect(report.idleMs).toBe(0);
    expect(report.overHardCeiling).toBe(false);
  });

  it("lets the ceiling be lowered for one process without changing the default", () => {
    process.env[CEILING_ENV] = "1000";
    expect(delegationBudgetReport(subject(), 2_000).overHardCeiling).toBe(true);
    process.env[CEILING_ENV] = "not-a-number";
    expect(delegationBudgetReport(subject(), 2_000).overHardCeiling).toBe(false);
  });
});
