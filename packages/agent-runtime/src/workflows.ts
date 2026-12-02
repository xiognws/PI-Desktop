/**
 * Executing a workflow plan (ADR 0433, G11).
 *
 * The host parses and validates a document and hands back a plan: the step order,
 * each step's prompt template, and — for every `{{name}}` in that template — where
 * its value comes from. This module does the part that needs live values: it
 * substitutes them as steps finish, runs a fan-out with a bounded number in flight,
 * and keeps one record per step.
 *
 * Two rules make the executor trustworthy, and both are cheaper here than in the
 * caller:
 *
 * - a name with no value is an error, never an empty string. A prompt that
 *   silently loses its subject produces a confident answer about nothing;
 * - a step whose dependency failed is *skipped*, not attempted, and the run says
 *   which step failed. "Which step broke" is the only useful answer to a failed
 *   run of six.
 */

/** The tool the model calls to run a document (G11). */
export const WORKFLOW_TOOL_NAME = "RunWorkflow";

/** Where one placeholder's value comes from, decided by the host. */
export type WorkflowBinding = {
  name: string;
  source: "input" | "step" | "fanOut";
  /** The step id, when `source` is `"step"`. */
  step?: string;
};

/** One step of a plan, as the host produced it. */
export type WorkflowPlanStep = {
  id: string;
  after: string[];
  kind: "delegate" | "fanOut";
  template: string;
  model: string | null;
  /** The values a fan-out repeats over; empty for a `delegate`. */
  over: string[];
  /** The name each fan-out value is bound to. */
  binding: string | null;
  maxConcurrency: number;
  bindings: WorkflowBinding[];
};

export type WorkflowPlan = {
  id: string;
  order: string[];
  steps: WorkflowPlanStep[];
  maxAgents: number;
  maxSteps: number;
};

export type WorkflowStepState = "completed" | "failed" | "skipped";

export type WorkflowStepRecord = {
  id: string;
  state: WorkflowStepState;
  agents: number;
  output?: string;
  error?: string;
};

export type WorkflowRunRecord = {
  workflowId: string;
  ok: boolean;
  steps: WorkflowStepRecord[];
  failedStep?: string;
  agentsUsed: number;
};

/** One subagent request. */
export type WorkflowDelegateRequest = {
  step: string;
  prompt: string;
  model?: string;
  fanOutValue?: string;
};

/** How a subagent is started: the session runtime binds this to `Task`. */
export type WorkflowDelegate = (request: WorkflowDelegateRequest) => Promise<string>;

export class WorkflowPlanError extends Error {}

/**
 * Replace every `{{name}}` in `template`.
 *
 * Only names the host declared are allowed, and only when a value exists: the
 * plan already resolved what each name means, so this function never guesses.
 */
export function renderWorkflowPrompt(
  template: string,
  step: WorkflowPlanStep,
  values: Map<string, string>,
): string {
  const declared = new Set(step.bindings.map((binding) => binding.name));
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, raw: string) => {
    const name = raw.trim().split(".")[0].trim();
    if (!declared.has(name)) {
      throw new WorkflowPlanError(`\`${raw}\` is not a declared name in step \`${step.id}\``);
    }
    const value = values.get(name);
    if (value === undefined) {
      throw new WorkflowPlanError(`\`${raw}\` has no value when step \`${step.id}\` runs`);
    }
    return value;
  });
}

/**
 * Run a plan.
 *
 * Steps run in the order the host produced, which already respects `after`. A
 * fan-out's values run at most `maxConcurrency` at a time and their outputs are
 * joined in the document's order, so a fast subagent cannot reorder the aggregate
 * a person reads.
 */
export async function runWorkflowPlan(
  plan: WorkflowPlan,
  inputs: Record<string, string>,
  delegate: WorkflowDelegate,
): Promise<WorkflowRunRecord> {
  const steps = plan.order
    .map((id) => plan.steps.find((step) => step.id === id))
    .filter((step): step is WorkflowPlanStep => step !== undefined);

  const outputs = new Map<string, string>();
  const records: WorkflowStepRecord[] = [];
  const failed = new Set<string>();
  let agentsUsed = 0;

  for (const step of steps) {
    const dependency = step.after.find((id) => failed.has(id));
    if (dependency) {
      failed.add(step.id);
      records.push({
        id: step.id,
        state: "skipped",
        agents: 0,
        error: `\`${dependency}\` did not complete`,
      });
      continue;
    }

    const values = new Map<string, string>(Object.entries(inputs));
    for (const binding of step.bindings) {
      if (binding.source === "step" && binding.step) {
        const output = outputs.get(binding.step);
        if (output !== undefined) values.set(binding.name, output);
      }
    }

    try {
      if (step.kind === "delegate") {
        if (agentsUsed >= plan.maxAgents) {
          throw new WorkflowPlanError("the run's agent budget is spent");
        }
        const prompt = renderWorkflowPrompt(step.template, step, values);
        const text = await delegate({
          step: step.id,
          prompt,
          ...(step.model ? { model: step.model } : {}),
        });
        agentsUsed += 1;
        outputs.set(step.id, text);
        records.push({ id: step.id, state: "completed", agents: 1, output: text });
        continue;
      }

      if (step.over.length === 0) {
        throw new WorkflowPlanError("the fan-out has no values");
      }
      const left = plan.maxAgents - agentsUsed;
      if (step.over.length > left) {
        throw new WorkflowPlanError(
          `the fan-out needs ${step.over.length} agents and the run has ${Math.max(left, 0)} left`,
        );
      }
      const concurrency = Math.max(1, Math.min(step.maxConcurrency, step.over.length));
      const texts: string[] = new Array(step.over.length).fill("");
      let firstError: Error | undefined;

      let index = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        for (;;) {
          const position = index;
          index += 1;
          if (position >= step.over.length || firstError) return;
          const value = step.over[position];
          const bound = new Map(values);
          if (step.binding) bound.set(step.binding, value);
          try {
            const prompt = renderWorkflowPrompt(step.template, step, bound);
            const text = await delegate({
              step: step.id,
              prompt,
              ...(step.model ? { model: step.model } : {}),
              fanOutValue: value,
            });
            agentsUsed += 1;
            texts[position] = `[${value}]\n${text}`;
          } catch (caught) {
            firstError =
              caught instanceof Error ? caught : new Error(String(caught));
            return;
          }
        }
      });
      await Promise.all(workers);
      if (firstError) {
        throw new WorkflowPlanError(
          `fan-out failed: ${firstError.message}`,
        );
      }
      const joined = texts.join("\n\n");
      outputs.set(step.id, joined);
      records.push({
        id: step.id,
        state: "completed",
        agents: step.over.length,
        output: joined,
      });
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      failed.add(step.id);
      records.push({ id: step.id, state: "failed", agents: 0, error: message });
    }
  }

  const failedStep = records.find((record) => record.state === "failed")?.id;
  return {
    workflowId: plan.id,
    ok: failedStep === undefined,
    steps: records,
    ...(failedStep ? { failedStep } : {}),
    agentsUsed,
  };
}
