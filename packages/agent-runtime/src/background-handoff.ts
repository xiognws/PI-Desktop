import type { ToolResultMessage } from "@earendil-works/pi-ai";

import { isRecord } from "./agent-messages.js";

export const BACKGROUND_HANDOFF = "Do not poll. Continue independent work, or give a brief progress update and end this turn. Verify the automatic result when it arrives in a later turn.";

export const BACKGROUND_WORKFLOW = [
  "Background work in Agent mode: automatic results can resume you only after this turn ends.",
  "Choose Bash mode by lifetime even when the user asks to run in the background. For finite work (tests, builds, staggered jobs), omit runInBackground and let the host yield long commands. Use runInBackground: true only for persistent services; normal exit will not resume you.",
  "For Task reports and Bash delivery=on_settle, continue genuinely independent work. If blocked on the result, give one short progress update and end this turn without another tool call.",
  "This is not task completion; no user follow-up is needed. Verify the delivered result before claiming success.",
  "Never poll, including alternating BashList, BashOutput, TaskList or shell sleep loops. Inspect once only for a user status request, an actionable diagnostic, or an ID needed for control.",
].join(" ");

const STATUS_TOOLS = new Set(["BashOutput", "BashList", "TaskList"]);

function pendingBashId(snapshot: unknown): string | undefined {
  if (!isRecord(snapshot) || snapshot.state !== "running" || snapshot.delivery !== "on_settle") return;
  const job = snapshot.job;
  if (isRecord(job) && job.kind === "bash" && typeof job.id === "string") return job.id;
}

/** The job id of any bash snapshot, whatever state it reports. */
function bashJobId(snapshot: unknown): string | undefined {
  if (!isRecord(snapshot)) return;
  const job = snapshot.job;
  if (isRecord(job) && job.kind === "bash" && typeof job.id === "string") return job.id;
}

function automaticLaunch({ toolName, details, isError }: ToolResultMessage): boolean {
  if (isError || !isRecord(details)) return false;
  if (toolName === "Bash") return Boolean(pendingBashId(details));
  return toolName === "Task" && details.status === "running" && typeof details.delegationId === "string";
}

/** The work this result puts in flight, if any. */
function launchedDelivery({ toolName, details, isError }: ToolResultMessage): string | undefined {
  if (!isRecord(details) || isError) return;
  if (toolName === "Bash") return pendingBashId(details);
  if (toolName === "Task" && details.status === "running" && typeof details.delegationId === "string") {
    return details.delegationId;
  }
}

/** The deliveries this result reports as no longer in flight. */
function settledDeliveries({ toolName, details, isError }: ToolResultMessage): string[] {
  if (!isRecord(details) || isError) return [];
  const settled: string[] = [];
  if (toolName === "BashOutput") {
    const id = bashJobId(details.job);
    if (id) settled.push(id);
  }
  if (toolName === "BashList" && isRecord(details.backgroundJobs) && Array.isArray(details.backgroundJobs.tasks)) {
    for (const task of details.backgroundJobs.tasks) {
      if (!isRecord(task) || task.state === "running") continue;
      const id = bashJobId(task);
      if (id) settled.push(id);
    }
  }
  if (toolName === "TaskList" && Array.isArray(details.delegations)) {
    for (const task of details.delegations) {
      if (!isRecord(task) || task.status === "running") continue;
      if (typeof task.delegationId === "string") settled.push(task.delegationId);
    }
  }
  return settled;
}

function queryKey({ toolName, details }: ToolResultMessage): string | undefined {
  if (!isRecord(details)) return;
  if (toolName === "BashOutput") {
    const id = pendingBashId(details.job);
    if (id) return `output:${id}`;
  }
  if (toolName === "BashList" && isRecord(details.backgroundJobs)) {
    const tasks = details.backgroundJobs.tasks;
    if (Array.isArray(tasks) && tasks.every(isRecord) && tasks.some(pendingBashId)) {
      return `bash:${JSON.stringify(tasks.map(task => [task.job, task.state, task.delivery]))}`;
    }
  }
  if (toolName === "TaskList" && details.reportPending === true &&
      Array.isArray(details.delegations) && details.delegations.every(isRecord)) {
    return `tasks:${JSON.stringify(details.delegations.map(task => [task.delegationId, task.status]))}`;
  }
}

/**
 * Tracks the background work this session started but has not been handed back
 * yet, by id. A count rather than a "the last batch launched something" flag:
 * two jobs started in different batches deliver independently, and the session
 * is only idle once every one of them has landed.
 */
export class BackgroundHandoff {
  private readonly queries = new Set<string>();
  private readonly pending = new Map<string, "bash" | "task">();
  /** The batch that just ran only started background work. */
  private lastBatchLaunched = false;

  /** Started work whose automatic delivery has not landed yet. */
  pendingDeliveries(): number {
    return this.pending.size;
  }

  /** Whether this session still owes the user a result it launched. */
  get hasPendingDeliveries(): boolean {
    return this.pending.size > 0;
  }

  /** May the reply that follows the batch which just ran stay silent? */
  canEndSilently(): boolean {
    return this.lastBatchLaunched && this.pending.size > 0;
  }

  reset(): void {
    this.queries.clear();
    this.lastBatchLaunched = false;
  }

  /**
   * A delivered completion names the work it finishes, so it leaves the count
   * even when its turn starts with nothing else in flight.
   */
  recordDelivery(message: { toolName?: unknown; toolArgs?: unknown }): void {
    if (!isRecord(message.toolArgs)) return;
    if (message.toolName === "BashOutput" && typeof message.toolArgs.id === "string") {
      this.pending.delete(message.toolArgs.id);
    }
    if (message.toolName === "TaskReport" && Array.isArray(message.toolArgs.delegationIds)) {
      for (const id of message.toolArgs.delegationIds) {
        if (typeof id === "string") this.pending.delete(id);
      }
    }
  }

  shouldEnd(results: ToolResultMessage[]): boolean {
    if (!results.length || results.some(result => result.isError || !STATUS_TOOLS.has(result.toolName))) {
      this.reset();
      for (const result of results) this.noteResult(result);
      this.lastBatchLaunched = results.length > 0 && results.every(automaticLaunch);
      return false;
    }
    const keys = results.map(queryKey);
    const repeated = keys.every(key => key && this.queries.has(key));
    for (const key of keys) if (key) this.queries.add(key);
    for (const result of results) this.noteResult(result);
    this.lastBatchLaunched = false;
    return repeated;
  }

  private noteResult(result: ToolResultMessage): void {
    const launched = launchedDelivery(result);
    if (launched) this.pending.set(launched, result.toolName === "Task" ? "task" : "bash");
    for (const settled of settledDeliveries(result)) this.pending.delete(settled);
  }
}
