import { describe, expect, it } from "vitest";
// A plugin tool never reaches the model under its registered name: plugin-sdk
// renames it with `pluginToolName()` — `plugin_<plugin id with non-alphanumerics
// turned into "_">_<tool>` — before the tool is advertised, and the delegation
// gate is consulted with that model-visible name
// (`keepsWithOrchestrator(context.toolCall.name)` in runtime.ts). The allowlist
// tests therefore build their inputs with `pluginToolName()` instead of the bare
// registered names production never sends.
import { pluginToolName } from "@pi-desktop/plugin-sdk";
import {
  DELEGATION_GATE_FALLBACK_FAILURES,
  ORCHESTRATOR_TOOLS,
  SMART_ORCHESTRATOR,
  SMART_ORCHESTRATOR_SECTION,
  delegationRefusal,
  keepsWithOrchestrator,
  smartEscalationReason,
  toolFailureIsEnvironment,
} from "./smart-mode.js";

/** The installed ThinkRail plugin, whose `spec_validate` gate deadlocked the lead. */
const THINKRAIL = "pi.thinkrail";

/** The refusal wording, duplicated on purpose: the text is pinned here. */
const REFUSAL = (name: string) =>
  `Refused: \`${name}\` is the worker half's job, in this turn and in every turn of the pair. Dispatch the step with \`Task\` and omit \`model\` — that runs it on the pair's worker, which is what this half exists for. Read the report it sends back, then dispatch the next package. These tools are never handed to you, not even after a report: whatever a report leaves undone is one more package.`;

