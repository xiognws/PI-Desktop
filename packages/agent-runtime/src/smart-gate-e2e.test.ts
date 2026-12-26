/**
 * End-to-end regression for the smart-orchestrator tool gate.
 *
 * The interesting half of this contract is not the runtime's own refusal — it is
 * the seam between the *real installed ThinkRail hook* (loaded from disk, not
 * re-implemented here) and `keepsWithOrchestrator` in `./smart-mode.js`.
 *
 * Regression covered: a plugin tool must be judged by the name it is *declared*
 * with, not the name its owning plugin uses internally. `pi.thinkrail` publishes
 * `spec_validate` as `plugin_pi_thinkrail_spec_validate`; that is a read-only
 * spec tool and must stay with the orchestrator, exactly like the bare
 * `spec_validate`. Before the fix, the `plugin_`-prefixed name was not
 * recognised and the orchestrator lost the only read-only tool it is allowed to
 * call while a ThinkRail project is armed.
 *
 * No network, no model calls, and no production module is stubbed: the hook is
 * the file that ships to users.
 *
 * Portability: the hook only exists on a machine where ThinkRail is actually
 * installed. When it is absent the three hook-dependent tests skip with an
 * explicit reason instead of failing; the pure `keepsWithOrchestrator`
 * assertions — the actual regression guard — always run.
 */
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { keepsWithOrchestrator } from "./smart-mode.js";

/** Absolute location of the installed plugin's tool-call hook. */
const HOOK_PATH =
  process.env.THINKRAIL_HOOK ??
  "D:/PiWorkspace/data/plugins/installed/pi.thinkrail/extensions/workflow-rule.mjs";

/** Whether the hook is installed here at all; absence means "skip", not "fail". */
const hookInstalled = existsSync(HOOK_PATH);
const hookSkipReason = `skip: ThinkRail hook not installed at ${HOOK_PATH}`;

/** The gate state `workflow-rule.mjs` keeps per session. */
interface GateState {
  open: boolean;
  checked: boolean;
  specs: number;
  onboarded: boolean;
  blocks: number;
}

/** `null` means "allow"; a block carries the reason surfaced to the model. */
type GateDecision = { block: true; reason: string } | null;

interface WorkflowRuleHook {
  gateDecision(state: GateState | null | undefined, toolName: string): GateDecision;
  hasWorkflowBlock(prompt: unknown): boolean;
}

/**
 * A leader session that has been armed by the plugin but has not yet checked the
 * project's spec graph — the state in which ThinkRail refuses write tools.
 */
const armedUncheckedState: GateState = {
  open: false,
  checked: false,
  specs: 0,
  onboarded: false,
  blocks: 0,
};

let hook: WorkflowRuleHook | null = null;
let hookLoadError: string | null = null;
if (hookInstalled) {
  try {
    hook = (await import(
      /* @vite-ignore */ pathToFileURL(HOOK_PATH).href
    )) as unknown as WorkflowRuleHook;
  } catch (error) {
    hookLoadError = error instanceof Error ? error.message : String(error);
    hook = null;
  }
}

/**
 * Mirrors the reducer `runtime.ts` uses to fold every extension's `tool_call`
 * result: the first block wins and later handlers cannot un-block it.
 */
function foldExtensionResults(results: GateDecision[]): GateDecision | undefined {
  return results.reduce<GateDecision | undefined>(
    (acc, next) => (acc?.block ? acc : next),
    undefined,
  );
}

describe("smart gate: real ThinkRail hook wiring", () => {
  it("loads the installed plugin hook from disk", (ctx) => {
    if (!hookInstalled) {
      ctx.skip(hookSkipReason);
      return;
    }
    if (hookLoadError !== null) {
      throw new Error(`HOOK_LOAD_FAILED: ${hookLoadError}`);
    }
    expect(typeof hook?.gateDecision).toBe("function");
    expect(typeof hook?.hasWorkflowBlock).toBe("function");
  });

  it("E1 refuses a write tool while armed, with a ThinkRail reason", (ctx) => {
    if (!hookInstalled) {
      ctx.skip(hookSkipReason);
      return;
    }
    const decision = hook?.gateDecision(armedUncheckedState, "Edit") ?? null;

    expect(decision).not.toBeNull();
    expect(decision?.block).toBe(true);
    expect(decision?.reason).toContain("ThinkRail");

    // The same refusal survives the runtime's fold over several handlers.
    const folded = foldExtensionResults([
      null, // a plugin with no opinion
      hook?.gateDecision(armedUncheckedState, "Edit") ?? null, // ThinkRail
      null,
    ]);
    expect(folded?.block).toBe(true);
    expect(folded?.reason).toContain("ThinkRail");
  });

  it("E4 lets the same write tool through when the gate has no leader state", (ctx) => {
    if (!hookInstalled) {
      ctx.skip(hookSkipReason);
      return;
    }
    // The worker half passes no gate state at all: the hook only runs on the
    // leader's tool_call path, so a worker's Edit must not be refused.
    expect(hook?.gateDecision(null, "Edit") ?? null).toBeNull();
    expect(hook?.gateDecision(undefined, "Edit") ?? null).toBeNull();
  });
});

describe("smart gate: orchestrator tool retention", () => {
  it("E2 keeps the plugin-prefixed read-only spec tool with the orchestrator", () => {
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_validate")).toBe(true);
  });

  it("E3 keeps Task with the orchestrator", () => {
    expect(keepsWithOrchestrator("Task")).toBe(true);
  });

  it("E5 still refuses a non-read-only plugin tool", () => {
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_run_command")).toBe(false);
  });

  it("keeps every read-only spec tool, bare and plugin-prefixed", () => {
    for (const tool of ["spec_validate", "spec_get", "spec_grep", "spec_graph"]) {
      expect(keepsWithOrchestrator(tool)).toBe(true);
      expect(keepsWithOrchestrator(`plugin_pi_thinkrail_${tool}`)).toBe(true);
    }
    // Write siblings stay with the worker on purpose.
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_create")).toBe(false);
    expect(keepsWithOrchestrator("plugin_pi_thinkrail_spec_delete")).toBe(false);
  });
});
