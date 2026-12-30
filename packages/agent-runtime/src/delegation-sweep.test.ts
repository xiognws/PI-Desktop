import { afterEach, describe, expect, it } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
import {
  DELEGATION_SWEEP_INTERVAL_MS,
  delegationBudgetReport,
  resolveSubagentBudget,
  SUBAGENT_MAX_TOOL_CALLS,
  SUBAGENT_MAX_TOOL_CALLS_CEILING,
  SUBAGENT_MAX_WALL_CLOCK_MS,
  SUBAGENT_MAX_WALL_CLOCK_MS_CEILING,
  type DelegationBudgetInput,
} from "./subagent-budget.js";

const MINUTE = 60_000;

function swept(overrides: Partial<DelegationBudgetInput> = {}): DelegationBudgetInput {
  return { delegationId: "d1", agentName: "fixer", toolCalls: 0, startedAt: 1_000, ...overrides };
}

describe("parent delegation sweep (ADR 0480)", () => {
  it("audits running delegations twice a minute", () => {
    expect(DELEGATION_SWEEP_INTERVAL_MS).toBe(30_000);
  });

  it("leaves a delegation inside its budget alone", () => {
    const report = delegationBudgetReport(swept({ toolCalls: 5 }), 1_000 + 30_000);
    expect(report.overBudget).toBe(false);
    expect(report.overHardCeiling).toBe(false);
    expect(report.stoppedBySweep).toBe(false);
    expect(report.elapsedMs).toBe(30_000);
  });

  it("flags a delegation that passed its default budget", () => {
    const report = delegationBudgetReport(
      swept({ toolCalls: SUBAGENT_MAX_TOOL_CALLS }),
      1_000 + MINUTE,
    );
    expect(report.overBudget).toBe(true);
    expect(report.overHardCeiling).toBe(false);
    expect(report.stoppedBySweep).toBe(false);
  });

  it("terminates a delegation past the hard ceiling", () => {
    const byCalls = delegationBudgetReport(
      swept({ toolCalls: SUBAGENT_MAX_TOOL_CALLS_CEILING }),
      1_000 + 1_000,
    );
    expect(byCalls.overHardCeiling).toBe(true);
    expect(byCalls.stoppedBySweep).toBe(true);
    const byClock = delegationBudgetReport(
      swept({ toolCalls: 1 }),
      1_000 + SUBAGENT_MAX_WALL_CLOCK_MS_CEILING,
    );
    expect(byClock.overHardCeiling).toBe(true);
    expect(byClock.stoppedBySweep).toBe(true);
  });
});

describe("subagent budget clamping", () => {
  it("defaults a missing or non-positive request", () => {
    expect(resolveSubagentBudget(undefined, 90, 500)).toBe(90);
    expect(resolveSubagentBudget(0, 90, 500)).toBe(90);
    expect(resolveSubagentBudget(Number.NaN, 90, 500)).toBe(90);
  });

  it("honours a raise and clamps it to the ceiling", () => {
    expect(resolveSubagentBudget(120, 90, 500)).toBe(120);
    expect(resolveSubagentBudget(10_000, 90, 500)).toBe(500);
  });

  it("clamps an absurd request to ADR 0480's production ceilings", () => {
    // 999999 must not remove the bound: it lands exactly on 800 calls.
    expect(
      resolveSubagentBudget(999_999, SUBAGENT_MAX_TOOL_CALLS, SUBAGENT_MAX_TOOL_CALLS_CEILING),
    ).toBe(SUBAGENT_MAX_TOOL_CALLS_CEILING);
    expect(SUBAGENT_MAX_TOOL_CALLS_CEILING).toBe(800);
    expect(
      resolveSubagentBudget(
        999_999_999,
        SUBAGENT_MAX_WALL_CLOCK_MS,
        SUBAGENT_MAX_WALL_CLOCK_MS_CEILING,
      ),
    ).toBe(SUBAGENT_MAX_WALL_CLOCK_MS_CEILING);
    expect(SUBAGENT_MAX_WALL_CLOCK_MS_CEILING).toBe(90 * MINUTE);
  });

  it("falls back to the default for negative, undefined and infinite requests", () => {
    // These would all be free passes if the guard ever regressed to Math.min.
    expect(resolveSubagentBudget(-1, 250, 800)).toBe(250);
    expect(resolveSubagentBudget(undefined, 250, 800)).toBe(250);
    expect(resolveSubagentBudget(Number.POSITIVE_INFINITY, 250, 800)).toBe(250);
    expect(
      resolveSubagentBudget(undefined, SUBAGENT_MAX_TOOL_CALLS, SUBAGENT_MAX_TOOL_CALLS_CEILING),
    ).toBe(SUBAGENT_MAX_TOOL_CALLS);
    expect(SUBAGENT_MAX_TOOL_CALLS).toBe(250);
    expect(SUBAGENT_MAX_WALL_CLOCK_MS).toBe(30 * MINUTE);
  });
});