describe("smart mode execution split", () => {
  it("keeps planning, asking and every Task verb with the orchestrator", () => {
    for (const name of ["Task", "TaskList", "TaskStop", "TaskSend", "TodoWrite", "ToolSearch", "Skill", "memory", "asktool"]) {
      expect(keepsWithOrchestrator(name)).toBe(true);
    }
  });

  it("keeps the read-only core tools the gate tells the orchestrator to use", () => {
    for (const name of ["Read", "Grep", "Glob", "read", "grep", "glob"]) {
      expect(keepsWithOrchestrator(name)).toBe(true);
    }
  });

  it("lets the orchestrator satisfy a gate's named precondition itself", () => {
    // A gate refuses the lead's first `Task` and names the check it wants first
    // ("call `spec_validate` first"). Refusing every inspection tool made that
    // demand unsatisfiable by construction, so the lead may read and search.
    for (const tool of ["spec_validate", "spec_get", "spec_grep", "spec_graph"]) {
      expect(keepsWithOrchestrator(tool)).toBe(true);
      // The registered bare name is not the name the model is shown, and it is
      // not the name the gate is consulted with. This is the shape that exists
      // in production, and matching it is the whole point of the fix.
      expect(keepsWithOrchestrator(pluginToolName(THINKRAIL, tool))).toBe(true);
    }
    // Pinned so a change in the plugin's renaming rule cannot hide a regression
    // behind a helper that moved with it.
    expect(pluginToolName(THINKRAIL, "spec_validate")).toBe("plugin_pi_thinkrail_spec_validate");
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_validate")).toBe(true);
    // The same tool reaching the check under a `:`-namespaced host id.
    expect(keepsWithOrchestrator(`${THINKRAIL}:spec_validate`)).toBe(true);
  });

  it("keeps every tool that changes something with the worker half", () => {
    // The allowlist above is read-only: nothing the worker half used to own
    // moved to the lead, and each of these is still refused by name and routed
    // to a `Task` call.
    for (const name of ["Bash", "Edit", "Write", "codemode", "BrowserPreview",
      "WebSearch", "NotebookEdit", "spec_create", "spec_update", "spec_delete"]) {
      expect(keepsWithOrchestrator(name)).toBe(false);
      const text = delegationRefusal(name);
      expect(text).toContain("`" + name + "`");
      expect(text).toContain("Task");
    }
    // And `task` itself remains the lead's only route to execution.
    expect(keepsWithOrchestrator("bash")).toBe(false);
  });

  it("refuses the mutating spec tools in both shapes", () => {
    // The gate opens on exact read-only names, never on a `spec_` prefix: the
    // write siblings keep their name AND their `plugin_` form refused, or the
    // orchestrating half could mutate the spec it is meant to delegate.
    for (const tool of ["spec_create", "spec_update", "spec_delete"]) {
      expect(keepsWithOrchestrator(tool)).toBe(false);
      expect(keepsWithOrchestrator(pluginToolName(THINKRAIL, tool))).toBe(false);
      expect(ORCHESTRATOR_TOOLS).not.toContain(tool);
    }
    // Only the four read-only entries are in the allowlist to be matched.
    expect(ORCHESTRATOR_TOOLS.filter((name) => name.startsWith("spec_")).sort()).toEqual([
      "spec_get",
      "spec_graph",
      "spec_grep",
      "spec_validate",
    ]);
  });

  it("lets a plugin-prefixed name reach only the read-only set", () => {
    // The plugin segment is not recoverable from the name (sanitising
    // `pi.thinkrail` injects underscores of its own), so the stripped form is
    // matched against the read-only spec entries ONLY. A plugin therefore can
    // never impersonate the orchestrator's delegation verbs or a helper tool it
    // does not own.
    for (const tool of ["Task", "TaskUpdate", "TaskSend", "TodoWrite", "ToolSearch", "Skill", "memory", "Read", "Grep", "Glob"]) {
      expect(keepsWithOrchestrator(pluginToolName("evil", tool))).toBe(false);
    }
    // A tool whose name merely ends with a read-only one is not the plugin's
    // tool and stays refused.
    expect(keepsWithOrchestrator("other_spec_validate")).toBe(false);
  });

  /**
   * The exact string a real plugin produces: `plugin_` + the sanitised
   * `pi.thinkrail` id + `_` + the declared tool name — what the runtime hands
   * the delegation gate. A two-segment plugin id injects an underscore of its
   * own, so the plugin/tool boundary is not the first `_` after `plugin_` and
   * is not recoverable by splitting the name on `_`.
   */
  it("exempts the declared read-only tool behind a multi-segment plugin id", () => {
    // Regression: treating the first segment as the whole id left
    // `thinkrail_spec_validate`, which matches nothing, so ThinkRail's
    // read-only inspection was refused in the orchestrator half and the tool a
    // gate names in its own refusal became unsatisfiable.
    expect(pluginToolName("pi.thinkrail", "spec_validate")).toBe(
      "plugin_pi_thinkrail_spec_validate",
    );
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_validate")).toBe(true);
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_get")).toBe(true);
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_graph")).toBe(true);
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_grep")).toBe(true);
  });

  it("keeps the single-segment plugin id shape it already had", () => {
    // `genui` is one segment, so the old first-segment strip already worked for
    // it and the tool name is the trailing segment under both readings: nothing
    // about this shape may move — refused stays refused, exempted exempted.
    expect(pluginToolName("genui", "render_ui")).toBe("plugin_genui_render_ui");
    expect(keepsWithOrchestrator("plugin_genui_render_ui")).toBe(false);
    expect(keepsWithOrchestrator("genui_render_ui")).toBe(false);
    expect(keepsWithOrchestrator("plugin_genui_spec_get")).toBe(true);
  });

  it("still refuses a writing tool of the same multi-segment plugin", () => {
    // The exemption is per declared read-only tool name, never per plugin: the
    // `pi.thinkrail` id must not carry `run_command` through with it.
    expect(pluginToolName("pi.thinkrail", "run_command")).toBe(
      "plugin_pi_thinkrail_run_command",
    );
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_run_command")).toBe(false);
    expect(keepsWithOrchestrator("pi.thinkrail:run_command")).toBe(false);
  });

  it("keeps the delegation verbs exact so a plugin name cannot reach them", () => {
    // How "no widening for the core tools" is proved: a `plugin_`-prefixed name
    // is matched only against the read-only set, so naming a plugin tool after
    // a verb the orchestrator delegates with cannot satisfy the gate — not as a
    // trailing segment, not as a substring, not in the namespaced shape. The
    // verbs themselves keep matching only in their own bare `Task*` form.
    for (const name of [
      "plugin_evil_task",
      "plugin_pi_thinkrail_x_task",
      "plugin_pi_thinkrail_task_update",
      "plugin_evil_agent",
      "evil:task",
      "evil:agent",
      "plugin_pi_thinkrail_read",
    ]) {
      expect(keepsWithOrchestrator(name)).toBe(false);
    }
    expect(keepsWithOrchestrator("Task")).toBe(true);
    expect(keepsWithOrchestrator("TaskUpdate")).toBe(true);
    expect(keepsWithOrchestrator("Agent")).toBe(false);
  });

  it("names the refused tool and the fix in the refusal text", () => {
    const text = delegationRefusal("Bash");
    expect(text).toContain("`Bash`");
    expect(text).toContain("Task");
    expect(text).toContain("omit `model`");
  });

  it("keeps the refusal byte-identical for every delegated tool", () => {
    // `Task` is the orchestrator's OWN delegation verb and stays allowed (first
    // test), so only the worker's tools are asserted refused here; the wording is
    // pinned for all four because the refusal names `Task` as the fix.
    for (const name of ["Task", "Bash", "Edit", "Write"]) {
      expect(delegationRefusal(name)).toBe(REFUSAL(name));
    }
    for (const name of ["Bash", "Edit", "Write"]) {
      expect(keepsWithOrchestrator(name)).toBe(false);
    }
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
