/**
 * Background commands as the supervisor hears about them.
 *
 * A command that finishes is the one event this app produces on its own that means
 * something: the person asked for the command, the machine now knows how it ended,
 * and until this file existed nothing told the supervisor. That is the `internal`
 * source in the integration plan — the kernel's own traffic, which its policy never
 * filters because it continues work somebody already asked for.
 *
 * Everything here is pure. The caller reads the task list and submits the trigger;
 * this module only decides which tasks are news and what the event says.
 */

/** One background task, as much of it as an event needs. */
export interface BackgroundTaskFact {
  id: string;
  sessionId: string;
  command: string;
  state: string;
  exitCode?: number;
}

/**
 * States that end a command. `stopped` is deliberately absent: a person killed it,
 * so there is nothing to continue and waking the supervisor would only produce a
 * suggestion to restart what they just stopped.
 */
const FINISHED_STATES = new Set(["exited", "failed"]);

export function hasFinished(state: string): boolean {
  return FINISHED_STATES.has(state);
}

/**
 * The tasks that ended since the caller last looked.
 *
 * States are compared rather than ids: a task stays in the registry after it ends
 * (the dock keeps its output readable), so "new to me" would fire on every read.
 */
export function finishedSince(
  known: ReadonlyMap<string, string>,
  tasks: readonly BackgroundTaskFact[],
): BackgroundTaskFact[] {
  const finished: BackgroundTaskFact[] = [];
  for (const task of tasks) {
    if (!hasFinished(task.state)) continue;
    if (known.get(task.id) === task.state) continue;
    finished.push(task);
  }
  return finished;
}

/** Record what has been seen, so the next read reports only the next change. */
export function trackStates(
  known: Map<string, string>,
  tasks: readonly BackgroundTaskFact[],
): void {
  for (const task of tasks) known.set(task.id, task.state);
}

/**
 * The kernel's trigger for one finished command, in the wire shape
 * `Trigger::from_value` reads.
 *
 * The thread is the session's own: a command finishing continues the work that
 * started it, so it should reach the worker already holding that thread instead of
 * starting a second one on a thread of its own.
 */
export function triggerForFinishedTask(
  task: BackgroundTaskFact,
  threadKey: string,
): Record<string, unknown> {
  const detail =
    task.state === "failed"
      ? "failed"
      : task.exitCode === undefined
        ? "finished"
        : `finished with exit code ${task.exitCode}`;
  return {
    id: `task:${task.id}:${task.state}`,
    source: { kind: "internal", channel: "background-tasks" },
    threadKey,
    summary: `${task.command} ${detail}`,
    body: `background task ${task.id} (${task.sessionId}) ${detail}`,
    addressedToAgent: true,
  };
}

/** A task entry from `backgroundTasks.list`, kept loose because it is a host answer. */
function toFact(raw: unknown): BackgroundTaskFact | null {
  if (!raw || typeof raw !== "object") return null;
  const task = raw as Record<string, unknown>;
  if (typeof task.id !== "string" || typeof task.state !== "string") return null;
  return {
    id: task.id,
    sessionId: typeof task.sessionId === "string" ? task.sessionId : "",
    command: typeof task.command === "string" ? task.command : task.id,
    state: task.state,
    ...(typeof task.exitCode === "number" ? { exitCode: task.exitCode } : {}),
  };
}

/**
 * The reader that turns "the task registry changed" into "this command ended".
 *
 * It keeps the last state it saw per task, because the notification carries only a
 * version: the diff, not the event, is what says which command finished.
 */
export function createBackgroundTaskFeed(options: {
  list: () => Promise<unknown>;
  report: (task: BackgroundTaskFact) => void;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}): { refresh: () => Promise<void> } {
  const known = new Map<string, string>();
  return {
    async refresh(): Promise<void> {
      try {
        const answer = (await options.list()) as { tasks?: unknown } | undefined;
        const raw = Array.isArray(answer?.tasks) ? answer.tasks : [];
        const tasks: BackgroundTaskFact[] = [];
        for (const entry of raw) {
          const fact = toFact(entry);
          if (fact) tasks.push(fact);
        }
        for (const task of finishedSince(known, tasks)) options.report(task);
        trackStates(known, tasks);
      } catch (error) {
        // A registry that cannot be read is a missed completion, not a broken app.
        options.log?.("background task list unreadable", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}

/** One run of a scheduled automation, as the end of its turn reports it. */
export interface ScheduledRunFact {
  runId: string;
  sessionId: string;
  /** The schedule's own id and title, when the host named them. */
  taskId?: string;
  title?: string;
  /** The turn's end status: `completed`, `aborted`, `error`. */
  status: string;
  errorCode?: string;
}

/**
 * A run that failed is what a supervisor can act on.
 *
 * `completed` is not news — the work the person scheduled happened — and `aborted`
 * means somebody stopped it, which is a decision, not a signal.
 */
export function isScheduledFailure(status: string): boolean {
  return status === "error" || status === "failed";
}

/**
 * The kernel's trigger for a scheduled run that failed, or `null` when there is
 * nothing to report.
 *
 * Unlike a finished background command this one is *not* addressed to the agent:
 * nobody asked for it, so a written rule has to cover the thread before the
 * supervisor acts, and in `record_only` it is recorded instead. That is the whole
 * point of the autonomy setting.
 */
export function triggerForFailedScheduledRun(
  fact: ScheduledRunFact,
  threadKey: string,
): Record<string, unknown> | null {
  if (!isScheduledFailure(fact.status)) return null;
  const label = fact.title?.trim() || fact.taskId || fact.runId;
  const code = fact.errorCode ? ` (${fact.errorCode})` : "";
  return {
    id: `schedule:${fact.runId}:${fact.status}`,
    source: { kind: "calendar", channel: "internal:scheduled" },
    threadKey,
    summary: `scheduled task "${label}" failed${code}`,
    body: `run ${fact.runId} of "${label}" ended ${fact.status}${code} in session ${fact.sessionId}`,
    addressedToAgent: false,
  };
}

/** One workflow step boundary, as the host reports it. */
export interface WorkflowStepFact {
  workflowId: string;
  sessionId?: string;
  stepId: string;
  /** `pending` | `running` | `completed` | `failed` | `skipped`. */
  state: string;
  error?: string;
  durationMs?: number;
}

/**
 * The kernel's trigger for a workflow step that failed, or `null` when there is
 * nothing to report.
 *
 * A failed step is the same kind of fact as a failed schedule: nobody addressed it,
 * the person may not be watching, and it needs a written rule before the supervisor
 * acts. A completed or skipped step is progress on a run somebody started, not work.
 */
export function triggerForFailedWorkflowStep(
  fact: WorkflowStepFact,
  threadKey: string,
): Record<string, unknown> | null {
  if (fact.state !== "failed") return null;
  const detail = fact.error?.trim();
  return {
    id: `workflow:${fact.workflowId}:${fact.stepId}:failed`,
    source: { kind: "calendar", channel: "internal:workflows" },
    threadKey,
    summary: `workflow "${fact.workflowId}" step "${fact.stepId}" failed${detail ? `: ${detail}` : ""}`,
    body: `step ${fact.stepId} of workflow ${fact.workflowId} failed${
      fact.sessionId ? ` (session ${fact.sessionId})` : ""
    }${detail ? `: ${detail}` : ""}`,
    addressedToAgent: false,
  };
}
