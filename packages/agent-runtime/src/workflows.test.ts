/**
 * The workflow plan executor (G11, ADR 0433).
 *
 * The host parses and validates documents; this executes the plan it returns. The
 * tests bind the delegate to a fake, so order, substitution, bounded concurrency,
 * budgeting and failure propagation are checked without a model.
 */
import { describe, expect, it } from "vitest";
import {
  WorkflowPlanError,
  renderWorkflowPrompt,
  runWorkflowPlan,
  type WorkflowDelegateRequest,
  type WorkflowPlan,
  type WorkflowPlanStep,
} from "./workflows.js";

function step(partial: Partial<WorkflowPlanStep> & { id: string }): WorkflowPlanStep {
  return {
    after: [],
    kind: "delegate",
    template: "",
    model: null,
    over: [],
    binding: null,
    maxConcurrency: 1,
    bindings: [],
    ...partial,
  };
}

function plan(steps: WorkflowPlanStep[], maxAgents = 8): WorkflowPlan {
  return {
    id: "wf",
    order: steps.map((entry) => entry.id),
    steps,
    maxAgents,
    maxSteps: 32,
  };
}

/** A delegate that records what it was asked and answers with a marker. */
function recorder() {
  const calls: WorkflowDelegateRequest[] = [];
  const delegate = async (request: WorkflowDelegateRequest) => {
    calls.push(request);
    return `ran(${request.prompt})`;
  };
  return { calls, delegate };
}

