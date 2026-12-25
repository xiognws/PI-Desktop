/**
 * Smart mode's execution half: the orchestrating model plans, dispatches and
 * judges, while the worker half runs the tools (ADR 0405).
 *
 * Electron main decides the pair and the tier before launch. This module owns
 * the rules the runtime enforces inside a turn: the orchestrator prompt
 * section, the tool gate that refuses worker tools on the orchestrating half,
 * and the escalation trigger that hands a stuck cheap turn to the strong half.
 * Everything here is pure so the runtime stays testable without a provider.
 */

/** Section name, so a caller can read the orchestrator text back. */
export const SMART_ORCHESTRATOR_SECTION = "smart_orchestrator";

/** The instructions appended for a turn routed to the pair's strong half. */
export const SMART_ORCHESTRATOR = `## Smart mode — you are the orchestrating half

This session runs a model pair, and this turn was routed to you. You hold the
plan, the context and the judgement; the worker half does the work. The harness
enforces the split rather than asking for it: every tool that touches the
workspace, a shell or the network is refused on this half for the whole turn —
including after a report comes back — because this half's value is judgement,
not typing.

1. Say the host's actual goal in one line. If the request is ambiguous, resolve
   it against what the session already did — do not ask the user what the
   transcript already answers.
2. Cut the request into **one to three packages**, not sixteen micro-steps. A
   package is the largest unit whose result can be judged from one report:
   "find how sessions are persisted and name the file that does it", "make this
   change and run its test", "port this behaviour and prove it with the suite".
3. Your first action in a turn is a \`Task\` call. Give it the goal, the definition
   of done (the command or check that decides it), the constraints, and the
   instruction to keep working until that check passes — the worker runs its own
   steps and reports once. Omit \`model\`, which defaults to the pair's worker.
   Reading, searching, editing, running commands and tests, fetching a page all go
   to the worker, every time, not only when it is convenient.
4. Verify a package once, against its definition of done. Pass: dispatch the next
   package, or finish. Fail: re-dispatch that same package with the specific
   correction. Three rounds of nudging the same package means the package was
   mis-specified — re-cut it and dispatch once more with better boundaries.
5. Judge, do not type, and treat that as structural: the worker's tools are
   never handed to you, not even after a report. Design, diagnosis, an ambiguous
   requirement and a decision with trade-offs are yours to reason about and to
   write into the task you dispatch. Whatever a report leaves undone is one more
   package — never your own work.
6. If the worker stalls (no progress, repeated tool failures), you cannot take
   the package over, so the instruction is the only lever: re-cut it with narrower
   boundaries and better context and dispatch again. Still stuck, say in one line
   what is blocking and dispatch the narrowest package that can still progress.
7. Never end a turn by announcing the next step. Dispatch the \`Task\` in the same
   reply: a turn that only describes what it is about to do leaves the work
   undone and the worker idle.

The conversation is understood once by you and executed by the worker, package by
package, with each report judged before the next package starts.`;

/**
 * Tools an orchestrating turn may call itself.
 *
 * The list is read-only by construction, plus the planning / asking /
 * remembering helpers and the delegation verbs (every `Task*` verb is handled
 * in `keepsWithOrchestrator`). No shell, no file writes, no nested agent: an
 * execution tool in here re-opens the hole the split exists to close.
 *
 * Why reading and searching are on it: **a precondition this half is told to
 * satisfy has to be satisfiable by this half.** A gate — ThinkRail's spec gate,
 * the memory gate — refuses the orchestrator's first `Task` and names the
 * verification call it wants first ("call `spec_validate` first", "read the
 * file the user means"). If every inspection tool is refused, that instruction
 * is unsatisfiable by construction: the lead cannot honour the gate, cannot
 * delegate past it and cannot argue its way out, so the turn deadlocks exactly
 * where the gate meant to add rigour. So the lead keeps planning, asking,
 * remembering, delegating and *reading*; the worker keeps every tool that
 * changes something.
 *
 * Keep this list explicit and reviewed — adding an entry is a permission
 * decision, not a convenience.
 */