type SweepRuntime = {
  auditRunningDelegations: (now?: number) => ReturnType<typeof delegationBudgetReport>[];
  armDelegationSweep: () => void;
  stopDelegationSweep: () => void;
  delegationSweepTimer?: ReturnType<typeof setInterval>;
  delegations: Map<string, Record<string, unknown>>;
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Builds a genuine `DesktopAgentRuntime` — the sweep methods read the runtime's
 * own private state, so a prototype stand-in would not exercise them. Delegation
 * records are injected through the real `delegations` map the sweep audits. */
function sweepable(records: Record<string, unknown>[] = []): SweepRuntime {
  const runtime = new DesktopAgentRuntime({
    sessionId: "sweep-test-session",
    mode: "agent",
    provider: {
      id: "fixture",
      name: "Fixture",
      modelId: "fixture-model",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "fixture",
      authKind: "api_key_and_base_url",
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    },
    thinkingLevel: "off",
    commandShell: {
      id: "bash",
      label: "Bash",
      dialect: "posix",
      available: true,
      isDefault: true,
    },
    host: { call: async <T>(_method: string, _params?: unknown) => ({}) as T },
    onEvent: () => {},
  });
  cleanups.push(() => runtime.dispose());
  const delegations = (runtime as unknown as {
    delegations: Map<string, Record<string, unknown>>;
  }).delegations;
  for (const [index, overrides] of records.entries()) {
    delegations.set(`d${index + 1}`, {
      delegationId: `d${index + 1}`,
      agentName: "fixer",
      status: "running",
      startedAt: 1_000,
      toolCalls: 0,
      abort: () => {},
      ...overrides,
    });
  }
  return runtime as unknown as SweepRuntime;
}

describe("parent sweep over a live runtime (ADR 0480)", () => {
  it("reports every running delegation with the sweep's own field names", () => {
    const runtime = sweepable([{ toolCalls: 5, startedAt: 1_000 }]);
    const reports = runtime.auditRunningDelegations(1_000 + 30_000);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      delegationId: "d1",
      agentName: "fixer",
      toolCalls: 5,
      elapsedMs: 30_000,
      overBudget: false,
      overHardCeiling: false,
      stoppedBySweep: false,
    });
  });

  it("disarms its own timer once nothing is running", () => {
    const runtime = sweepable();
    runtime.armDelegationSweep();
    expect(runtime.delegationSweepTimer).toBeDefined();
    // Nothing running: the audit must clear the interval, not leave it ticking
    // forever on an idle runtime.
    expect(runtime.auditRunningDelegations(Date.now())).toEqual([]);
    expect(runtime.delegationSweepTimer).toBeUndefined();
  });

  it("aborts a delegation past the hard ceiling and flags it stopped by the sweep", () => {
    const aborted: string[] = [];
    const runtime = sweepable([
      { toolCalls: SUBAGENT_MAX_TOOL_CALLS_CEILING, abort: () => aborted.push("d1") },
    ]);
    const reports = runtime.auditRunningDelegations(1_000 + MINUTE);
    expect(reports[0]).toMatchObject({
      overBudget: true,
      overHardCeiling: true,
      stoppedBySweep: true,
    });
    expect(aborted).toEqual(["d1"]);
  });

  it("leaves a delegation inside its budget unaborted", () => {
    const aborted: string[] = [];
    const runtime = sweepable([{ toolCalls: 5, abort: () => aborted.push("d1") }]);
    const reports = runtime.auditRunningDelegations(1_000 + 30_000);
    expect(reports[0]?.overHardCeiling).toBe(false);
    expect(aborted).toEqual([]);
  });

  it("keeps ticking while a delegation is still running", () => {
    const aborted: string[] = [];
    const runtime = sweepable([{ toolCalls: 5, abort: () => aborted.push("d1") }]);
    runtime.armDelegationSweep();
    expect(runtime.delegationSweepTimer).toBeDefined();
    // A live delegation must not be treated as "nothing running": the audit
    // reports it and the timer stays armed so the next tick can escalate.
    const reports = runtime.auditRunningDelegations(1_000 + 30_000);
    expect(reports).toHaveLength(1);
    expect(runtime.delegationSweepTimer).toBeDefined();
    expect(aborted).toEqual([]);
    runtime.stopDelegationSweep();
  });

  it("arms one timer no matter how many delegations start", () => {
    const runtime = sweepable([{}, {}]);
    runtime.armDelegationSweep();
    const first = runtime.delegationSweepTimer;
    runtime.armDelegationSweep();
    expect(runtime.delegationSweepTimer).toBe(first);
    runtime.stopDelegationSweep();
    expect(runtime.delegationSweepTimer).toBeUndefined();
  });
});
