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
 *   - the bridge is inert (a no-op) until the sidecar is up and the router
 *     session is configured, so it can be constructed and observed before
 *     `startSidecar`.
 *
 * It observes events it is *not* allowed to act on — the renderer never sees
 * this module.
 */
import { createHash } from "node:crypto";
import type { AgentEventEnvelope } from "@pi-workspace/shared";

/**
 * The sidecar methods the bridge needs. Narrow enough to stub in tests; the
 * real `createSidecarRuntime` return type satisfies it structurally.
 */
export interface SuperAgentBridgeCalls {
  configureSuperAgent: (sessionId: string, params?: Record<string, unknown>) => Promise<unknown>;
  submitSuperAgentTrigger: (trigger: Record<string, unknown>) => Promise<unknown>;
  pumpSuperAgent: (params: Record<string, unknown>) => Promise<unknown>;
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
/**
 * The default router session. The id is stable across runs so the
 * `super-agent/<id>/` isolation root and the decision log keep accumulating in
 * one place — exactly what the ADR's LoRA training-data loop wants.
 */
const DEFAULT_SESSION_ID = "router-main";
/** A turn that ended more than this long ago is not worth a supervisor decision. */
const DEFAULT_MAX_TURN_AGE_MS = 60_000;
/** Cap on how many triggers a single pump round will submit. */
const DEFAULT_MAX_PER_PUMP = 4;

/**
 * Build the bridge. The returned `observe` is cheap and side-effect-free until
 * `configure` has completed; calling it before then is safe (no-op).
 */
export function createSuperAgentBridge({
  sessionId = DEFAULT_SESSION_ID,
  calls,
  now = Date.now,
  maxTurnAgeMs = DEFAULT_MAX_TURN_AGE_MS,
  maxPerPump = DEFAULT_MAX_PER_PUMP,
  log,
}: CreateSuperAgentBridgeOptions): {
  configure: () => Promise<void>;
  observe: (envelope: AgentEventEnvelope) => void;
} {
  let configured = false;
  let configuring: Promise<void> | null = null;
  let lastPumpAt: number | null = null;
  let pending: PendingTrigger[] = [];

  function configure(): Promise<void> {
    // A configure already in flight is shared, but its result is flattened to
    // `void`: the caller (a startup hook) must never see the sidecar's error.
    if (configuring) return configuring.then(() => undefined);
    const attempt = (async () => {
      const result = (await calls.configureSuperAgent(sessionId, {})) as
        | { superagent?: { session?: { id?: string } } }
        | undefined;
      const serverId = result?.superagent?.session?.id;
      if (serverId) {
        log("info", "super-agent router session configured", { id: serverId, requested: sessionId });
      }
      configured = true;
    })();
    configuring = attempt
      .then(() => {
        // Success: keep `configured`, and keep the settled promise so a caller
        // that awaits again short-circuits instead of reconfiguring.
        configuring = Promise.resolve();
      })
      .catch((error) => {
        // Failure: reset so the next (re)start or trigger can retry. Swallowed
        // on purpose — the supervisor must never break the main session.
        configured = false;
        configuring = null;
        log("warn", "super-agent configure failed; will retry on next start", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return configuring.then(() => undefined);
  }

  function observe(envelope: AgentEventEnvelope): void {
    if (!configured) return;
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

    const trigger = {
      source: "chat",
      sourceId: `turn-${envelope.sessionId}`,
      sender: "pi-desktop",
      content: turnSummary(envelope),
      threadKey: {
        source: "chat",
        sourceId: `turn-${envelope.sessionId}`,
        topic: "turn-outcome",
        recency: envelope.ts,
      },
      observedAt: envelope.ts,
      sessionRef: envelope.sessionId,
    };

    void (async () => {
      let enqueued = false;
      try {
        const outcome = (await calls.submitSuperAgentTrigger(trigger)) as { outcome?: string } | undefined;
        enqueued = outcome?.outcome === "Queued" || outcome?.outcome === "Recorded";
      } catch (error) {
        log("warn", "super-agent trigger submit failed; dropping", {
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      if (!enqueued) return;

      const entry: PendingTrigger = { id: trigger.threadKey.sourceId, at: envelope.ts, content: trigger.content };
      pending.push(entry);
      if (pending.length > maxPerPump) {
        // Drop the oldest so a burst never grows the queue unboundedly.
        pending.splice(0, pending.length - maxPerPump);
      }
      lastPumpAt = now();
      void pumpOnce(lastPumpAt, [...pending]);
    })();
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

      const summary: Record<string, unknown> = {
        batch: result?.batch ?? 0,
        dispatched: result?.dispatched?.length ?? 0,
        ignored: result?.ignored ?? 0,
        undecided: result?.undecided ?? 0,
        pending: pending.length,
        at: pumpAt,
      };
      if (result?.fallback !== undefined) {
        log("warn", "super-agent pump completed via rule fallback (not the local model)", {
          ...summary,
          fallback: result.fallback,
          reason: result.reason,
        });
        return;
      }
      log("info", "super-agent pump completed", summary);
    } catch (error) {
      log("warn", "super-agent pump failed (e.g. PROVIDER_NOT_CONFIGURED); triggers kept for next round", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { configure, observe };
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
 * A short, model-readable summary of the turn. The router's prompt is built
 * from the `content` of each trigger (see `RouterPrompt::push_trigger`), so
 * this string is the only thing the local model actually sees.
 *
 * We deliberately keep it tiny — the local model's context is small, and the
 * router prompt has a 6k-token cap.
 */
function turnSummary(envelope: AgentEventEnvelope): string {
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
  const fp = createHash("sha256")
    .update(`${envelope.sessionId}:${envelope.turnId ?? ""}:${envelope.ts}`)
    .digest("hex")
    .slice(0, 8);
  parts.push(`fp=${fp}`);
  return parts.join(" ");
}