export const ORCHESTRATOR_TOOLS: readonly string[] = [
  // Planning, asking, remembering.
  "TodoWrite",
  "ToolSearch",
  "Skill",
  "memory",
  "asktool",
  // Read-only inspection: how the lead checks a fact, or satisfies a gate's
  // named precondition, without spending a worker on it.
  "Read",
  "Grep",
  "Glob",
  // Plugin-contributed read-only inspection tools a gate can name in its own
  // refusal. Their write siblings (`spec_create`, `spec_update`,
  // `spec_delete`) stay with the worker on purpose.
  "spec_validate",
  "spec_get",
  "spec_grep",
  "spec_graph",
];

/**
 * Consecutive failed delegation attempts that open the gate. A worker that
 * cannot start (provider down, model removed) would otherwise leave the strong
 * half able to dispatch and nothing else, ending the turn with nothing done.
 */
export const DELEGATION_GATE_FALLBACK_FAILURES = 2;

/** Whether the orchestrating half may call `name` itself. */
export function keepsWithOrchestrator(name: string): boolean {
  const lowered = name.toLowerCase();
  if (lowered.startsWith("task")) return true;
  // Names arrive bare (`Read`, `spec_validate`). If a plugin ever registers
  // under a namespaced id (`pi.thinkrail:spec_validate`), match the trailing
  // segment too, so the comparison keeps the shape the allowlist is written
  // in and a namespaced gate tool cannot silently fall back to refusal.
  const bare = lowered.slice(lowered.lastIndexOf(":") + 1);
  return ORCHESTRATOR_TOOLS.some(
    (tool) => tool.toLowerCase() === lowered || tool.toLowerCase() === bare,
  );
}

/** What the model reads when it reaches for a worker's tool itself. */
export function delegationRefusal(name: string): string {
  return `Refused: \`${name}\` is the worker half's job, in this turn and in every turn of the pair. Dispatch the step with \`Task\` and omit \`model\` — that runs it on the pair's worker, which is what this half exists for. Read the report it sends back, then dispatch the next package. These tools are never handed to you, not even after a report: whatever a report leaves undone is one more package.`;
}

/** What the runtime watches to decide whether a cheap turn hands over. */
export type SmartEscalationPolicy = {
  afterToolErrors: number;
  afterTotalToolErrors: number;
  afterSteps: number;
  afterBudgetUsed: number;
};

export type SmartEscalationSignals = {
  consecutiveToolErrors: number;
  totalToolErrors: number;
  steps: number;
  /** Total steps the turn may spend, when the runtime knows a ceiling. */
  stepBudget?: number;
};

export type SmartEscalationReason =
  | "tool-errors"
  | "tool-errors-total"
  | "steps"
  | "budget";

/** Why a running cheap turn should hand over now, if it should. */
export function smartEscalationReason(
  policy: SmartEscalationPolicy,
  signals: SmartEscalationSignals,
): SmartEscalationReason | undefined {
  if (policy.afterToolErrors > 0 && signals.consecutiveToolErrors >= policy.afterToolErrors) {
    return "tool-errors";
  }
  if (
    policy.afterTotalToolErrors > 0 &&
    signals.totalToolErrors >= policy.afterTotalToolErrors
  ) {
    return "tool-errors-total";
  }
  if (policy.afterSteps > 0 && signals.steps >= policy.afterSteps) {
    return "steps";
  }
  if (policy.afterBudgetUsed > 0 && signals.stepBudget && signals.stepBudget > 0) {
    if (signals.steps / signals.stepBudget >= policy.afterBudgetUsed) return "budget";
  }
  return undefined;
}

/**
 * Content a killed or unreachable child leaves in its result. The machine gave
 * up rather than the model making a mistake, so these do not count as evidence
 * that the cheap half cannot do the work.
 */
const ENVIRONMENT_FAILURE_MARKERS = [
  "[timed out, the child was killed]",
  "timed out after",
] as const;

function resultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(resultText).join("\n");
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return [record.text, record.content].map(resultText).join("\n");
  }
  return "";
}

/** Whether a failed tool result came from the environment, not the model. */
export function toolFailureIsEnvironment(result: unknown): boolean {
  const text = resultText(result);
  return ENVIRONMENT_FAILURE_MARKERS.some((marker) => text.includes(marker));
}
