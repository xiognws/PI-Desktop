/**
 * The Super Agent bridge: the TS-side event source that drives the in-process
 * local router (ADR 0417, Route A).
 *
 * The kernel's supervisor already does the whole decision — router prompt,
 * local-model call, rule fallback, worker dispatch — behind
 * `superagent.pump`. What it has never had is the thing that puts work in front
 * of it: a trigger. This module is that source.
 *
 * Design (chosen in-session, see ADR 0417):
 *   - the first environment source is the main session's own `turn_end`
 *     signal — the one event the app already produces on every completed turn;
 *   - a trigger is submitted the moment a turn ends, and the same turn drives
 *     one `pump` (event-driven, not a timer — no empty batches when idle);
 *   - the bridge is inert while the user's setting is `off`, and inert until the
 *     sidecar is up and the router session is configured, so it can be
 *     constructed and observed before `startSidecar`;
 *   - a mode change reconfigures the kernel, because `superagent.configure`
 *     builds a fresh router with a fresh policy.
 *
 * The wire shapes below are the kernel's, not ours: `Trigger::from_value`
 * (`crates/agent-core/src/super_agent/trigger.rs`) reads
 * `{id, source:{kind, channel}, threadKey, summary, body?, actor?,
 * addressedToAgent?, urgency?}`, and `superagent.trigger` answers a
 * `SubmitOutcome` whose `route` is snake_case (`queued`, `delivered`,
 * `recorded`, `dropped`). Getting either half wrong is silent — the submit is
 * rejected, or the pump never runs — so
 * `apps/desktop/test/super-agent-bridge.test.mjs` pins both.
 *
 * It observes events it is *not* allowed to act on — the renderer never sees
 * this module.
 */
import { createHash } from "node:crypto";
import {
  resolveSupervisorMode,
  supervisorPolicy,
  supervisorPolicySettings,
  type SupervisorPolicySettings,
  type AgentEventEnvelope,
  type SupervisorMode,
} from "@pi-workspace/shared";
import {
  type BackgroundTaskFact,
  type ScheduledRunFact,
  type WorkflowStepFact,
  triggerForFailedScheduledRun,
  triggerForFailedWorkflowStep,
  triggerForFinishedTask,
} from "./supervisor-task-events.ts";

/**
 * The sidecar methods the bridge needs. Narrow enough to stub in tests; the
 * real `createSidecarRuntime` return type satisfies it structurally.
 */
export interface SuperAgentBridgeCalls {
  configureSuperAgent: (sessionId: string, params?: Record<string, unknown>) => Promise<unknown>;
  submitSuperAgentTrigger: (trigger: Record<string, unknown>) => Promise<unknown>;
  pumpSuperAgent: (params: Record<string, unknown>) => Promise<unknown>;
  /** Optional so existing test stubs stay valid; no-op when absent. */
  warmupSuperAgent?: (params: Record<string, unknown>) => Promise<unknown>;
  /** The kernel's work items (P2). Optional like the warmup call above. */
  listSuperAgentItems?: (params: { sessionId: string }) => Promise<unknown>;
  stopSuperAgentItem?: (params: {
    sessionId: string;
    itemId: string;
    reason?: string;
  }) => Promise<unknown>;
  /** Change the policy without replacing the supervisor (ADR 0439). */
  setSuperAgentPolicy?: (params: {
    sessionId: string;
    policy: Record<string, unknown>;
    /** The ceiling travels with the policy: both change in one settings save. */
    maxWorkers?: number;
  }) => Promise<unknown>;
  /** Run the watchdog once; the app's clock decides when. */
  runSupervisorWatchdog?: (params: { sessionId: string }) => Promise<unknown>;
}

