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
  /**
   * Host turn that re-runs interrupted delegations. It must NOT go through the
   * mode-continuation origin: that admission gate only admits runs still in
   * `running`, and boot recovery already demoted every interrupted run to
   * `paused`/`waiting`, so the turn would be refused with
   * MODE_CONTINUATION_SKIPPED every single boot.
   */
  startRecoveryContinuation: (
    sessionId: string,
    content: string,
  ) => Promise<unknown>;
  /**
   * Mode-continuation channel, used only after `resumeInterruptedRun` revived
   * the session's run so the admission gate accepts a `host` origin.
   */
  startModeContinuation: (
    sessionId: string,
    origin: "host",
    content: string,
  ) => Promise<unknown>;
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
    // One recovery turn per session, in series. A session that already has a
    // turn in flight refuses admission; its candidates stay pending so the
    // next boot retries them instead of silently dropping the work.
    const bySession = groupBySession(tasks);
    const resumed: PendingDelegationRestart[] = [];
    let started = 0;
    for (const [sessionId, sessionTasks] of bySession) {
      const content = delegationResumeContent(sessionTasks);
      try {
        if (await resumeInterruptedRun(host, sessionId, deps)) {
          await deps.startModeContinuation(sessionId, "host", content);
        } else {
          await deps.startRecoveryContinuation(sessionId, content);
        }
        started += 1;
        resumed.push(...sessionTasks);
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
    // Only the candidates a recovery turn actually accepted are cleared.
    // Refused ones stay pending: they were never re-run, and dropping them
    // is what made restart recovery look like it did nothing at all.
    await clearPendingRestarts(host, resumed, deps);
    return;
  }

  // Auto-resume off: the user opted out of re-running, so clear the offered
  // candidates; the settlement (reports + notifications) already happened.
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

/** Minimal shape of a `modes.get` run snapshot, as the RPC serializes it. */
type ModeRunSnapshot = {
  id: string;
  state: string;
  revision: number;
};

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
/**
 * Revive a mode run that boot recovery demoted to `paused`/`waiting`.
 *
 * `modes.control` with action `resume` is the only supported transition back
 * to `running`; without it every host-origin continuation is refused by the
 * admission gate, which is exactly how restart recovery kept failing silently.
 * Returns true only when a run is `running` afterwards, so the caller can use
 * the mode channel; a session without an open run falls back to a plain turn.
 */
async function resumeInterruptedRun(
  host: DeliveryClient,
  sessionId: string,
  deps: RestartRecoveryDeps,
): Promise<boolean> {
  let run: ModeRunSnapshot | null = null;
  try {
    const response = (await host.call("modes.get", {
      sessionId,
    })) as { run?: ModeRunSnapshot | null } | null;
    run = response?.run ?? null;
  } catch (error) {
    deps.log(`modes.get failed for session ${sessionId}`, error);
    return false;
  }
  if (!run || typeof run.id !== "string") return false;
  if (run.state === "running") return true;
  if (
    run.state !== "paused" &&
    run.state !== "waiting" &&
    run.state !== "budget_exhausted"
  ) {
    return false;
  }
  try {
    const controlled = (await host.call("modes.control", {
      sessionId,
      runId: run.id,
      action: "resume",
      expectedRevision: run.revision,
    })) as { run?: ModeRunSnapshot | null } | null;
    // `Resume` is a no-op for states it does not revive (it returns the run
    // unchanged rather than failing), so trust the returned state, not the
    // absence of an error.
    return controlled?.run?.state === "running";
  } catch (error) {
    deps.log(`modes.control resume failed for session ${sessionId}`, error);
    return false;
  }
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
