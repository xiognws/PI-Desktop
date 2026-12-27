import type { DeliveryClient } from "./subagent-handoff";

/**
 * Restart recovery (desktop side).
 *
 * The host settles work a restart interrupted before any RPC is served: it
 * writes unread notifications, repairs unsettled Task tool rows in the
 * transcript, and keeps restart candidates in `background_task_resume` and
 * `subagent_task_restart`. This pass runs once after the desktop comes up and
 * finishes the recovery:
 *
 * 1. `backgroundTasks.resumePending` — the host re-spawns the background tasks
 *    that were still running (gated by `backgroundJobAutoResumeEnabled`), so
 *    their completion reports flow back into the session as before.
 * 2. `subagentTasks.pendingRestart` — interrupted delegations are offered
 *    here. With auto-resume on, one continuation turn per session re-runs
 *    them through the Task tool; the existing delivery machinery reports the
 *    results back into the parent session.
 *
 * With auto-resume off the pending lists are simply cleared; the settlement
 * (reports + notifications) stays either way.
 */

export interface RestartRecoveryDeps {
  getHost: () => DeliveryClient | null;
  startModeContinuation: (sessionId: string, content: string) => Promise<unknown>;
  isQuitting: () => boolean;
  log: (message: string, error: unknown) => void;
}

export interface PendingBackgroundResume {
  id: string;
  sessionId: string;
  command: string;
}

export interface PendingDelegationRestart {
  toolCallId: string;
  sessionId: string;
  turnId?: string | null;
  delegationId?: string | null;
  agentName?: string | null;
  toolArgs?: unknown;
}

const AUTO_RESUME_SETTING_KEY = "backgroundJobAutoResumeEnabled";
const HOST_READY_TIMEOUT_MS = 30_000;
const HOST_READY_POLL_MS = 1_000;

export function createRestartRecovery(deps: RestartRecoveryDeps) {
  let running = false;

  /** Runs once per desktop start; safe to call again (it re-checks the host). */
  const run = async (): Promise<void> => {
    if (running || deps.isQuitting()) return;
    const host = await waitForHost();
    if (!host) {
      deps.log("restart recovery skipped: host never became ready", null);
      return;
    }
    running = true;
    try {
      await resumeBackgroundTasks(host, deps);
      await resumeDelegations(host, deps);
    } finally {
      running = false;
    }
  };

  const waitForHost = async (): Promise<DeliveryClient | null> => {
    const deadline = Date.now() + HOST_READY_TIMEOUT_MS;
    while (Date.now() < deadline && !deps.isQuitting()) {
      const host = deps.getHost();
      if (host && (await hostIsReady(host))) return host;
      await delay(HOST_READY_POLL_MS);
    }
    return null;
  };

  return { run };
}

async function hostIsReady(host: DeliveryClient): Promise<boolean> {
  try {
    await host.call("backgroundTasks.pendingResume", {});
    return true;
  } catch {
    return false;
  }
}

async function resumeBackgroundTasks(
  host: DeliveryClient,
  deps: RestartRecoveryDeps,
): Promise<void> {
  try {
    const result = (await host.call("backgroundTasks.resumePending", {})) as {
      resumed?: Array<{ taskId: string; sessionId: string }>;
      skipped?: number;
      autoResume?: boolean;
    };
    if (result.resumed?.length) {
      deps.log(
        `resumed ${result.resumed.length} background task(s) interrupted by restart`,
        null,
      );
    }
  } catch (error) {
    deps.log("background task resume pass failed", error);
  }
}

async function resumeDelegations(
  host: DeliveryClient,
  deps: RestartRecoveryDeps,
): Promise<void> {
  let tasks: PendingDelegationRestart[];
  try {
    const pending = (await host.call("subagentTasks.pendingRestart", {})) as {
      tasks?: PendingDelegationRestart[];
    };
    tasks = pending.tasks ?? [];
  } catch (error) {
    deps.log("pending delegation restart query failed", error);
    return;
  }
  if (tasks.length === 0) return;

  const autoResume = await readAutoResumeSetting(host, deps);
  if (autoResume) {
    // One resume turn per session, in series: a busy session refuses
    // admission (logged; its candidates stay pending for the next boot).
    const bySession = groupBySession(tasks);
    let started = 0;
    for (const [sessionId, sessionTasks] of bySession) {
      try {
        await deps.startModeContinuation(
          sessionId,
          delegationResumeContent(sessionTasks),
        );
        started += 1;
      } catch (error) {
        deps.log(
          `delegation resume turn refused for session ${sessionId}`,
          error,
        );
      }
    }
    if (started > 0) {
      deps.log(
        `requested ${started} delegation resume turn(s) after restart`,
        null,
      );
    }
  }

  // Clear what was offered, resumed or not: refused resumes stay repaired and
  // notified, and re-offering them on every boot would nag without bound.
  await clearPendingRestarts(host, tasks, deps);
}

async function readAutoResumeSetting(
  host: DeliveryClient,
  deps: RestartRecoveryDeps,
): Promise<boolean> {
  try {
    // `settings.get` takes no params and answers the normalized `app` scope.
    const settings = (await host.call("settings.get", {})) as
      | Record<string, unknown>
      | Record<string, unknown>[]
      | null;
    const value = extractSettingValue(settings, AUTO_RESUME_SETTING_KEY);
    return value !== false;
  } catch (error) {
    deps.log("auto-resume setting read failed; defaulting to resume", error);
    return true;
  }
}

async function clearPendingRestarts(
  host: DeliveryClient,
  tasks: PendingDelegationRestart[],
  deps: RestartRecoveryDeps,
): Promise<void> {
  if (tasks.length === 0) return;
  try {
    await host.call("subagentTasks.clearPendingRestart", {
      ids: tasks.map((task) => task.toolCallId),
    });
  } catch (error) {
    deps.log("clearing pending delegation restarts failed", error);
  }
}

function groupBySession(
  tasks: PendingDelegationRestart[],
): Map<string, PendingDelegationRestart[]> {
  const bySession = new Map<string, PendingDelegationRestart[]>();
  for (const task of tasks) {
    const list = bySession.get(task.sessionId) ?? [];
    list.push(task);
    bySession.set(task.sessionId, list);
  }
  return bySession;
}

export function delegationResumeContent(
  tasks: PendingDelegationRestart[],
): string {
  const lines = tasks.map((task) => {
    const name = task.agentName ?? task.delegationId ?? "subagent";
    const brief = taskBrief(task);
    return brief
      ? `- ${name}: ${brief}`
      : `- ${name}: (original brief not available; check its transcript row)`;
  });
  return [
    "[restart recovery]",
    "The following subagent delegation(s) in this session were interrupted because the app restarted while they were running:",
    ...lines,
    "",
    "Re-run each of them now with the Task tool using the same brief. Treat partial side effects from the interrupted runs cautiously, and report the result of each re-run when it completes.",
  ].join("\n");
}

function taskBrief(task: PendingDelegationRestart): string | null {
  const args = task.toolArgs;
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  const candidates = ["task", "prompt", "description", "instructions"];
  for (const key of candidates) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim().slice(0, 400);
    }
  }
  return null;
}

/**
 * `settings.get` answers either a flat scope object or a list of scope
 * records depending on host version; accept both shapes.
 */
function extractSettingValue(
  settings: Record<string, unknown> | Record<string, unknown>[] | null,
  key: string,
): unknown {
  if (!settings) return undefined;
  if (Array.isArray(settings)) {
    for (const scope of settings) {
      if (scope && typeof scope === "object" && key in scope) {
        return scope[key];
      }
    }
    return undefined;
  }
  return settings[key];
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