export interface CreateSuperAgentBridgeOptions {
  /**
   * Stable identifier for the router session. The same id must be used for
   * every trigger and pump of this bridge, so all workers share one isolation
   * root (`<root>/super-agent/<id>/`). Defaults to a fixed name.
   */
  sessionId?: string;
  calls: SuperAgentBridgeCalls;
  /**
   * What the stored setting said when the bridge was built. Defaults to `off`:
   * a bridge nobody told a mode must not spend a token.
   */
  mode?: SupervisorMode;
  /**
   * The saved supervisor settings (rules, actors, worker ceiling). Absent means the
   * defaults, which is what an installation that only ever picked a mode has.
   */
  settings?: {
    supervisorRules?: unknown;
    supervisorActors?: unknown;
    supervisorMaxWorkers?: unknown;
  } | null;
  /**
   * Called once per pump that started work, so the shell can say so in one line.
   * Never called for a batch that only ignored, recorded or requeued.
   */
  onDecision?: (summary: SuperAgentDecisionSummary) => void;
  /**
   * The snapshot a previous process left behind (ADR 0436), read before the
   * supervisor is configured. `null` starts it empty, which is what every install
   * did before this existed.
   */
  readState?: () => Promise<unknown | null>;
  /**
   * Where a snapshot goes: the kernel exports one (`snapshot`) and this writes it
   * down. Absent means the supervisor is in-memory only, as it was before P1.
   */
  writeState?: (state: unknown) => Promise<void>;
  /** The kernel's own snapshot for this router session. */
  snapshot?: () => Promise<unknown>;
  /**
   * Test seam: a clock. Defaults to `Date.now`.
   */
  now?: () => number;
  /**
   * How many turns ago a turn may have ended before it stops being
   * report-worthy. A turn that finished a minute ago has already been
   * acted on (or is stale); re-reporting it would just burn a local-model
   * decision on noise.
   */
  maxTurnAgeMs?: number;
  /**
   * Max turns to submit between two consecutive pumps. Keeps one burst of
   * activity from queueing a storm of decisions in the router batch.
   */
  maxPerPump?: number;
  /**
   * Diagnostic sink for lifecycle events (configuration, triggers, pumps).
   * Failures are always logged and never surfaced to the caller: the
   * supervisor is a background feature; it must never break the main session.
   */
  log: (level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => void;
}

/**
 * The flat result of `superagent.pump` (`crates/agent-core/src/sidecar.rs`,
 * `superagent_pump`). There is no top-level `pump` object: every field below is
 * top-level, and fields marked optional only appear on some success paths.
 */
export interface SuperAgentPumpUsage {
  inputTokens: number;
  outputTokens: number;
}

/** `(workerId, workerName)` pair; `ApplyReport::dispatched` is a Rust tuple vec. */
export type SuperAgentPumpDispatch = [string, string];

export type SuperAgentWorkerStatus = "running" | "waiting" | "settled" | "stopped" | "failed";

/** `WorkerView` and `WorkerReport` both serialise `threadKey` as a transparent string. */
export interface SuperAgentPumpWorker {
  id: string;
  sessionId: string;
  name: string;
  threadKey: string;
  status: SuperAgentWorkerStatus;
  provisional: boolean;
  turns: number;
  toolCalls: number;
  reportReady: boolean;
}

export interface SuperAgentPumpReport {
  workerId: string;
  name: string;
  threadKey: string;
  status: SuperAgentWorkerStatus;
  text: string;
  atMs: number;
}

export interface SuperAgentPumpResult {
  batch: number;
  dispatched: SuperAgentPumpDispatch[];
  delivered: number;
  ignored: number;
  requeued: number;
  undecided: number;
  /** Present only on the rule-fallback path: the local model did not decide. */
  fallback?: string;
  reason?: string;
  /** Count of unread worker reports, not the reports themselves. */
  reports?: number;
  driving?: number;
  workers?: SuperAgentPumpWorker[];
  usage?: SuperAgentPumpUsage;
}
/** What `superagent.trigger` answered: the kernel's `SubmitOutcome`. */
export interface SuperAgentSubmitOutcome {
  triggerId?: string;
  route?: "queued" | "delivered" | "recorded" | "dropped";
  reason?: string;
}

/** What a pump that started work is worth telling a person. */
export interface SuperAgentDecisionSummary {
  /** Worker names the decision started, in kernel order. */
  workers: string[];
  ignored: number;
  undecided: number;
  at: number;
  /** How long the decision took, including the local-model call. */
  ms: number;
}

/**
 * The default router session. The id is stable across runs so the
 * `super-agent/<id>/` isolation root and the decision log keep accumulating in
 * one place — exactly what the ADR's LoRA training-data loop wants.
 */
const DEFAULT_SESSION_ID = "router-main";

/**
 * The router session this app runs, exported so the callers that read and write
 * its snapshot (ADR 0436) cannot name a different one than the bridge uses.
 */
export const SUPERVISOR_ROUTER_SESSION = DEFAULT_SESSION_ID;
/** A turn that ended more than this long ago is not worth a supervisor decision. */
const DEFAULT_MAX_TURN_AGE_MS = 60_000;
/** Cap on how many triggers a single pump round will submit. */
const DEFAULT_MAX_PER_PUMP = 4;
/** The actor every bridge trigger carries: this app, on the user's behalf. */
const AGENT_ACTOR = "pi-desktop";

/**
 * The policy a mode configures the kernel with, from the settings a person saved.
 *
 * `observe` asks for `record_only`: the kernel records what it would have done
 * and never builds a batch, which is why observing costs no inference. `active`
 * asks for `rule_allowlist`, the only autonomy that turns an unaddressed event
 * into a dispatch; the worker it starts is provisional. The rules, the actors and
 * the worker ceiling are the person's, resolved in one place
 * (`supervisorPolicySettings`), never hardcoded here.
 */
export function supervisorPolicyFor(
  mode: SupervisorMode,
  settings?: SupervisorPolicySettings,
): Record<string, unknown> {
  return supervisorPolicy(mode, settings ?? supervisorPolicySettings());
}

/** The thread one session's turns belong to; every bridge trigger shares it. */
export function supervisorThreadKey(sessionId: string): string {
  return `desktop:${sessionId}:turns`;
}

/**
 * Build the bridge. The returned `observe` is cheap and side-effect-free until a
 * mode above `off` has been applied; calling it before then is safe (no-op).
 */
export function createSuperAgentBridge({
  sessionId = DEFAULT_SESSION_ID,
  calls,
  mode: initialMode,
  settings: initialSettings,
  onDecision,
  readState,
  writeState,
  snapshot,
  now = Date.now,
  maxTurnAgeMs = DEFAULT_MAX_TURN_AGE_MS,
  maxPerPump = DEFAULT_MAX_PER_PUMP,
  log,
}: CreateSuperAgentBridgeOptions): {
  /** Configure the kernel for the current mode; a no-op when it already holds it. */
  configure: () => Promise<void>;
  /** Apply the stored mode, reconfiguring the kernel when the mode changed. */
  applyMode: (mode: SupervisorMode) => Promise<void>;
  /**
   * Apply saved settings: the mode decides whether a supervisor exists at all, the
   * rules/actors/ceiling are pushed to the one that already exists, because
   * replacing it would drop the workers already running.
   */
  applyPolicy: (
    mode: SupervisorMode,
    settings: SupervisorPolicySettings,
  ) => Promise<void>;
  warmup: () => Promise<void>;
  observe: (envelope: AgentEventEnvelope) => void;
  /** The work items as a panel reads them. Empty when the kernel has none. */
  items: () => Promise<{ items: unknown[] }>;
  /** Stop one item. Throws when the kernel does not know it. */
  stopItem: (itemId: string, reason?: string) => Promise<unknown>;
  /** A background command finished: the supervisor's own source of new work. */
  reportTaskFinished: (task: BackgroundTaskFact) => void;
  /** A scheduled automation settled. Only a failure becomes an event. */
  reportScheduledRun: (fact: ScheduledRunFact) => void;
  /**
   * One watchdog pass, on the app's clock. Returns whether it found anything, so the
   * caller can decide whether the pass was worth a log line.
   */
  watchdogTick: () => Promise<boolean>;
  /** A workflow step boundary. Only a failure becomes an event. */
  reportWorkflowStep: (fact: WorkflowStepFact) => void;
} {
  let mode: SupervisorMode = resolveSupervisorMode(initialMode);
  /** The resolved policy inputs; a change reaches the kernel in place (ADR 0439). */
  let policySettings: SupervisorPolicySettings = supervisorPolicySettings(initialSettings);
  /**
   * The mode the kernel currently holds, or `null` when it holds none. Tracked
   * as the mode rather than a boolean because a mode change is a different
   * policy, and `superagent.configure` builds a fresh router every time.
   */
  let configured: SupervisorMode | null = null;
  /** Serialises configuration so a fast off → observe → active settles on the last value. */
  let applying: Promise<void> = Promise.resolve();
  let pending: PendingTrigger[] = [];
  /** Serialises saves, so an older snapshot never lands after a newer one. */
  let persisting: Promise<void> = Promise.resolve();

  /** The document a previous process left behind, or `null` for "start empty". */
  async function readStoredState(): Promise<unknown | null> {
    if (!readState) return null;
    try {
      return (await readState()) ?? null;
    } catch (error) {
      // A supervisor that cannot read its own past starts empty; it never blocks
      // the app, and the next save overwrites whatever was unreadable.
      log("warn", "supervisor state could not be read; starting empty", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Write the kernel's current state down, one save at a time.
   *
   * Chained rather than parallel: two saves racing could land in the wrong order
   * and leave the older document as the one the next process restores.
   */
  function persist(): Promise<void> {
    if (!writeState || !snapshot) return Promise.resolve();
    persisting = persisting.then(async () => {
      try {
        const state = await snapshot();
        if (state !== null && state !== undefined) await writeState(state);
      } catch (error) {
        log("warn", "supervisor state could not be saved; the next change retries", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    return persisting;
  }

  /**
   * Configure the kernel for whatever `mode` says now.
   *
   * Failures are swallowed on purpose — the supervisor must never break the main
   * session — and leave `configured` at `null`, so the next mode change, trigger
   * or restart retries instead of pretending the kernel is set up.
   */
  async function configureCurrent(): Promise<void> {
    const requested = mode;
    if (requested === "off" || requested === configured) return;
    try {
      // The stored document is handed to the kernel *before* it becomes reachable,
      // so no event can arrive against a half-restored supervisor (ADR 0436).
      const restore = await readStoredState();
      const result = (await calls.configureSuperAgent(sessionId, {
        ...supervisorPolicyFor(requested, policySettings),
        ...(restore ? { restore } : {}),
      })) as
        | {
            superagent?: { session?: { id?: string } };
            restored?: Record<string, number> | null;
          }
        | undefined;
      const serverId = result?.superagent?.session?.id;
      configured = requested;
      log("info", "super-agent router session configured", {
        id: serverId,
        requested: sessionId,
        mode: requested,
        ...(result?.restored ? { restored: result.restored } : {}),
      });
      // A baseline snapshot, so the next process restores from a document that
      // matches what this one is running.
      await persist();
    } catch (error) {
      log("warn", "super-agent configure failed; will retry on next mode change", {
        mode: requested,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function configure(): Promise<void> {
    applying = applying.then(configureCurrent);
    return applying;
  }

  function applyMode(next: SupervisorMode): Promise<void> {
    mode = resolveSupervisorMode(next);
    if (mode === "off") {
      // Nothing may run from here on. The kernel keeps whatever state it had;
      // the next mode above `off` reconfigures it.
      configured = null;
      pending = [];
      return Promise.resolve();
    }
    return configure();
  }

  /**
   * Push the current settings into the running supervisor.
   *
   * Only when a supervisor exists: `off` has nothing to update, and the next mode
   * above `off` configures from these same settings anyway.
   */
  async function pushPolicy(): Promise<void> {
    if (mode === "off" || configured === null) return;
    if (!calls.setSuperAgentPolicy) return;
    try {
      const result = (await calls.setSuperAgentPolicy({
        sessionId,
        policy: supervisorPolicyFor(mode, policySettings).policy as Record<string, unknown>,
        maxWorkers: policySettings.maxWorkers,
      })) as { liveWorkers?: number; maxWorkers?: number } | undefined;
      log("info", "super-agent policy updated in place", {
        mode,
        rules: policySettings.rules,
        actors: policySettings.actors.length,
        maxWorkers: result?.maxWorkers ?? policySettings.maxWorkers,
        liveWorkers: result?.liveWorkers,
      });
    } catch (error) {
      // The kernel keeps its previous policy; the next configure carries these.
      log("warn", "super-agent policy update failed; keeping the previous policy", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function applyPolicy(
    next: SupervisorMode,
    settings: SupervisorPolicySettings,
  ): Promise<void> {
    policySettings = settings;
    const resolved = resolveSupervisorMode(next);
    // A mode change replaces the instance (there is no supervisor to update when it
    // was off), so only a policy change on a live one takes the in-place path.
    if (resolved !== mode || resolved === "off" || configured === null) {
      return applyMode(resolved);
    }
    applying = applying.then(pushPolicy);
    return applying;
  }

  /**
   * Warm the local inference backend once at sidecar start. The call is
   * deliberately fire-and-forget: a missing stub, a disconnected sidecar or a
   * rejected RPC must never block or break the bridge.
   */
  async function warmup(): Promise<void> {
    const call = calls.warmupSuperAgent;
    if (!call) return;
    try {
      await Promise.resolve(call({})).catch(() => undefined);
    } catch {
      // Harmless: warmup failure must never affect the bridge.
    }
  }

  function observe(envelope: AgentEventEnvelope): void {
    if (mode === "off" || configured === null) return;
    if (envelope.event.type !== "turn_end") return;

    // A turn with no real content is not a decision point.
    if (!hasMeaningfulTurn(envelope)) return;

    const age = now() - envelope.ts;
    if (age > maxTurnAgeMs) {
      // The turn ended too long ago; reporting it now would just waste a
      // local-model decision on a stale signal.
      log("info", "super-agent: skipping stale turn_end", { ageMs: age, maxMs: maxTurnAgeMs });
      return;
    }

    submitTrigger(triggerFor(envelope), envelope.ts);
  }

  /**
   * Hand one event to the kernel and, when it is waiting for a decision, pump.
   *
   * One path for every source: the chat's turn_end and a background command ending
   * differ in what the event says, not in what happens to it.
   */
  function submitTrigger(trigger: Record<string, unknown>, atMs: number): void {
    void (async () => {
      let queued = false;
      try {
        const answer = (await calls.submitSuperAgentTrigger(trigger)) as
          | { outcome?: SuperAgentSubmitOutcome }
          | undefined;
        const route = answer?.outcome?.route;
        // `recorded` and `dropped` mean the kernel finished with this event at
        // intake: no batch exists, so a pump would only cost a round trip.
        queued = route === "queued" || route === "delivered";
        if (!queued) {
          log("info", "super-agent accepted a trigger without a decision", {
            route,
            reason: answer?.outcome?.reason,
          });
          return;
        }
      } catch (error) {
        log("warn", "super-agent trigger submit failed; dropping", {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      const entry: PendingTrigger = {
        id: String(trigger.id),
        at: atMs,
        content: String(trigger.summary),
      };
      pending.push(entry);
      if (pending.length > maxPerPump) {
        // Drop the oldest so a burst never grows the queue unboundedly.
        pending.splice(0, pending.length - maxPerPump);
      }
      // The kernel holds the event now; recording that before the decision means a
      // crash mid-pump loses a decision, not the work that was queued for it.
      void persist();
      void pumpOnce(now(), [...pending]);
    })();
  }

  /**
   * A background command finished. The kernel's own event: its policy never filters
   * one, because it continues work a person already asked for.
   */
  function reportTaskFinished(task: BackgroundTaskFact): void {
    if (mode === "off" || configured === null) return;
    submitTrigger(
      triggerForFinishedTask(task, supervisorThreadKey(task.sessionId)),
      now(),
    );
  }

  /** Whether a watchdog pass is already running, so a slow one cannot overlap. */
  let watchdogRunning = false;

  /**
   * Run the watchdog once.
   *
   * It reports: a nudge goes to the worker, a stop stops that worker, a recovery is
   * reported to the router — and every verdict also lands in the router's inbox, so
   * nothing it does is silent (ADR 0440). The switch is here rather than in the
   * kernel: a watchdog nobody scheduled cannot run, which is what "off" means.
   */
  async function watchdogTick(): Promise<boolean> {
    if (!policySettings.watchdog) return false;
    if (mode === "off" || configured === null) return false;
    if (watchdogRunning) return false;
    if (!calls.runSupervisorWatchdog) return false;
    watchdogRunning = true;
    try {
      const answer = (await calls.runSupervisorWatchdog({ sessionId })) as
        | { interventions?: Array<{ kind?: string; applied?: string; workerId?: string }>; notices?: number }
        | undefined;
      const found = answer?.interventions ?? [];
      const notices = answer?.notices ?? 0;
      if (found.length > 0) {
        log("info", "super-agent watchdog pass", {
          interventions: found.length,
          notices,
          kinds: found.map((entry) => `${entry.kind}:${entry.applied}`),
        });
      }
      if (notices > 0) void persist();
      return found.length > 0;
    } catch (error) {
      log("warn", "super-agent watchdog pass failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      watchdogRunning = false;
    }
  }

  /**
   * A workflow step boundary. A failed step is an environment event nobody addressed,
   * so the policy decides whether it may start work; the other states are progress.
   */
  function reportWorkflowStep(fact: WorkflowStepFact): void {
    if (mode === "off" || configured === null) return;
    const threadKey = fact.sessionId
      ? supervisorThreadKey(fact.sessionId)
      : `desktop:workflow:${fact.workflowId}`;
    const trigger = triggerForFailedWorkflowStep(fact, threadKey);
    if (!trigger) return;
    submitTrigger(trigger, now());
  }

  /**
   * A scheduled automation settled. A failure is an environment event nobody
   * addressed, so the policy decides whether it may start work — that is the point
   * of `observe` versus `active`.
   */
  function reportScheduledRun(fact: ScheduledRunFact): void {
    if (mode === "off" || configured === null) return;
    const trigger = triggerForFailedScheduledRun(
      fact,
      supervisorThreadKey(fact.sessionId),
    );
    if (!trigger) return;
    submitTrigger(trigger, now());
  }

  async function pumpOnce(pumpAt: number, covered: PendingTrigger[]): Promise<void> {
    try {
      const result = (await calls.pumpSuperAgent({ sessionId })) as SuperAgentPumpResult | undefined;
      // Remove only the entries this pump covered; anything queued after the
      // snapshot stays pending. A rejected pump keeps everything.
      for (const entry of covered) {
        const at = pending.indexOf(entry);
        if (at !== -1) pending.splice(at, 1);
      }

      const dispatched = result?.dispatched ?? [];
      const summary: Record<string, unknown> = {
        batch: result?.batch ?? 0,
        dispatched: dispatched.length,
        ignored: result?.ignored ?? 0,
        undecided: result?.undecided ?? 0,
        pending: pending.length,
        at: pumpAt,
        // The decision's own latency, including the local-model call, and what it
        // cost: P0's baseline for "the router is the new bottleneck".
        ms: now() - pumpAt,
      };
      if (result?.usage) {
        summary.routerInputTokens = result.usage.inputTokens;
        summary.routerOutputTokens = result.usage.outputTokens;
      }
      if (result?.fallback !== undefined) {
        log("warn", "super-agent pump completed via rule fallback (not the local model)", {
          ...summary,
          fallback: result.fallback,
          reason: result.reason,
        });
        return;
      }
      log("info", "super-agent pump completed", summary);
      // The decision changed workers, the queue and the reports in one go, so this
      // is the snapshot that matters most.
      void persist();
      if (dispatched.length > 0) {
        onDecision?.({
          workers: dispatched.map(([, name]) => name),
          ignored: result?.ignored ?? 0,
          undecided: result?.undecided ?? 0,
          at: pumpAt,
          ms: now() - pumpAt,
        });
      }
    } catch (error) {
      log("warn", "super-agent pump failed (e.g. PROVIDER_NOT_CONFIGURED); triggers kept for next round", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * The work items, for the dock. A read, never a decision: a panel showing stage
   * and last report must not be able to start or change work by being opened.
   */
  async function items(): Promise<{ items: unknown[] }> {
    if (!calls.listSuperAgentItems) return { items: [] };
    const answer = (await calls.listSuperAgentItems({ sessionId })) as
      | { items?: unknown[] }
      | null
      | undefined;
    return { items: answer?.items ?? [] };
  }

  /** Stop one item. The kernel keeps the record and drops the authority. */
  async function stopItem(itemId: string, reason?: string): Promise<unknown> {
    if (!calls.stopSuperAgentItem) {
      throw new Error("this build cannot stop a work item");
    }
    const answer = await calls.stopSuperAgentItem({
      sessionId,
      itemId,
      ...(reason ? { reason } : {}),
    });
    void persist();
    return answer;
  }

  return {
    configure,
    applyMode,
    applyPolicy,
    warmup,
    observe,
    items,
    stopItem,
    reportTaskFinished,
    reportScheduledRun,
    watchdogTick,
    reportWorkflowStep,
  };
}

interface PendingTrigger {
  id: string;
  at: number;
  content: string;
}

/**
 * `turn_end` is the decision point: a turn has produced its final output, so
 * the outcome is knowable. We deliberately do *not* try to parse "what did the
 * turn do" here — the router's own prompt already carries the per-trigger
 * summary, and the local model's job is to classify the *event* (did it need
 * help, is it worth a follow-up), not to re-derive the work. Keeping this
 * predicate minimal means a future richer event (e.g. a structured
 * `turn_end.result`) can be folded in without changing the bridge's contract.
 */
function hasMeaningfulTurn(envelope: AgentEventEnvelope): boolean {
  // Runtime guard against the event union changing; `observe` already filters
  // to `turn_end` before calling this.
  return envelope.event.type === "turn_end" && envelope.sessionId.length > 0;
}

/**
 * One trigger in the kernel's wire shape (`Trigger::from_value`).
 *
 * Two details are load-bearing, and both were wrong before ADR 0435: `source` is
 * an object `{kind, channel}`, not the string `"chat"`, and `threadKey` is a
 * string, not an object carrying source/topic/recency. Either mistake makes
 * `superagent.trigger` answer `invalid_params`, and a bridge that logged the
 * warning and moved on never submitted a single event.
 *
 * `addressedToAgent` stays `false` on purpose: whether an unrequested event
 * deserves work is exactly the question the supervisor exists to answer, and
 * `observe` must be able to record that answer instead of acting on it.
 * `RoutePolicy::classify` short-circuits on an addressed trigger and skips the
 * question entirely.
 *
 * The summary is the only text the router's local model ever sees for this
 * event — the prompt is built from it (`RouterPrompt::push_trigger`) — so it
 * names the event, the session, the turn and a stable fingerprint, and claims
 * nothing about what the turn did, because `turn_end` does not carry that. It is
 * kept tiny: the local model's context is small and the prompt has a 6k cap.
 */
export function triggerFor(envelope: AgentEventEnvelope): Record<string, unknown> {
  const event = envelope.event;
  const parts: string[] = [];
  if (envelope.sessionId) parts.push(`session=${envelope.sessionId}`);
  if (envelope.turnId) parts.push(`turn=${envelope.turnId}`);
  if (event.type === "turn_end") {
    parts.push("event=turn_end");
    if (event.subagentUsage) {
      const u = event.subagentUsage;
      parts.push(`subagentTokens=${u.inputTokens ?? 0}/${u.outputTokens ?? 0}`);
    }
  }
  // A stable, short fingerprint of the envelope so two identical turns are
  // distinguishable from two different ones in the decision log.
  const fingerprint = createHash("sha256")
    .update(`${envelope.sessionId}:${envelope.turnId ?? ""}:${envelope.ts}`)
    .digest("hex")
    .slice(0, 8);
  parts.push(`fp=${fingerprint}`);
  const summary = parts.join(" ");
  return {
    // The id carries the turn, so a replay of the same turn is the same trigger
    // and the kernel answers `dropped` with "already accepted" instead of
    // queueing it twice.
    id: `turn:${envelope.sessionId}:${envelope.turnId ?? fingerprint}`,
    source: { kind: "chat", channel: `desktop:${envelope.sessionId}` },
    threadKey: supervisorThreadKey(envelope.sessionId),
    summary,
    body: summary,
    actor: AGENT_ACTOR,
    addressedToAgent: false,
    urgency: "normal",
  };
}
