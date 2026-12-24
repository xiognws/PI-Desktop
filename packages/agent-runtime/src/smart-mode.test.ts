import { describe, expect, it } from "vitest";
import {
  DELEGATION_GATE_FALLBACK_FAILURES,
  SMART_ORCHESTRATOR,
  SMART_ORCHESTRATOR_SECTION,
  delegationRefusal,
  keepsWithOrchestrator,
  smartEscalationReason,
  toolFailureIsEnvironment,
} from "./smart-mode.js";

describe("smart mode execution split", () => {
  it("keeps planning, asking and every Task verb with the orchestrator", () => {
    for (const name of ["Task", "TaskList", "TaskStop", "TaskSend", "TodoWrite", "ToolSearch", "Skill", "memory", "asktool"]) {
      expect(keepsWithOrchestrator(name)).toBe(true);
    }
    for (const name of ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "codemode", "BrowserPreview"]) {
      expect(keepsWithOrchestrator(name)).toBe(false);
    }
  });

  it("names the refused tool and the fix in the refusal text", () => {
    const text = delegationRefusal("Bash");
    expect(text).toContain("`Bash`");
    expect(text).toContain("Task");
    expect(text).toContain("omit `model`");
  });

  it("publishes the orchestrator section under a stable name", () => {
    expect(SMART_ORCHESTRATOR_SECTION).toBe("smart_orchestrator");
    expect(SMART_ORCHESTRATOR).toContain("orchestrating half");
    expect(SMART_ORCHESTRATOR).toContain("Omit `model`");
  });

  it("falls back after two failed delegations", () => {
    expect(DELEGATION_GATE_FALLBACK_FAILURES).toBe(2);
  });
});

describe("smart mode escalation", () => {
  const policy = {
    afterToolErrors: 3,
    afterTotalToolErrors: 12,
    afterSteps: 80,
    afterBudgetUsed: 0.6,
  };

  it("hands over on consecutive tool errors", () => {
    expect(
      smartEscalationReason(policy, { consecutiveToolErrors: 3, totalToolErrors: 3, steps: 4 }),
    ).toBe("tool-errors");
  });

  it("hands over on spread-out tool errors", () => {
    expect(
      smartEscalationReason(policy, { consecutiveToolErrors: 1, totalToolErrors: 12, steps: 20 }),
    ).toBe("tool-errors-total");
  });

  it("hands over when the cheap attempt spent its steps", () => {
    expect(
      smartEscalationReason(policy, { consecutiveToolErrors: 0, totalToolErrors: 0, steps: 80 }),
    ).toBe("steps");
  });

  it("hands over on budget share only when a ceiling is known", () => {
    expect(
      smartEscalationReason(policy, {
        consecutiveToolErrors: 0, totalToolErrors: 0, steps: 6, stepBudget: 10,
      }),
    ).toBe("budget");
    expect(
      smartEscalationReason(policy, { consecutiveToolErrors: 0, totalToolErrors: 0, steps: 6 }),
    ).toBeUndefined();
  });

  it("stays on the cheap half while nothing argues for hand-over", () => {
    expect(
      smartEscalationReason(policy, { consecutiveToolErrors: 2, totalToolErrors: 11, steps: 79 }),
    ).toBeUndefined();
  });

  it("does not count a killed child as a model failure", () => {
    expect(
      toolFailureIsEnvironment({ content: [{ type: "text", text: "Bash [timed out, the child was killed]" }] }),
    ).toBe(true);
    expect(toolFailureIsEnvironment({ content: [{ type: "text", text: "host call `tools.execute` timed out after 5000 ms" }] })).toBe(true);
    expect(toolFailureIsEnvironment({ content: [{ type: "text", text: "syntax error near unexpected token" }] })).toBe(false);
  });
});