describe("runWorkflowPlan", () => {
  it("runs steps in plan order and lets a later step see an earlier output", async () => {
    const { calls, delegate } = recorder();
    const record = await runWorkflowPlan(
      plan([
        step({
          id: "read",
          template: "Look at {{target}}",
          bindings: [{ name: "target", source: "input" }],
        }),
        step({
          id: "report",
          after: ["read"],
          template: "Summarise: {{read}}",
          bindings: [{ name: "read", source: "step", step: "read" }],
        }),
      ]),
      { target: "src/app.ts" },
      delegate,
    );

    expect(record.ok).toBe(true);
    expect(record.agentsUsed).toBe(2);
    expect(calls[0].prompt).toBe("Look at src/app.ts");
    expect(calls[1].prompt).toBe("Summarise: ran(Look at src/app.ts)");
    expect(record.steps.map((entry) => entry.state)).toEqual(["completed", "completed"]);
  });

  it("binds each fan-out value and joins outputs in document order", async () => {
    const { calls, delegate } = recorder();
    const record = await runWorkflowPlan(
      plan([
        step({
          id: "lenses",
          kind: "fanOut",
          over: ["security", "tests"],
          binding: "lens",
          maxConcurrency: 2,
          template: "Review {{target}} for {{lens}}",
          bindings: [
            { name: "target", source: "input" },
            { name: "lens", source: "fanOut" },
          ],
        }),
      ]),
      { target: "a.ts" },
      delegate,
    );

    expect(record.ok).toBe(true);
    expect(record.agentsUsed).toBe(2);
    expect(calls.map((call) => call.prompt)).toEqual([
      "Review a.ts for security",
      "Review a.ts for tests",
    ]);
    const output = record.steps[0].output ?? "";
    expect(output.startsWith("[security]")).toBe(true);
    expect(output.indexOf("[security]")).toBeLessThan(output.indexOf("[tests]"));
  });

  it("stops a failing step's dependents and keeps the independent ones running", async () => {
    const record = await runWorkflowPlan(
      plan([
        step({ id: "read", template: "read" }),
        step({ id: "uses", after: ["read"], template: "use" }),
        step({ id: "alone", template: "alone" }),
      ]),
      {},
      async (request) => {
        if (request.step === "read") throw new Error("model refused");
        return "fine";
      },
    );

    expect(record.ok).toBe(false);
    expect(record.failedStep).toBe("read");
    const byId = new Map(record.steps.map((entry) => [entry.id, entry.state]));
    expect(byId.get("read")).toBe("failed");
    expect(byId.get("uses")).toBe("skipped");
    expect(byId.get("alone")).toBe("completed");
  });

  it("refuses a fan-out that does not fit in what is left of the budget", async () => {
    const { calls, delegate } = recorder();
    const record = await runWorkflowPlan(
      plan(
        [
          step({ id: "one", template: "a" }),
          step({
            id: "fan",
            kind: "fanOut",
            over: ["x", "y"],
            binding: "v",
            template: "b {{v}}",
            bindings: [{ name: "v", source: "fanOut" }],
          }),
        ],
        2,
      ),
      {},
      delegate,
    );

    expect(record.agentsUsed).toBe(1);
    expect(record.failedStep).toBe("fan");
    // Nothing of the fan-out ran: a partial review reported as success is worse
    // than a refusal.
    expect(calls).toHaveLength(1);
    expect(record.steps.find((entry) => entry.id === "fan")?.error).toContain("has 1 left");
  });

  it("keeps at most maxConcurrency delegates in flight", async () => {
    let live = 0;
    let peak = 0;
    const record = await runWorkflowPlan(
      plan([
        step({
          id: "fan",
          kind: "fanOut",
          over: ["a", "b", "c", "d"],
          binding: "v",
          maxConcurrency: 2,
          template: "work {{v}}",
          bindings: [{ name: "v", source: "fanOut" }],
        }),
      ]),
      {},
      async () => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise((resolve) => setTimeout(resolve, 10));
        live -= 1;
        return "done";
      },
    );

    expect(record.ok).toBe(true);
    expect(record.agentsUsed).toBe(4);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("does not pay for steps an earlier attempt completed, and still uses their output", async () => {
    const { calls, delegate } = recorder();
    const record = await runWorkflowPlan(
      plan([
        step({
          id: "read",
          template: "Look at {{target}}",
          bindings: [{ name: "target", source: "input" }],
        }),
        step({
          id: "report",
          after: ["read"],
          template: "Summarise: {{read}}",
          bindings: [{ name: "read", source: "step", step: "read" }],
        }),
      ]),
      { target: "a.ts" },
      delegate,
      { completed: { read: "the remembered file" } },
    );

    expect(record.ok).toBe(true);
    // Only the step that had not been done ran.
    expect(calls.map((call) => call.prompt)).toEqual(["Summarise: the remembered file"]);
    expect(record.steps[0]).toMatchObject({ id: "read", state: "completed", agents: 0 });
    expect(record.agentsUsed).toBe(1);
  });

  it("reports every settling step so a run can be recorded as it goes", async () => {
    const seen: string[] = [];
    await runWorkflowPlan(
      plan([
        step({ id: "a", template: "one" }),
        step({ id: "b", after: ["a"], template: "two" }),
      ]),
      {},
      async (request) => {
        if (request.step === "b") throw new Error("nope");
        return "ok";
      },
      { onStep: (record) => void seen.push(`${record.id}:${record.state}`) },
    );
    expect(seen).toEqual(["a:completed", "b:failed"]);
  });

  it("fails a step whose placeholder has no value instead of rendering blank", async () => {
    await expect(
      runWorkflowPlan(
        plan([
          step({
            id: "a",
            template: "use {{missing}}",
            bindings: [{ name: "missing", source: "input" }],
          }),
        ]),
        {},
        async () => "unused",
      ),
    ).resolves.toMatchObject({ ok: false, failedStep: "a" });
  });
});

describe("renderWorkflowPrompt", () => {
  it("substitutes from the values it was given", () => {
    const rendered = renderWorkflowPrompt(
      "{{target}} | {{read}} | {{lens}}",
      step({
        id: "s",
        bindings: [
          { name: "target", source: "input" },
          { name: "read", source: "step", step: "read" },
          { name: "lens", source: "fanOut" },
        ],
      }),
      new Map([
        ["target", "a.ts"],
        ["read", "the file"],
        ["lens", "security"],
      ]),
    );
    expect(rendered).toBe("a.ts | the file | security");
  });

  it("refuses a name the host did not declare", () => {
    expect(() =>
      renderWorkflowPrompt("{{nope}}", step({ id: "s" }), new Map()),
    ).toThrow(WorkflowPlanError);
  });
});
